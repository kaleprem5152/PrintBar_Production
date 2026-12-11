"""
PrintBar Raspberry Pi Agent — Production Autonomous Daemon.

Runs on the physical Raspberry Pi 5 inside the PrintBar kiosk.

Design (kept from v4, extended in v4.2):
  - Canonical HMAC-SHA256 signature (see auth.py).
  - Per-attempt backend identity; (attemptId, cupsJobId) is BOUND on the backend before any
    progress or completion is reported.
  - Durable SQLite outbox with verified eventId acknowledgements and exponential backoff.
    Events the backend keeps rejecting (400/404/409/422) are PARKED after N tries (alert, kept).
  - Never marks a job complete from a submitted CUPS command alone: completion needs CUPS to
    report job-state=completed for that exact job.
  - Never resubmits an uncertain/partially printed job; uncertain outcomes go to manual review
    and any CUPS job that could still print later is cancelled AFTER the flag is persisted.
  - Pre-print failures (nothing was submitted to CUPS) are reported with manualReview=false and a
    "PRE_PRINT_FAILURE:<code>" reason so the backend refunds automatically (see docs in README).

Concurrency (v4.2):
  - main thread  : heartbeat, outbox flush, command poll, job claim, systemd watchdog
  - print thread : one job at a time (download, lp, monitor), never blocks the main thread
  - status thread: printer probes (can take tens of seconds when a printer is off the network)
"""
import time
import os
import sys
import json
import uuid
import math
import signal
import shutil
import logging
import threading
import requests
from datetime import datetime, timezone
from pathlib import Path
from typing import Dict, Any, List, Optional, Tuple

from config import (
    CLOUD_API_URL,
    DEVICE_ID,
    KYOCERA_IP,
    CANON_IP,
    KYOCERA_QUEUE,
    CANON_QUEUE,
    POLL_INTERVAL_SECONDS,
    HEARTBEAT_INTERVAL_SECONDS,
    COMMAND_POLL_INTERVAL,
    DOCUMENT_STORAGE_DIR,
    AGENT_STATE_FILE,
    DRAIN_FLAG_FILE,
    OUTBOX_PARK_AFTER,
    HISTORY_RETENTION_DAYS,
    SHUTDOWN_JOB_WAIT_SECONDS,
    LOG_LEVEL,
    PRODUCTION_MODE,
    ConfigReport,
    printer_role_of_queue,
    validate_config,
)
from auth import get_auth_headers, normalize_canonical_path
from db import (
    init_db,
    record_job_claimed,
    update_job_progress,
    mark_job_completed,
    mark_job_failed,
    mark_job_manual_review,
    get_incomplete_jobs,
    record_print_attempt,
    update_print_attempt,
    get_attempts_for_order,
    save_outbox_event,
    get_pending_outbox,
    has_older_blocking_outbox,
    mark_outbox_synced,
    schedule_outbox_retry,
    get_outbox_stats,
    record_command_state,
    get_command_state,
    cleanup_old_nonces,
    prune_history,
    record_printer_state,
)
from cups_manager import CupsManager
from fan_config import load_fan_config
from thermal_controller import ThermalController
from printer_monitor import (
    PrinterMonitor,
    PRINTABLE_STATES,
    STATE_READY,
    STATE_PRINTING,
    STATE_LOW_PAPER,
    STATE_OFFLINE,
    STATE_UNAVAILABLE,
    STATE_UNKNOWN,
)
import sdnotify
from version import VERSION as AGENT_VERSION

logging.basicConfig(
    level=getattr(logging, LOG_LEVEL, logging.INFO),
    format="%(asctime)s [%(levelname)s] %(name)s: %(message)s",
    handlers=[logging.StreamHandler(sys.stdout)],
)
logger = logging.getLogger("printbar.agent")

UNCERTAIN_JOB_ID = "UNKNOWN/RECONCILIATION_REQUIRED"

# Backend 'fail' handler flags manual review if the reason contains either of these words,
# which would defeat the automatic refund. Pre-print reasons must never contain them.
_BACKEND_REVIEW_WORDS = ("uncertain", "manual_review", "manual review")


class PrePrintError(RuntimeError):
    """A failure that happened BEFORE any print data was submitted to CUPS. Safe to auto-refund."""

    def __init__(self, code: str, message: str):
        super().__init__(message)
        self.code = code


def pre_print_reason(code: str, message: str) -> str:
    """Build the backend-facing reason for a pre-print failure (never contains the review words)."""
    text = f"PRE_PRINT_FAILURE:{code}: {message}"
    for word in _BACKEND_REVIEW_WORDS:
        text = text.replace(word, "unclear").replace(word.upper(), "UNCLEAR").replace(word.title(), "Unclear")
    return text[:500]


def _admin_state(state: str) -> str:
    """Backend /api/agent/heartbeat only accepts idle|printing|error|offline."""
    if state in (STATE_READY, STATE_LOW_PAPER):
        return "idle"
    if state == STATE_PRINTING:
        return "printing"
    if state in (STATE_OFFLINE, STATE_UNAVAILABLE, STATE_UNKNOWN):
        return "offline"
    return "error"  # online-unverified, error, paper-out, jam


class PrintBarAgent:
    # Pre-flight: how often to re-probe printers before declaring a pre-print failure.
    PREFLIGHT_RETRIES = 3
    PREFLIGHT_RETRY_DELAY = 10
    ATTEMPT_CREATE_RETRIES = 3
    ATTEMPT_CREATE_DELAY = 1.5

    def __init__(self):
        report = validate_config()
        self.config_errors: List[str] = list(report.errors) if isinstance(report, ConfigReport) else []

        self.cups = CupsManager()
        self.monitor = PrinterMonitor(
            kyocera_ip=KYOCERA_IP,
            canon_ip=CANON_IP,
            kyocera_queue=KYOCERA_QUEUE,
            canon_queue=CANON_QUEUE,
        )

        self.last_heartbeat_time = 0.0
        self.last_command_poll_time = 0.0
        self.last_outbox_flush_time = 0.0
        self.last_nonce_cleanup_time = 0.0
        self.last_prune_time = 0.0
        self.last_sweep_time = time.time()
        self.last_state_write = 0.0
        self.last_watchdog_time = 0.0
        self._last_recorded_printer_state: Dict[str, Tuple[str, float]] = {}

        # Estimated paper counts synced from the cloud (NOT measured; see printer_monitor paper.measured)
        self.kyocera_paper = 250
        self.canon_paper = 250
        self.paper_ready = True
        self.maintenance_mode = False

        self._kyocera_state: Dict[str, Any] = {}
        self._canon_state: Dict[str, Any] = {}

        # Concurrency state
        self._stop_event = threading.Event()
        self._send_lock = threading.Lock()          # one outbox HTTP delivery at a time (ordering)
        self._inflight: set = set()                 # outbox row ids currently being delivered
        self._job_thread: Optional[threading.Thread] = None
        self._active_order: Optional[str] = None
        self._active_cups_job: Optional[str] = None
        self._status_lock = threading.Lock()
        self._status_snapshot: Optional[Dict[str, Dict[str, Any]]] = None
        self._status_thread: Optional[threading.Thread] = None
        self._parked_alerted: set = set()

        # Fan automation lives INSIDE this process (no second service). Started first so the fan is in a
        # known, safe state (ON) before the slower startup work below. It never raises into the print path.
        self._thermal_stop = threading.Event()
        self._thermal_thread: Optional[threading.Thread] = None
        self.thermal = ThermalController(load_fan_config())
        try:
            self.thermal.start()
        except Exception as exc:  # pragma: no cover - start() is defensive; belt and braces
            logger.error("Fan controller failed to start: %s", exc, exc_info=True)

        init_db()

        logger.info(
            "PrintBar Agent %s starting — Device: %s (Mode: %s)%s",
            AGENT_VERSION,
            DEVICE_ID,
            "PRODUCTION" if PRODUCTION_MODE else "development",
            " [DEGRADED: %s]" % "; ".join(self.config_errors) if self.config_errors else "",
        )

        # Privacy: leftovers of a crashed run must not survive a restart.
        self.sweep_job_dirs()
        try:
            prune_history(HISTORY_RETENTION_DAYS)
        except Exception as exc:
            logger.warning("History prune failed at startup: %s", exc)

        # Reconcile incomplete jobs at startup
        self._recover_incomplete_jobs()

    # ------------------------------------------------------------------
    # Small helpers
    # ------------------------------------------------------------------

    @property
    def degraded(self) -> bool:
        return bool(self.config_errors)

    @property
    def draining(self) -> bool:
        try:
            return Path(DRAIN_FLAG_FILE).exists()
        except OSError:
            return False

    def job_active(self) -> bool:
        t = self._job_thread
        return bool(t and t.is_alive())

    def _fan_job_active(self) -> bool:
        """Job signal for the fan: claimed (order set) OR the print thread is alive."""
        return self.job_active() or self._active_order is not None

    def thermal_telemetry(self) -> Dict[str, Any]:
        """The heartbeat `thermal` object. Never raises (a broken controller is itself a fault)."""
        try:
            return self.thermal.snapshot()
        except Exception as exc:
            logger.error("Thermal snapshot failed: %s", exc)
            return {
                "cpuTempC": None,
                "fanState": "unknown",
                "controlMode": "auto",
                "lastTransitionAt": None,
                "lastTransitionReason": None,
                "activeJob": self._fan_job_active(),
                "fault": "telemetry_error",
                "telemetryAt": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.") + "000Z",
            }

    def _sleep(self, seconds: float) -> None:
        if seconds > 0:
            self._stop_event.wait(seconds)

    def _pet_watchdog(self) -> None:
        now = time.time()
        if now - self.last_watchdog_time >= 1.0:
            sdnotify.watchdog()
            self.last_watchdog_time = now

    @staticmethod
    def _canonical_printer(queue_or_name: Optional[str]) -> str:
        return "canon_gx6170" if printer_role_of_queue(queue_or_name) == "canon" else "kyocera_pa3500x"

    @staticmethod
    def _is_backend_attempt_id(attempt_id: Optional[str]) -> bool:
        return bool(attempt_id) and not str(attempt_id).startswith("ATT-LOC-")

    # ------------------------------------------------------------------
    # Startup Recovery (Authentic CUPS & Cloud Reconciliation)
    # ------------------------------------------------------------------

    def _cancel_leftover_cups_job(self, cups_job_id: Optional[str], why: str) -> None:
        """
        Cancel a CUPS job that could still print later. ONLY call after the job has been flagged
        (attempt + local job + outbox event persisted), so a failed cancel cannot lose the flag.
        """
        if not cups_job_id or cups_job_id == UNCERTAIN_JOB_ID:
            return
        try:
            if self.cups.cancel_job(cups_job_id):
                logger.warning("Cancelled leftover CUPS job %s (%s).", cups_job_id, why)
            else:
                logger.critical(
                    "COULD NOT CANCEL CUPS job %s (%s). It may still print: cancel it by hand with: cancel %s",
                    cups_job_id, why, cups_job_id,
                )
        except Exception as exc:
            logger.critical("Error cancelling CUPS job %s: %s", cups_job_id, exc)

    def _recover_incomplete_jobs(self) -> None:
        """
        Reconcile incomplete jobs using persisted individual print attempts (retaining
        exact attempt_id, printer_queue, and cups_job_id — never minting a new attempt ID
        for an already-submitted physical job). Flag uncertain jobs for MANUAL_REVIEW.
        """
        jobs = get_incomplete_jobs()
        if not jobs:
            return

        logger.warning("Found %d incomplete job(s) from previous session. Reconciling with CUPS...", len(jobs))

        for job in jobs:
            order_id = job["order_id"]
            pages_to_print = job.get("pages_to_print", 0) or 0
            attempts = get_attempts_for_order(order_id)
            open_submitted = [a for a in attempts if a.get("cups_job_id") and not a.get("result")]

            logger.info(
                "Reconciling job %s (open attempts: %d, legacy cups_id: %s, recorded pages: %d)",
                order_id,
                len(open_submitted),
                job.get("cups_job_id"),
                job.get("pages_printed", 0),
            )

            if open_submitted:
                all_acked = True
                for att in open_submitted:
                    att_pk = att["id"]
                    att_uid = att.get("attempt_id")
                    cups_id = att["cups_job_id"]
                    printer_q = att.get("printer_queue") or job.get("printer_name") or KYOCERA_QUEUE

                    # A crash between the CUPS submit and the original bind leaves NO bind event in the
                    # outbox, and the backend refuses complete/fail evidence for an unbound attempt (422).
                    # Re-send the bind: it is idempotent on the backend (same cupsJobId -> alreadyBound),
                    # and per-order FIFO delivery keeps it ahead of the completion that follows.
                    if self._is_backend_attempt_id(att_uid) and cups_id != UNCERTAIN_JOB_ID:
                        self._bind_attempt(order_id, att_uid, printer_q, cups_id)

                    prog = self.cups.get_job_progress(cups_id)
                    cups_state = prog.get("state")
                    impr = prog.get("impressions_completed") or 0
                    sheets = prog.get("sheets_completed") or 0

                    if cups_state == "completed" and prog.get("verified"):
                        att_pages = max(att.get("pages_printed") or 0, sheets) if sheets > 0 else (att.get("pages_printed") or pages_to_print)
                        logger.info(
                            "Attempt %s (CUPS %s) confirmed completed by CUPS (%d sheets).",
                            att_uid,
                            cups_id,
                            sheets,
                        )
                        update_print_attempt(
                            att_pk,
                            cups_state="completed",
                            result="completed",
                            pages_printed=att_pages,
                            sheets_printed=sheets,
                            ended=True,
                        )
                        ack = self._report_complete(
                            order_id,
                            att_pages,
                            cups_id,
                            attempt_id=att_uid,
                            printer=printer_q,
                        )
                        if not ack:
                            all_acked = False
                    elif cups_state in ("stopped", "canceled", "aborted"):
                        logger.warning("Attempt %s (CUPS %s) was %s at impression %d.", att_uid, cups_id, cups_state, impr)
                        update_print_attempt(
                            att_pk,
                            cups_state=cups_state,
                            result="manual_review",
                            error_msg=f"CUPS stopped before restart ({cups_state})",
                            pages_printed=impr,
                            ended=True,
                        )
                        mark_job_manual_review(
                            order_id,
                            f"CUPS reported state '{cups_state}' before restart. Output unverified: {sheets} sheets.",
                        )
                        self._report_failure(
                            order_id,
                            pages_printed=impr,
                            reason=f"CUPS stopped before agent restart ({cups_state}). Requires manual review.",
                            attempt_id=att_uid,
                        )
                        if cups_state == "stopped":
                            self._cancel_leftover_cups_job(cups_id, "stopped job found at startup, flagged")
                        all_acked = False
                        break
                    else:
                        logger.warning("Attempt %s (CUPS %s) output uncertain after restart. Flagging MANUAL_REVIEW.", att_uid, cups_id)
                        update_print_attempt(
                            att_pk,
                            cups_state=str(cups_state or "unknown"),
                            result="manual_review",
                            error_msg="Agent restarted during execution; physical delivery uncertain",
                            ended=True,
                        )
                        mark_job_manual_review(
                            order_id,
                            f"Agent restarted during execution. Physical delivery unverified. Last sheets: {sheets}",
                        )
                        self._report_failure(
                            order_id,
                            pages_printed=job.get("pages_printed", 0),
                            reason="Agent restarted during execution. Physical delivery uncertain. Flagged for manual review.",
                            attempt_id=att_uid,
                        )
                        if cups_state in ("pending", "held"):
                            # Not started yet: it would print later, after an operator has refunded.
                            self._cancel_leftover_cups_job(cups_id, "pending job found at startup, flagged")
                        all_acked = False
                        break

                if all_acked and not any(a.get("result") in ("failed", "manual_review") for a in attempts):
                    mark_job_completed(order_id)
                continue

            # No open CUPS submission. If every attempt already finished 'completed' and the printed
            # total covers the order, only the cloud acknowledgement is outstanding: the completion
            # events are in the durable outbox and will be delivered. Do NOT flag manual review.
            completed = [a for a in attempts if a.get("result") == "completed"]
            done_pages = sum((a.get("pages_printed") or 0) for a in completed)
            if (
                completed
                and len(completed) == len(attempts)
                and done_pages >= pages_to_print
            ):
                logger.info(
                    "Job %s: all %d attempt(s) completed before the restart; outbox will deliver the completion events.",
                    order_id, len(completed),
                )
                mark_job_completed(order_id)
                continue

            logger.warning("Job %s physical output is uncertain. Flagging for MANUAL_REVIEW.", order_id)
            mark_job_manual_review(
                order_id,
                f"Agent restarted during execution. Physical delivery unverified. Last sheets: {job.get('physical_sheets', 0)}",
            )
            self._report_failure(
                order_id,
                pages_printed=job.get("pages_printed", 0),
                reason="Agent restarted during execution. Physical delivery uncertain. Flagged for manual review.",
            )

    # ------------------------------------------------------------------
    # Privacy: leftover job folders
    # ------------------------------------------------------------------

    def sweep_job_dirs(self, min_age_seconds: float = 0.0) -> int:
        """
        Securely delete job folders/files in DOCUMENT_STORAGE_DIR that no running job owns.
        At startup min_age_seconds=0 (nothing is running yet). Returns folders removed.
        """
        root = Path(DOCUMENT_STORAGE_DIR)
        removed = 0
        if not root.is_dir():
            return 0
        now = time.time()
        for entry in list(root.iterdir()):
            try:
                if self._active_dir is not None and entry == self._active_dir:
                    continue
                if min_age_seconds and now - entry.stat().st_mtime < min_age_seconds:
                    continue
                if entry.is_dir() and not entry.is_symlink():
                    for f in entry.rglob("*"):
                        if f.is_file() and not f.is_symlink():
                            self._secure_delete_file(str(f))
                    shutil.rmtree(str(entry), ignore_errors=True)
                    removed += 1
                else:
                    if entry.is_file() and not entry.is_symlink():
                        self._secure_delete_file(str(entry))
                    else:
                        entry.unlink(missing_ok=True)
                    removed += 1
            except Exception as exc:
                logger.error("Job folder sweep failed for %s: %s", entry, exc)
        if removed:
            logger.warning("Startup/periodic sweep removed %d leftover job item(s) from %s.", removed, root)
        return removed

    _active_dir: Optional[Path] = None

    # ------------------------------------------------------------------
    # Hardware Telemetry & Heartbeat
    # ------------------------------------------------------------------

    def get_system_telemetry(self) -> Dict[str, Any]:
        """Collect genuine Raspberry Pi 5 hardware metrics."""
        t: Dict[str, Any] = {
            "tempC": None,
            "cpuPct": None,
            "memPct": None,
            "diskPct": None,
        }

        try:
            tf = "/sys/class/thermal/thermal_zone0/temp"
            if os.path.exists(tf):
                with open(tf) as f:
                    t["tempC"] = round(float(f.read().strip()) / 1000.0, 1)
        except Exception:
            pass

        try:
            u = shutil.disk_usage(str(DOCUMENT_STORAGE_DIR))
            t["diskPct"] = round((u.used / u.total) * 100)
        except Exception:
            pass

        try:
            import psutil  # type: ignore[import-untyped]
            t["cpuPct"] = round(psutil.cpu_percent(interval=None))
            t["memPct"] = round(psutil.virtual_memory().percent)
            sensors_fn = getattr(psutil, "sensors_temperatures", None)
            if t["tempC"] is None and callable(sensors_fn):
                temps = sensors_fn()
                if isinstance(temps, dict):
                    for key in ("cpu_thermal", "coretemp", "cpu-thermal"):
                        entries = temps.get(key)
                        if entries:
                            t["tempC"] = round(entries[0].current, 1)
                            break
        except ImportError:
            try:
                if os.path.exists("/proc/loadavg"):
                    with open("/proc/loadavg") as f:
                        load1 = float(f.read().split()[0])
                    t["cpuPct"] = min(100, round((load1 / 4.0) * 100))
                if os.path.exists("/proc/meminfo"):
                    with open("/proc/meminfo") as f:
                        lines = f.readlines()
                    total = free = 0
                    for line in lines:
                        if "MemTotal" in line:
                            total = int(line.split()[1])
                        elif "MemAvailable" in line:
                            free = int(line.split()[1])
                    if total > 0:
                        t["memPct"] = round(((total - free) / total) * 100)
            except Exception:
                pass

        return t

    # --- printer status snapshot (probed on its own thread while the daemon runs) ---

    def _status_loop(self) -> None:
        interval = max(10, HEARTBEAT_INTERVAL_SECONDS // 2)
        while not self._stop_event.is_set():
            try:
                data = self.monitor.get_all_printer_status()
                with self._status_lock:
                    self._status_snapshot = data
            except Exception as exc:
                logger.warning("Printer status probe failed: %s", exc)
            self._stop_event.wait(interval)

    def _get_printer_states(self) -> Dict[str, Dict[str, Any]]:
        t = self._status_thread
        if t is not None and t.is_alive():
            with self._status_lock:
                if self._status_snapshot is not None:
                    return self._status_snapshot
        return self.monitor.get_all_printer_status()

    def _record_state_change(self, printer_id: str, state: Dict[str, Any]) -> None:
        """History row only on change or every 30 min (bounded SQLite growth)."""
        st = state.get("state", STATE_UNKNOWN)
        last = self._last_recorded_printer_state.get(printer_id)
        now = time.time()
        if last and last[0] == st and now - last[1] < 1800:
            return
        try:
            record_printer_state(printer_id, st, "monitor", state)
            self._last_recorded_printer_state[printer_id] = (st, now)
        except Exception:
            pass

    @staticmethod
    def _paper_block(state: Dict[str, Any], estimated: int) -> Dict[str, Any]:
        """Measured (read from the printer) and estimated (cloud counter) paper, never merged."""
        measured = (state.get("paper") or {}).get("measured")
        return {
            "measured": measured,
            "estimated": {"sheets": estimated, "source": "cloud-counter"},
        }

    def send_heartbeat(self) -> None:
        """Report hardware status and telemetry to cloud."""
        now = time.time()
        if now - self.last_heartbeat_time < HEARTBEAT_INTERVAL_SECONDS:
            return

        telemetry = self.get_system_telemetry()
        thermal = self.thermal_telemetry()
        outbox_stats = get_outbox_stats()

        printer_states = self._get_printer_states()
        self._kyocera_state = printer_states.get("kyocera", {})
        self._canon_state = printer_states.get("canon", {})
        self._record_state_change("kyocera", self._kyocera_state)
        self._record_state_change("canon", self._canon_state)

        k_state = self._kyocera_state.get("state", STATE_UNKNOWN)
        c_state = self._canon_state.get("state", STATE_UNKNOWN)
        kyocera_ready = k_state in PRINTABLE_STATES
        canon_ready = c_state in PRINTABLE_STATES
        k_paper = self._paper_block(self._kyocera_state, self.kyocera_paper)
        c_paper = self._paper_block(self._canon_state, self.canon_paper)

        # 1. Device Heartbeat (/api/device/heartbeat)
        device_url = f"{CLOUD_API_URL}/api/device/heartbeat"
        device_payload = {
            "kyoceraReady": kyocera_ready,
            "canonReady": canon_ready,
            "kyoceraStatus": k_state,
            "canonStatus": c_state,
            "cupsReachable": (self._kyocera_state.get("cups_state") not in (None, "missing")
                              or self._canon_state.get("cups_state") not in (None, "missing")),
            "agentVersion": AGENT_VERSION,
            "paperReady": (self.kyocera_paper > 0 or self.canon_paper > 0) and self.paper_ready,
            "paper": {"kyocera": k_paper, "canon": c_paper},
            "tonerOk": None,  # not measured as a single boolean; see per-printer markers
            "draining": self.draining,
            "activeJob": self._active_order,
            "outbox": outbox_stats,
            "thermal": thermal,
        }
        try:
            body = json.dumps(device_payload).encode("utf-8")
            headers = get_auth_headers(body, method="POST", path="/api/device/heartbeat")
            res = requests.post(device_url, data=body, headers=headers, timeout=8)
            if res.status_code == 200:
                hb = res.json()
                self.kyocera_paper = hb.get("kyoceraPaper", self.kyocera_paper)
                self.canon_paper = hb.get("canonPaper", self.canon_paper)
                self.paper_ready = hb.get("paperReady", True)
                self.maintenance_mode = hb.get("maintenanceMode", False)
            else:
                logger.warning("Device heartbeat returned status %d: %s", res.status_code, res.text[:200])
        except Exception as exc:
            logger.warning("Device heartbeat network error: %s", exc)

        # 2. Admin Telemetry Heartbeat (/api/agent/heartbeat)
        def _printer_entry(pid: str, queue: str, st: Dict[str, Any], ready: bool, paper: Dict[str, Any], toner_key: str):
            state = st.get("state", STATE_UNKNOWN)
            measured = paper["measured"]
            entry = {
                "id": pid,
                "queue": queue,
                "connected": ready,
                "state": _admin_state(state),
                "detailedState": state,
                # `paperRemaining` is stored by the backend as TELEMETRY, so only a measured value goes here.
                "paperRemaining": measured["sheets"] if measured else None,
                "paperEstimated": paper["estimated"]["sheets"],
                "paperSource": "measured" if measured else "estimated-only",
                "errorCode": None if ready else state[:40],
                "errorMessage": None if ready else (st.get("reason") or state),
                toner_key: st.get("toner_pct"),
            }
            return entry

        admin_url = f"{CLOUD_API_URL}/api/agent/heartbeat"
        admin_payload = {
            "kioskId": DEVICE_ID,
            "softwareVersion": AGENT_VERSION,
            "networkType": "ethernet",
            "pi": telemetry,
            "thermal": thermal,
            "outboxStats": outbox_stats,
            "printers": [
                _printer_entry("kyocera_pa3500x", KYOCERA_QUEUE, self._kyocera_state, kyocera_ready, k_paper, "tonerBlack"),
                _printer_entry("canon_gx6170", CANON_QUEUE, self._canon_state, canon_ready, c_paper, "tonerColor"),
            ],
        }
        try:
            body2 = json.dumps(admin_payload).encode("utf-8")
            headers2 = get_auth_headers(body2, method="POST", path="/api/agent/heartbeat")
            requests.post(admin_url, data=body2, headers=headers2, timeout=8)
        except Exception as exc:
            logger.debug("Admin telemetry heartbeat notice: %s", exc)

        self.last_heartbeat_time = now

    # ------------------------------------------------------------------
    # Durable Outbox Processing (Verified Acknowledgement, Backoff, Parking)
    # ------------------------------------------------------------------

    def _deliver(self, row_id: int, event_id: str, url: str, method: str, req_payload: Dict[str, Any]) -> bool:
        """
        Send one outbox row. Serialised by _send_lock so events from the print thread and the
        flusher reach the backend one at a time (bind must land before progress).
        Only HTTP 2xx with a matching eventId acknowledgement marks the row synced.
        """
        with self._send_lock:
            # Per-order FIFO: never overtake an older pending event of the same order (the backend answers
            # an early `complete` with 422 and that counts towards parking the event).
            try:
                if has_older_blocking_outbox(req_payload.get("orderId"), row_id):
                    logger.debug("Outbox event %s waits for an older event of order %s.", event_id, req_payload.get("orderId"))
                    return False
            except Exception as exc:
                logger.warning("Outbox ordering check failed (%s); sending anyway.", exc)
            self._inflight.add(row_id)
            try:
                norm_path = normalize_canonical_path(url)
                body = json.dumps(req_payload).encode("utf-8")
                headers = get_auth_headers(body, method=method, path=norm_path)
                try:
                    if method == "PATCH":
                        r = requests.patch(url, data=body, headers=headers, timeout=8)
                    else:
                        r = requests.post(url, data=body, headers=headers, timeout=8)
                except Exception as exc:
                    logger.warning("Network failure reaching %s: %s. Event stays in outbox.", norm_path, exc)
                    schedule_outbox_retry(row_id, str(exc))
                    return False

                if 200 <= r.status_code < 300:
                    try:
                        data = r.json() if r.content else {}
                    except Exception:
                        data = {}
                    if isinstance(data, dict) and data.get("acknowledged") is True and data.get("eventId") == event_id:
                        mark_outbox_synced(row_id)
                        return True
                    err = f"HTTP {r.status_code}: Missing or mismatched eventId ack (expected {event_id})"
                    logger.warning("Cloud request to %s rejected: %s", norm_path, err)
                    schedule_outbox_retry(row_id, err, status_code=r.status_code)
                    return False

                err = f"HTTP {r.status_code}: {r.text[:200]}"
                logger.warning("Outbox event %s to %s rejected (%s).", event_id, norm_path, err)
                status = schedule_outbox_retry(row_id, err, status_code=r.status_code, park_after=OUTBOX_PARK_AFTER)
                if status == "parked" and event_id not in self._parked_alerted:
                    self._parked_alerted.add(event_id)
                    logger.critical(
                        "ALERT: outbox event %s (%s) PARKED after %d rejections (%s). It is kept in SQLite; "
                        "inspect with `printbar status` / requeue with `printbar repair --requeue-parked`.",
                        event_id, norm_path, OUTBOX_PARK_AFTER, err,
                    )
                return False
            finally:
                self._inflight.discard(row_id)

    def flush_outbox(self, force: bool = False) -> None:
        """Retry pending events due for transmission with exponential backoff & verified ack."""
        now = time.time()
        if not force and now - self.last_outbox_flush_time < 10:
            return
        self.last_outbox_flush_time = now

        events = get_pending_outbox(limit=5, due_only=True)
        for ev in events:
            self._pet_watchdog()
            ev_id = ev["id"]
            if ev_id in self._inflight:
                continue
            event_id = ev.get("event_id")
            try:
                payload = json.loads(ev["payload_json"])
                url = payload.pop("_url", f"{CLOUD_API_URL}/api/device/jobs/{ev.get('job_id') or ''}")
                method = payload.pop("_method", "POST").upper()
                payload["eventId"] = event_id
                req_payload = {k: v for k, v in payload.items() if not k.startswith("_")}
                self._deliver(ev_id, event_id, url, method, req_payload)
            except Exception as exc:
                logger.warning("Outbox transmission error for #%s: %s", event_id, exc)
                schedule_outbox_retry(ev_id, str(exc))

    # ------------------------------------------------------------------
    # Durable Command Handling (Lease Recovery & Execution Ack)
    # ------------------------------------------------------------------

    def poll_and_execute_commands(self) -> None:
        """Poll and execute operator commands from the Admin Control Centre."""
        now = time.time()
        if now - self.last_command_poll_time < COMMAND_POLL_INTERVAL:
            return
        self.last_command_poll_time = now

        try:
            path = "/api/agent/commands"
            headers = get_auth_headers(b"", method="GET", path=path)
            res = requests.get(
                f"{CLOUD_API_URL}{path}?kioskId={DEVICE_ID}",
                headers=headers,
                timeout=8,
            )
            if res.status_code != 200:
                return

            commands = res.json().get("commands", [])
            for cmd in commands:
                self._pet_watchdog()
                self._execute_command(cmd)

        except Exception as exc:
            logger.debug("Command poll error: %s", exc)

    def _execute_command(self, cmd: Dict[str, Any]) -> None:
        cmd_id = str(cmd.get("id", ""))
        action = cmd.get("command", "")
        printer_id = cmd.get("printerId", "")
        payload = cmd.get("payload") or {}

        existing = get_command_state(cmd_id) if cmd_id else None
        if existing:
            st = existing.get("status")
            if st == "ack_confirmed":
                logger.info("Command #%s already fully acknowledged — skipping.", cmd_id)
                return

            if st in ("result_persisted", "ack_pending", "execution_completed"):
                logger.info("Command #%s was already executed locally — retrying acknowledgement.", cmd_id)
                res_obj = {}
                try:
                    res_obj = json.loads(existing.get("result_json") or "{}")
                except Exception:
                    pass
                saved_status = res_obj.get("status", "succeeded")
                saved_data = res_obj.get("data") or {}
                saved_msg = str(saved_data.get("result") or res_obj.get("result") or "")

                ack_ok = self._acknowledge_command(cmd_id, saved_status, saved_msg)
                if ack_ok:
                    record_command_state(cmd_id, action, "ack_confirmed", saved_status, {"result": saved_msg})
                else:
                    record_command_state(cmd_id, action, "ack_pending", saved_status, {"result": saved_msg})
                return

        if cmd_id:
            record_command_state(cmd_id, action, "received")
            record_command_state(cmd_id, action, "execution_started")

        logger.info("Executing remote command #%s: %s (printer: %s)", cmd_id, action, printer_id)

        status = "succeeded"
        result_msg = ""
        busy = self.job_active()

        try:
            target_queue = CANON_QUEUE if printer_id and "canon" in printer_id.lower() else KYOCERA_QUEUE

            # These would cancel or kill a job that is printing right now: refuse while busy.
            if busy and action in ("clear_stuck_jobs", "restart_agent", "restart_print_service"):
                status = "failed"
                result_msg = f"Refused '{action}': a print job ({self._active_order}) is in progress. Retry when idle."
            elif action == "test_print":
                ok, cups_id, err = self.cups.print_test_page(target_queue)
                if ok:
                    result_msg = f"Test page sent to {target_queue} (CUPS: {cups_id})"
                else:
                    status = "failed"
                    result_msg = f"Test print failed: {err}"

            elif action == "fetch_cups_queue":
                items = self.cups.get_cups_queue(target_queue)
                result_msg = f"Queue {target_queue}: {len(items)} job(s) pending."

            elif action == "clear_stuck_jobs":
                ok = self.cups.clear_stuck_jobs(target_queue)
                result_msg = f"Cleared stuck jobs on {target_queue}." if ok else "Failed to clear stuck jobs."
                if not ok:
                    status = "failed"

            elif action == "restart_print_service":
                ok, msg = self.cups.restart_cups()
                result_msg = msg
                if not ok:
                    status = "failed"

            elif action in ("run_diagnostics", "refresh_status"):
                states = self._get_printer_states()
                telem = self.get_system_telemetry()
                result_msg = (
                    f"K:{states['kyocera'].get('state')} C:{states['canon'].get('state')} "
                    f"Temp:{telem.get('tempC')}C CPU:{telem.get('cpuPct')}% "
                    f"PaperEstimate K:{self.kyocera_paper} C:{self.canon_paper}"
                )

            elif action == "refill_paper":
                target_printer = payload.get("printer", "both")
                amount = int(payload.get("amount", 250))
                if target_printer in ("kyocera", "both"):
                    self.kyocera_paper = amount
                if target_printer in ("canon", "both"):
                    self.canon_paper = amount
                self.paper_ready = True
                result_msg = f"Paper refilled: {target_printer} -> {amount} sheets."

            elif action == "cancel_job":
                job_id = payload.get("cupsJobId", "")
                if job_id and job_id == self._active_cups_job:
                    status = "failed"
                    result_msg = f"Refused: {job_id} is the job being printed right now."
                else:
                    ok = self.cups.cancel_job(job_id) if job_id else False
                    result_msg = f"Cancelled CUPS job {job_id}." if ok else f"Could not cancel {job_id}."
                    if not ok:
                        status = "failed"

            elif action == "fan_override":
                # Time-limited only: the controller caps the duration and the override lives in memory.
                try:
                    secs = float(payload.get("seconds") if payload.get("seconds") is not None
                                 else float(payload.get("minutes", 10)) * 60)
                except (TypeError, ValueError):
                    secs = -1.0
                res = self.thermal.set_override(str(payload.get("state", "")).lower(), secs)
                if res.get("ok"):
                    result_msg = f"Fan override {res['state']} for {res['seconds']}s" + (" (capped)" if res.get("clamped") else "")
                else:
                    status = "failed"
                    result_msg = f"Fan override refused: {res.get('error')}"

            elif action == "fan_auto":
                had = self.thermal.clear_override()
                result_msg = "Fan override cleared; automatic control." if had else "No fan override was active."

            elif action == "restart_agent":
                result_msg = "Agent restarting: clean exit, systemd restarts it."
                ack_ok = self._acknowledge_command(cmd_id, status, result_msg)
                if cmd_id and ack_ok:
                    record_command_state(cmd_id, action, "ack_confirmed", status, {"result": result_msg})
                self._stop_event.set()  # main loop exits cleanly; Restart=always brings it back
                return

            else:
                result_msg = f"Unsupported command '{action}'"
                status = "failed"

        except Exception as exc:
            status = "failed"
            result_msg = f"Exception executing '{action}': {exc}"
            logger.error(result_msg)

        if cmd_id:
            record_command_state(cmd_id, action, "execution_completed", status, {"result": result_msg})
            record_command_state(cmd_id, action, "result_persisted", status, {"result": result_msg})
            record_command_state(cmd_id, action, "ack_pending", status, {"result": result_msg})

        ack_confirmed = self._acknowledge_command(cmd_id, status, result_msg)
        if cmd_id and ack_confirmed:
            record_command_state(cmd_id, action, "ack_confirmed", status, {"result": result_msg})

    def _acknowledge_command(self, cmd_id: str, status: str, result: str) -> bool:
        if not cmd_id:
            return False
        try:
            path = f"/api/agent/commands/{cmd_id}"
            body = json.dumps({"status": status, "result": result[:500]}).encode("utf-8")
            headers = get_auth_headers(body, method="POST", path=path)
            res = requests.post(f"{CLOUD_API_URL}{path}", data=body, headers=headers, timeout=8)
            if 200 <= res.status_code < 300:
                data = res.json() if res.content else {}
                return bool(data.get("ok") or data.get("acknowledged"))
            return False
        except Exception as exc:
            logger.warning("Could not acknowledge command #%s to backend: %s", cmd_id, exc)
            return False

    # ------------------------------------------------------------------
    # Job Polling & Claiming (claim on the main thread, print on a worker thread)
    # ------------------------------------------------------------------

    def poll_and_process_jobs(self) -> None:
        """Poll cloud for available paid jobs. Returns immediately while a job is printing."""
        if self.degraded or self._stop_event.is_set() or self.draining:
            return
        if self.job_active():
            return
        if self.maintenance_mode:
            return

        if self.kyocera_paper <= 0 and self.canon_paper <= 0:
            logger.warning("Both paper trays exhausted — skipping job polling until refilled.")
            return

        try:
            path = "/api/device/jobs"
            headers = get_auth_headers(b"", method="GET", path=path)
            res = requests.get(f"{CLOUD_API_URL}{path}", headers=headers, timeout=8)
            if res.status_code != 200:
                return

            jobs = res.json().get("jobs", [])
            if not jobs:
                return

            self._claim_and_execute_job(jobs[0]["orderId"])

        except Exception as exc:
            logger.error("Error polling jobs: %s", exc)

    def _claim_and_execute_job(self, order_id: str, wait: bool = False) -> None:
        """
        Atomically claim an order, then run the print pipeline on a worker thread
        (wait=True joins it; used by tests and the CLI).
        """
        idempotency_key = f"{order_id}-{DEVICE_ID}"
        path = "/api/device/jobs"
        body = json.dumps({"orderId": order_id, "idempotencyKey": idempotency_key}).encode("utf-8")
        headers = get_auth_headers(body, method="POST", path=path)

        try:
            res = requests.post(f"{CLOUD_API_URL}{path}", data=body, headers=headers, timeout=10)
            if res.status_code != 200:
                logger.info("Could not claim job %s: %s", order_id, res.text[:200])
                return

            claim = res.json()
            job_ref = claim["jobRef"]
            settings = claim["settings"]
            docs = claim["docs"]
            pages_to_print = claim["pagesToPrint"]
            claim_attempts = claim.get("attempts") or []
            if not claim_attempts and claim.get("attemptId"):
                claim_attempts = [{"attemptId": claim["attemptId"], "attemptNo": 1, "docId": None}]
            color_mode = settings.get("colorMode", "bw")
            copies = int(settings.get("copies", 1))
            sides = settings.get("sides", "single")
            pages_per_sheet = int(settings.get("pagesPerSheet", 1))

            # Routing: B&W -> Kyocera, colour -> Canon.
            primary_queue = CANON_QUEUE if color_mode == "color" else KYOCERA_QUEUE
            logger.info(
                "Claimed job %s (%s) -> queue: %s, total pages: %d, docs: %d, attempts: %d",
                order_id,
                job_ref,
                primary_queue,
                pages_to_print,
                len(docs),
                len(claim_attempts),
            )

            record_job_claimed(
                order_id,
                job_ref,
                primary_queue,
                pages_to_print,
                color_mode,
                copies,
                settings,
                idempotency_key=idempotency_key,
                sided=sides,
                pages_per_sheet=pages_per_sheet,
            )

            self._start_job_thread(order_id, job_ref, primary_queue, docs, settings, pages_to_print, claim_attempts)
            if wait and self._job_thread is not None:
                self._job_thread.join()

        except Exception as exc:
            logger.error("Error claiming job %s: %s", order_id, exc)

    def _start_job_thread(self, order_id, job_ref, primary_queue, docs, settings, pages_to_print, claim_attempts) -> None:
        self._active_order = order_id

        def _target() -> None:
            try:
                self._execute_print_pipeline(
                    order_id, job_ref, primary_queue, docs, settings, pages_to_print,
                    claim_attempts=claim_attempts,
                )
            except Exception as exc:  # pipeline handles its own errors; this is the last resort
                logger.critical("Print thread for %s crashed: %s", order_id, exc, exc_info=True)
            finally:
                self._active_order = None
                self._active_cups_job = None

        t = threading.Thread(target=_target, name=f"print-{order_id}", daemon=True)
        self._job_thread = t
        t.start()

    # ------------------------------------------------------------------
    # Print Pipeline Execution (runs on the print thread)
    # ------------------------------------------------------------------

    def _route_printer(self, color_mode: str, primary_queue: str) -> Tuple[str, bool]:
        """
        Pick the queue BEFORE anything is printed. Colour -> Canon only. B&W -> Kyocera, and only if
        Kyocera is not ready, Canon (B&W fallback). Re-probes up to PREFLIGHT_RETRIES times when
        nothing is ready, then raises PrePrintError (refundable: nothing was submitted).
        Returns (queue, rerouted).
        """
        target = "canon" if printer_role_of_queue(primary_queue) == "canon" else "kyocera"
        can_fallback = color_mode == "bw" and target == "kyocera"
        reason = fb_reason = ""
        for attempt in range(self.PREFLIGHT_RETRIES + 1):
            ready, reason = self.monitor.is_printer_ready(target)
            if ready:
                return primary_queue, False
            if can_fallback:
                fb_ready, fb_reason = self.monitor.is_printer_ready("canon")
                if fb_ready:
                    logger.warning(
                        "Kyocera not ready before job start (%s) — safely routing B&W job to Canon.", reason,
                    )
                    return CANON_QUEUE, True
            if attempt < self.PREFLIGHT_RETRIES and not self._stop_event.is_set():
                self._sleep(self.PREFLIGHT_RETRY_DELAY)
        if can_fallback:
            raise PrePrintError(
                "printers_unavailable",
                f"Kyocera not ready ({reason}) and Canon backup also not ready ({fb_reason}).",
            )
        raise PrePrintError("printer_unavailable", f"Target printer '{primary_queue}' is not ready: {reason}")

    def _ensure_backend_attempt(self, **kwargs) -> Optional[Dict[str, Any]]:
        """Create a backend attempt, retrying briefly. Returns None only if the backend stays unreachable."""
        for i in range(self.ATTEMPT_CREATE_RETRIES):
            created = self._create_backend_attempt(**kwargs)
            if created:
                return created
            if i < self.ATTEMPT_CREATE_RETRIES - 1:
                self._sleep(self.ATTEMPT_CREATE_DELAY * (i + 1))
        return None

    def _execute_print_pipeline(
        self,
        order_id: str,
        job_ref: str,
        primary_queue: str,
        docs: List[Dict[str, Any]],
        settings: Dict[str, Any],
        pages_to_print: int,
        claim_attempts: Optional[List[Dict[str, Any]]] = None,
    ) -> None:
        """
        Print pipeline with per-attempt backend identity, 1-to-1 CUPS job binding,
        multi-document tracking and strict timeout enforcement.

        print_started flips to True the moment any print data is (or may have been) handed to
        CUPS. A failure while it is still False is a PRE-PRINT failure: reported with
        manualReview=false so the backend refunds automatically. After it flips, every
        failure goes to manual review.
        """
        job_dir = Path(DOCUMENT_STORAGE_DIR) / uuid.uuid4().hex
        job_dir.mkdir(mode=0o700, parents=True, exist_ok=True)
        self._active_dir = job_dir

        downloaded_files: List[Tuple[str, str, int]] = []
        total_pages_printed = 0
        cups_job_id: Optional[str] = None
        attempt_id: Optional[int] = None
        current_attempt_uid: Optional[str] = None
        attempt_no = 0
        preflight_rerouted = False
        print_started = False
        leftover_cups_job: Optional[str] = None

        color_mode = settings.get("colorMode", "bw")
        copies = int(settings.get("copies", 1))
        paper_size = settings.get("paperSize", "A4")
        sides = settings.get("sides", "single")
        orientation = settings.get("orientation", "portrait")
        number_up = int(settings.get("pagesPerSheet", 1))

        # The backend imposes N-up into the PDF it serves (src/lib/server/imposition.ts), so the
        # agent must NOT pass number-up to CUPS as well (that would impose twice).
        # If a future backend sends X-PrintBar-Imposed: 0 the agent applies it itself.
        agent_applies_nup = False

        first_backend_attempt = next(
            (a.get("attemptId") for a in (claim_attempts or []) if self._is_backend_attempt_id(a.get("attemptId"))),
            None,
        )

        try:
            # 1. Settings validation
            if number_up not in (1, 2, 4, 6, 9, 16):
                raise PrePrintError("invalid_settings", f"Invalid N-up value: {number_up}. Supported: 1, 2, 4, 6, 9, 16")

            primary_queue, preflight_rerouted = self._route_printer(color_mode, primary_queue)

            # 2. Multi-document Download
            for doc in docs:
                doc_id = doc["id"]
                # Match the backend: pagesAttempted = (selected ?? pages) * copies
                doc_pages = int(doc.get("selected") or doc.get("pages") or 1)
                dl_path = f"/api/device/jobs/{order_id}/files/{doc_id}"
                dl_url = f"{CLOUD_API_URL}{dl_path}"
                headers = get_auth_headers(b"", method="GET", path=dl_path)

                logger.info("Downloading document %s for order %s...", doc_id, order_id)
                try:
                    dl_res = requests.get(dl_url, headers=headers, timeout=60, stream=True)
                    if dl_res.status_code != 200:
                        raise PrePrintError("download_failed", f"Failed to download document {doc_id}: HTTP {dl_res.status_code}")

                    ct = dl_res.headers.get("Content-Type", "")
                    if str(dl_res.headers.get("X-PrintBar-Imposed", "1")).strip() == "0":
                        agent_applies_nup = True
                    ext = "pdf" if "pdf" in ct else doc.get("kind", "pdf")
                    file_path = str(job_dir / f"{doc_id}.{ext}")

                    with open(file_path, "wb") as fh:
                        for chunk in dl_res.iter_content(chunk_size=65536):
                            fh.write(chunk)
                    os.chmod(file_path, 0o600)
                except PrePrintError:
                    raise
                except Exception as dl_exc:
                    raise PrePrintError("download_failed", f"Failed to download document {doc_id}: {dl_exc}")
                downloaded_files.append((doc_id, file_path, doc_pages))

            # 3. Notify cloud: Processing
            self._report_processing(order_id)

            canonical_printer = self._canonical_printer(primary_queue)
            attempts_pool = list(claim_attempts or [])
            all_acked = True
            effective_nup = number_up if agent_applies_nup else 1
            if number_up > 1 and not agent_applies_nup:
                logger.info("N-up %d is imposed by the backend in the PDF; not passing number-up to CUPS.", number_up)

            # 4. Print each document with its own unique attempt & CUPS job ID
            for idx, (doc_id, file_path, doc_pages) in enumerate(downloaded_files):
                expected_doc_pages = doc_pages * copies                      # logical pages (backend unit)
                expected_impressions = math.ceil(doc_pages / number_up) * copies   # physical sides
                attempt_no += 1

                matched = None
                for cand in attempts_pool:
                    cand_doc = cand.get("docId")
                    if cand_doc == doc_id or (cand_doc is None and idx == 0):
                        matched = cand
                        break
                if matched is None and idx < len(attempts_pool):
                    matched = attempts_pool[idx]

                attempt_uid: Optional[str] = None
                if matched and (matched.get("printerName") in (None, canonical_printer)) and not preflight_rerouted:
                    attempt_uid = matched.get("attemptId")
                    attempt_no = int(matched.get("attemptNo") or attempt_no)
                else:
                    supersede_id = matched.get("attemptId") if (matched and preflight_rerouted) else None
                    created = self._ensure_backend_attempt(
                        order_id=order_id,
                        printer=canonical_printer,
                        doc_id=doc_id,
                        is_fallback=preflight_rerouted,
                        pages_attempted=expected_doc_pages,
                        supersede_attempt_id=supersede_id,
                        reason=f"Pre-flight fallback from {KYOCERA_QUEUE} to {CANON_QUEUE}" if preflight_rerouted else None,
                    )
                    if created:
                        attempt_uid = created.get("attemptId")
                        attempt_no = int(created.get("attemptNo") or attempt_no)

                if not attempt_uid:
                    # Never print under a local ATT-LOC id: every update for it would 404 forever.
                    msg = f"Could not obtain a backend print attempt for document {doc_id}."
                    if print_started:
                        raise RuntimeError(msg + " Earlier documents were already printed.")
                    raise PrePrintError("attempt_unavailable", msg)

                current_attempt_uid = attempt_uid
                attempt_id = record_print_attempt(
                    order_id,
                    attempt_no,
                    primary_queue,
                    attempt_id=attempt_uid,
                    doc_id=doc_id,
                )

                success, cups_job_id, err = self.cups.print_file(
                    file_path=file_path,
                    printer_queue=primary_queue,
                    copies=copies,
                    color_mode=color_mode,
                    paper_size=paper_size,
                    sides=sides,
                    orientation=orientation,
                    number_up=effective_nup,
                )

                if cups_job_id == UNCERTAIN_JOB_ID:
                    print_started = True  # lp may have created a job
                if success and cups_job_id:
                    print_started = True

                if not success or not cups_job_id:
                    if attempt_id:
                        update_print_attempt(attempt_id, result="failed", error_msg=err, ended=True)
                    if cups_job_id == UNCERTAIN_JOB_ID:
                        logger.critical("Uncertain print submission for %s. Halting for MANUAL_REVIEW.", order_id)
                        mark_job_manual_review(order_id, f"Uncertain submission on {primary_queue}: {err}")
                        self._report_failure(
                            order_id,
                            total_pages_printed,
                            f"MANUAL_REVIEW: {err}",
                            attempt_id=attempt_uid,
                            manual_review=True,
                        )
                        return
                    if print_started:
                        raise RuntimeError(f"CUPS print submission failed on '{primary_queue}': {err}")
                    # lp rejected the submission outright: nothing exists in CUPS, nothing printed.
                    raise PrePrintError("submit_rejected", f"CUPS rejected the submission on '{primary_queue}': {err}")

                leftover_cups_job = cups_job_id
                self._active_cups_job = cups_job_id
                if attempt_id:
                    update_print_attempt(attempt_id, cups_job_id=cups_job_id, cups_state="pending")

                update_job_progress(order_id, total_pages_printed, cups_job_id=cups_job_id, status="printing")

                # Persist (attemptId, cupsJobId) binding on backend BEFORE progress or completion
                self._bind_attempt(order_id, attempt_uid, canonical_printer, cups_job_id)
                self._report_progress(
                    order_id,
                    0,
                    cups_job_id=cups_job_id,
                    status="printing",
                    attempt_id=attempt_uid,
                    printer=canonical_printer,
                )

                # 5. Monitor CUPS with strict timeout. Progress is only what CUPS/the printer REPORT.
                doc_impr_completed = 0
                poll_start = time.time()
                timeout_secs = max(120, expected_doc_pages * 25)
                terminal_completed = False

                while time.time() - poll_start < timeout_secs:
                    self._pet_watchdog()
                    prog = self.cups.get_job_progress(cups_job_id)
                    state = prog.get("state", "processing")
                    impr = prog.get("impressions_completed")
                    phys = prog.get("sheets_completed")

                    # impr is None => not reported: no percentage is invented, the job simply shows "printing".
                    if isinstance(impr, int) and impr > doc_impr_completed:
                        delta_logical = min(expected_doc_pages, impr * number_up) - min(expected_doc_pages, doc_impr_completed * number_up)
                        doc_impr_completed = impr
                        total_pages_printed = min(pages_to_print, total_pages_printed + max(0, delta_logical))
                        update_job_progress(
                            order_id,
                            total_pages_printed,
                            cups_job_id=cups_job_id,
                            physical_sheets=phys,
                        )
                        if attempt_id:
                            update_print_attempt(
                                attempt_id,
                                cups_state=state,
                                pages_printed=min(expected_doc_pages, doc_impr_completed * number_up),
                                sheets_printed=phys,
                            )
                        if state != "completed":
                            self._report_progress(
                                order_id,
                                min(expected_doc_pages, doc_impr_completed * number_up),
                                cups_job_id=cups_job_id,
                                status="printing",
                                attempt_id=attempt_uid,
                                printer=canonical_printer,
                                measured={"impressions": impr, "sheets": phys, "expectedImpressions": expected_impressions,
                                          "source": prog.get("source")},
                            )

                    if state == "completed":
                        terminal_completed = True
                        logger.info("CUPS job %s confirmed completed (attempt %s).", cups_job_id, attempt_uid)
                        if isinstance(impr, int) and impr < expected_impressions:
                            logger.warning(
                                "CUPS job %s completed but reported %d/%d impressions. The CUPS impression counter "
                                "counts pages sent to the printer; completion is accepted on job-state=completed.",
                                cups_job_id, impr, expected_impressions,
                            )
                        total_pages_printed = min(pages_to_print, total_pages_printed + (expected_doc_pages - min(expected_doc_pages, doc_impr_completed * number_up)))
                        if attempt_id:
                            update_print_attempt(
                                attempt_id,
                                cups_state="completed",
                                result="completed",
                                pages_printed=expected_doc_pages,
                                sheets_printed=phys,
                                ended=True,
                            )
                        ack = self._report_complete(
                            order_id,
                            expected_doc_pages,
                            cups_job_id,
                            attempt_id=attempt_uid,
                            printer=canonical_printer,
                        )
                        if not ack:
                            all_acked = False
                        leftover_cups_job = None
                        self._active_cups_job = None
                        break

                    elif state in ("stopped", "canceled", "aborted"):
                        if attempt_id:
                            update_print_attempt(
                                attempt_id,
                                cups_state=state,
                                result="failed",
                                error_msg=f"CUPS state: {state}",
                                pages_printed=min(expected_doc_pages, doc_impr_completed * number_up),
                                ended=True,
                            )
                        raise RuntimeError(
                            f"Printer hardware fault: CUPS job {cups_job_id} halted in state '{state}' "
                            f"at impression {doc_impr_completed}/{expected_impressions}. Output unclear — requires manual review."
                        )

                    self._sleep(1.5)

                if not terminal_completed:
                    raise RuntimeError(
                        f"Print monitoring timed out after {timeout_secs}s for CUPS job {cups_job_id}. "
                        f"Terminal completion was not verified by hardware. Flagging for manual review."
                    )

            # 6. Mark order locally completed after all attempts finished
            if all_acked:
                mark_job_completed(order_id)
                logger.info("Job %s fully completed and acknowledged by cloud.", order_id)
            else:
                logger.warning("Job %s finished printing but cloud acknowledgement pending. Outbox will retry.", order_id)

        except Exception as exc:
            logger.error("Job %s execution failed: %s", order_id, exc)
            if attempt_id:
                update_print_attempt(attempt_id, result="failed", error_msg=str(exc), ended=True)

            if isinstance(exc, PrePrintError) and not print_started:
                # Nothing was submitted to CUPS: report as a refundable pre-print failure.
                mark_job_failed(order_id, f"pre_print:{exc.code}: {exc}")
                self._report_failure(
                    order_id,
                    0,
                    pre_print_reason(exc.code, str(exc)),
                    attempt_id=first_backend_attempt,
                    manual_review=False,
                    failure_stage="pre_print",
                    failure_code=exc.code,
                )
            else:
                mark_job_manual_review(order_id, str(exc))
                self._report_failure(
                    order_id,
                    total_pages_printed,
                    str(exc),
                    attempt_id=current_attempt_uid,
                    manual_review=True,
                )
                # Flag is persisted (SQLite + outbox) — only now remove a job that could still print later.
                if leftover_cups_job:
                    self._cancel_if_still_queued(leftover_cups_job)

        finally:
            self._active_cups_job = None
            # 7. Document Cleanup & Privacy
            for _, fp, _ in downloaded_files:
                self._secure_delete_file(fp)

            try:
                if job_dir.exists():
                    for f in job_dir.rglob("*"):
                        if f.is_file():
                            self._secure_delete_file(str(f))
                    shutil.rmtree(str(job_dir), ignore_errors=True)
            except Exception as rmtree_err:
                logger.error("Failed to remove job temp directory %s: %s", job_dir, rmtree_err)
            self._active_dir = None

    def _cancel_if_still_queued(self, cups_job_id: str) -> None:
        """After flagging: cancel the CUPS job unless CUPS says it already completed."""
        try:
            prog = self.cups.get_job_progress(cups_job_id)
        except Exception:
            prog = {}
        if prog.get("state") == "completed":
            return
        self._cancel_leftover_cups_job(cups_job_id, f"job flagged for manual review (state {prog.get('state')})")

    # ------------------------------------------------------------------
    # Cloud Communication with Outbox Fallback
    # ------------------------------------------------------------------

    def _cloud_request(self, path: str, payload: Dict[str, Any], method: str = "POST") -> bool:
        """
        Persist the event in the durable outbox FIRST, then try to deliver it inline.
        Only HTTP 2xx WITH a verified matching eventId acknowledgement marks the event synced.
        """
        url = f"{CLOUD_API_URL}{path}" if not path.startswith("http") else path

        event_id = payload.get("eventId") or f"evt_{uuid.uuid4().hex}"
        payload["eventId"] = event_id
        payload["kioskId"] = DEVICE_ID
        payload["_url"] = url
        payload["_method"] = method

        row_id = save_outbox_event("cloud_request", payload.get("orderId"), payload, DEVICE_ID, event_id=event_id)

        req_payload = {k: v for k, v in payload.items() if not k.startswith("_")}
        return self._deliver(row_id, event_id, url, method, req_payload)

    def _create_backend_attempt(
        self,
        order_id: str,
        printer: str,
        doc_id: Optional[str] = None,
        is_fallback: bool = False,
        pages_attempted: Optional[int] = None,
        supersede_attempt_id: Optional[str] = None,
        reason: Optional[str] = None,
    ) -> Optional[Dict[str, Any]]:
        """Create a new unique print attempt on the backend (for retries, fallbacks, or reroutes)."""
        path = f"/api/device/jobs/{order_id}?action=attempt"
        url = f"{CLOUD_API_URL}{path}"
        norm_path = normalize_canonical_path(url)
        event_id = f"evt_{uuid.uuid4().hex}"
        payload: Dict[str, Any] = {
            "eventId": event_id,
            "orderId": order_id,
            "kioskId": DEVICE_ID,
            "printer": self._canonical_printer(printer),
            "isFallback": is_fallback,
        }
        if doc_id:
            payload["docId"] = doc_id
        if pages_attempted is not None:
            payload["pagesAttempted"] = pages_attempted
        if supersede_attempt_id:
            payload["supersedeAttemptId"] = supersede_attempt_id
        if reason:
            payload["reason"] = reason

        body = json.dumps(payload).encode("utf-8")
        headers = get_auth_headers(body, method="POST", path=norm_path)
        try:
            res = requests.post(url, data=body, headers=headers, timeout=8)
            if 200 <= res.status_code < 300:
                data = res.json() if res.content else {}
                if isinstance(data, dict) and data.get("attemptId"):
                    return data
        except Exception as exc:
            logger.warning("Failed creating backend attempt for %s: %s", order_id, exc)
        return None

    def _bind_attempt(self, order_id: str, attempt_id: str, printer: str, cups_job_id: str) -> bool:
        """Persist 1-to-1 (attemptId, cupsJobId) ownership before sending progress or completion."""
        payload = {
            "orderId": order_id,
            "attemptId": attempt_id,
            "printer": self._canonical_printer(printer),
            "cupsJobId": cups_job_id,
        }
        return self._cloud_request(f"/api/device/jobs/{order_id}?action=bind", payload, method="POST")

    def _report_processing(self, order_id: str) -> bool:
        payload = {"orderId": order_id}
        return self._cloud_request(f"/api/device/jobs/{order_id}?action=processing", payload, method="POST")

    def _report_progress(
        self,
        order_id: str,
        pages_printed: int,
        cups_job_id: Optional[str] = None,
        status: Optional[str] = None,
        attempt_id: Optional[str] = None,
        printer: Optional[str] = None,
        measured: Optional[Dict[str, Any]] = None,
    ) -> bool:
        payload: Dict[str, Any] = {"pagesPrinted": pages_printed, "orderId": order_id}
        if attempt_id:
            payload["attemptId"] = attempt_id
        if printer:
            payload["printer"] = self._canonical_printer(printer)
        if cups_job_id:
            payload["cupsJobId"] = cups_job_id
        if status:
            payload["status"] = status
        # progressMeasured=false means pagesPrinted is NOT a measurement (backend must not show a percentage).
        payload["progressMeasured"] = bool(measured)
        if measured:
            payload["measured"] = measured
        return self._cloud_request(f"/api/device/jobs/{order_id}", payload, method="PATCH")

    def _report_complete(
        self,
        order_id: str,
        pages_printed: int,
        cups_job_id: Optional[str],
        attempt_id: Optional[str] = None,
        printer: Optional[str] = None,
    ) -> bool:
        payload: Dict[str, Any] = {
            "orderId": order_id,
            "pagesPrinted": pages_printed,
            "cupsJobId": cups_job_id,
        }
        if attempt_id:
            payload["attemptId"] = attempt_id
        if printer:
            payload["printer"] = self._canonical_printer(printer)
        return self._cloud_request(f"/api/device/jobs/{order_id}?action=complete", payload)

    def _report_failure(
        self,
        order_id: str,
        pages_printed: int,
        reason: str,
        attempt_id: Optional[str] = None,
        manual_review: bool = False,
        failure_stage: Optional[str] = None,
        failure_code: Optional[str] = None,
    ) -> bool:
        payload: Dict[str, Any] = {
            "orderId": order_id,
            "pagesPrinted": pages_printed,
            "reason": reason[:500],
            "manualReview": manual_review,
        }
        if attempt_id and self._is_backend_attempt_id(attempt_id):
            payload["attemptId"] = attempt_id
        if failure_stage:
            payload["failureStage"] = failure_stage
        if failure_code:
            payload["failureCode"] = failure_code
        return self._cloud_request(f"/api/device/jobs/{order_id}?action=fail", payload)

    # ------------------------------------------------------------------
    # Document Cleanup & Privacy
    # ------------------------------------------------------------------

    def _secure_delete_file(self, file_path: str) -> None:
        """
        Best-effort overwrite (random data) then unlink. NOTE: on SD/flash storage overwriting is
        NOT a guaranteed erase (wear levelling). The installer therefore keeps job files on tmpfs
        (/run/printbar/jobs) and disables CUPS job-file retention. This is defence in depth.
        """
        try:
            if not os.path.exists(file_path):
                return
            size = os.path.getsize(file_path)
            if size > 0:
                with open(file_path, "r+b") as fh:
                    remaining = size
                    while remaining > 0:
                        n = min(remaining, 1 << 20)
                        fh.write(os.urandom(n))
                        remaining -= n
                    fh.flush()
                    os.fsync(fh.fileno())
            os.remove(file_path)
            logger.debug("Successfully cleaned up customer file: %s", file_path)
        except Exception as exc:
            logger.error("DOCUMENT CLEANUP FAILURE for %s: %s", file_path, exc)

    # ------------------------------------------------------------------
    # State file (read by `printbar status`, update.sh drain wait)
    # ------------------------------------------------------------------

    def write_state_file(self) -> None:
        try:
            stats = get_outbox_stats()
            snap = self._status_snapshot or {}
            state = {
                "ts": time.time(),
                "version": AGENT_VERSION,
                "device_id": DEVICE_ID,
                "degraded": self.degraded,
                "config_errors": self.config_errors,
                "draining": self.draining,
                "active_job": self._active_order,
                "pending_outbox": stats.get("pending_events", 0),
                "parked_outbox": stats.get("parked_events", 0),
                "printers": {k: (v or {}).get("state") for k, v in snap.items()},
                "thermal": self.thermal_telemetry(),   # local view of a fan fault even while DEGRADED
            }
            tmp = Path(str(AGENT_STATE_FILE) + ".tmp")
            tmp.write_text(json.dumps(state), encoding="utf-8")
            os.replace(tmp, AGENT_STATE_FILE)
        except Exception as exc:
            logger.debug("Could not write state file: %s", exc)

    # ------------------------------------------------------------------
    # Main Daemon Loop
    # ------------------------------------------------------------------

    def run_once(self) -> None:
        """One iteration of the main-thread duties. Never blocks on a print job."""
        self._pet_watchdog()
        now = time.time()
        if not self.degraded:
            self.send_heartbeat()
            self._pet_watchdog()
            self.flush_outbox()
            self._pet_watchdog()
            self.poll_and_execute_commands()
            self._pet_watchdog()
            self.poll_and_process_jobs()

        if now - self.last_nonce_cleanup_time > 3600:
            cleanup_old_nonces(7200)
            self.last_nonce_cleanup_time = now
        if now - self.last_prune_time > 86400:
            try:
                counts = prune_history(HISTORY_RETENTION_DAYS)
                logger.info("History pruned: %s", counts)
            except Exception as exc:
                logger.warning("History prune failed: %s", exc)
            self.last_prune_time = now
        if now - self.last_sweep_time > 3600 and not self.job_active():
            self.sweep_job_dirs(min_age_seconds=3600)
            self.last_sweep_time = now
        if now - self.last_state_write >= 5:
            self.write_state_file()
            self.last_state_write = now

    def _install_signal_handlers(self) -> None:
        def _handler(signum, _frame):
            logger.warning("Signal %s received: stopping (finishing any active print first).", signum)
            self._stop_event.set()

        for sig in (signal.SIGTERM, signal.SIGINT):
            try:
                signal.signal(sig, _handler)
            except (ValueError, OSError):  # not on the main thread / unsupported platform
                pass

    def graceful_shutdown(self) -> None:
        """Stop claiming, let the active job finish (bounded), then flush the outbox one last time."""
        sdnotify.stopping("shutting down")
        deadline = time.time() + SHUTDOWN_JOB_WAIT_SECONDS
        while self.job_active() and time.time() < deadline:
            self._pet_watchdog()
            sdnotify.status(f"finishing job {self._active_order}")
            try:
                self.flush_outbox(force=True)
            except Exception:
                pass
            time.sleep(2)
        if self.job_active():
            logger.critical(
                "Shutdown budget exhausted while printing %s: the next start will flag it for manual review.",
                self._active_order,
            )
        for _ in range(3):
            try:
                self.flush_outbox(force=True)
            except Exception:
                break
        # Fan: stop the control loop only now (it must keep cooling while a print finishes), then drive
        # the relay to the safe state (fan ON) and release the line.
        self._thermal_stop.set()
        t = self._thermal_thread
        if t is not None and t.is_alive():
            t.join(timeout=5)
        try:
            self.thermal.shutdown()
        except Exception as exc:
            logger.error("Fan controller shutdown error: %s", exc)
        self.write_state_file()
        logger.info("PrintBar agent stopped.")

    def run(self) -> None:
        logger.info("PrintBar Agent daemon running — Device: %s", DEVICE_ID)
        self._install_signal_handlers()

        self._status_thread = threading.Thread(target=self._status_loop, name="printer-status", daemon=True)
        self._status_thread.start()

        # Own thread: independent of HTTP stalls in the main loop and of DEGRADED mode.
        self._thermal_thread = threading.Thread(
            target=self.thermal.run_loop, args=(self._thermal_stop, self._fan_job_active),
            name="thermal", daemon=True,
        )
        self._thermal_thread.start()

        sdnotify.ready("running" + (" (DEGRADED: not configured)" if self.degraded else ""))
        degraded_logged = 0.0

        while not self._stop_event.is_set():
            try:
                self.run_once()
                if self.degraded and time.time() - degraded_logged > 300:
                    logger.critical("DEGRADED (no cloud calls, no job claims): %s", "; ".join(self.config_errors))
                    degraded_logged = time.time()
                sdnotify.status(
                    "DEGRADED" if self.degraded else
                    ("printing " + self._active_order if self._active_order else "idle")
                )
            except Exception as exc:
                logger.error("Unhandled exception in agent loop: %s", exc, exc_info=True)

            self._stop_event.wait(POLL_INTERVAL_SECONDS)

        self.graceful_shutdown()


if __name__ == "__main__":
    PrintBarAgent().run()
