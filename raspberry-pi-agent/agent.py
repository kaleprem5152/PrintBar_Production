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
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone
from pathlib import Path
from typing import Dict, Any, List, Optional, Tuple, Union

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
    JOB_WAIT_SECONDS,
    DOCUMENT_STORAGE_DIR,
    AGENT_STATE_FILE,
    BOARD_REQUEST_FILE,
    DRAIN_FLAG_FILE,
    PRINTER_IDENTITY_FILE,
    OUTBOX_PARK_AFTER,
    DEFERRED_MONITOR_DEADLINE_SECONDS,
    RECONCILE_INTERVAL_SECONDS,
    MANUAL_REVIEW_RECHECK_INTERVAL_SECONDS,
    MANUAL_REVIEW_RECHECK_WINDOW_HOURS,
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
    supersede_older_progress,
    get_oldest_unsynced_outbox_order,
    mark_outbox_synced,
    schedule_outbox_retry,
    get_outbox_stats,
    record_command_state,
    get_command_state,
    cleanup_old_nonces,
    prune_history,
    record_printer_state,
    set_job_status,
    get_job,
    get_outbox_event,
    has_unsynced_outbox,
    get_deferred_attempts,
    get_manual_review_recheck_candidates,
    set_attempt_reconcile_state,
)
import cloud_http
from board_link import BoardFanDriver, BoardLink, load_board_config
from cups_manager import CupsManager
from fan_config import load_fan_config
from pi_flap import PiFlap, load_flap_config
from thermal_controller import ThermalController
from printer_finder import PrinterFinder
from printer_job import PrinterJob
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

# CUPS states (see CupsManager.get_job_progress). Only "completed" is a successful print.
CUPS_ACTIVE_STATES = ("pending", "held", "processing")
# A job that ended, or stopped, without a clean "job-completed-successfully".
CUPS_FAULT_STATES = ("stopped", "canceled", "aborted", "completed_with_errors", "terminal_unknown")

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


class _InertThermal:
    """Stand-in used only when the real ThermalController cannot even be constructed: reports a fault,
    drives nothing, and never raises, so the agent and printing keep working."""

    def __init__(self, error: str = ""):
        self.error = error

    def start(self) -> None:
        return None

    def shutdown(self) -> None:
        return None

    def snapshot(self) -> Dict[str, Any]:
        now = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.") + "000Z"
        return {
            "cpuTempC": None, "cabinetTempC": None, "tempSource": None,
            "fanState": "unknown", "controlMode": "auto",
            "lastTransitionAt": None, "lastTransitionReason": None, "activeJob": False,
            "fault": "controller_error", "telemetryAt": now,
        }

    def set_override(self, state: str, duration_s: float) -> Dict[str, Any]:
        return {"ok": False, "error": "fan controller unavailable (construction failed)"}

    def clear_override(self) -> bool:
        return False

    def run_loop(self, stop_event: threading.Event, job_active_fn: Any) -> None:
        stop_event.wait()


class PrintBarAgent:
    # Pre-flight: how often to re-probe printers before declaring a pre-print failure.
    PREFLIGHT_RETRIES = 3
    PREFLIGHT_RETRY_DELAY = 10
    ATTEMPT_CREATE_RETRIES = 3
    ATTEMPT_CREATE_DELAY = 1.5
    BIND_RETRIES = 3          # quick re-sends while printing when the cloud missed "printing has started"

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
        self.finders = [
            PrinterFinder("kyocera", r"PA3500", PRINTER_IDENTITY_FILE, self.cups.restart_cups),
            PrinterFinder("canon", r"GX6\d{3}", PRINTER_IDENTITY_FILE, self.cups.restart_cups),
        ]

        self.last_heartbeat_time = 0.0
        self.last_command_poll_time = 0.0
        self.last_outbox_flush_time = 0.0
        self.last_nonce_cleanup_time = 0.0
        self.last_prune_time = 0.0
        self.last_reconcile_time = 0.0
        self.last_manual_recheck_time = 0.0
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
        # Job announcements from the cloud (see _job_wait_loop)
        self._wake = threading.Event()              # ends the main loop's pause early
        self._announced_order: Optional[str] = None
        self._long_poll_ok_until = 0.0              # while in the future, the main loop need not poll itself

        # Fan automation lives INSIDE this process (no second service). Started first so the fan is in a
        # known, safe state (ON) before the slower startup work below. It never raises into the print path.
        self._thermal_stop = threading.Event()
        self._thermal_thread: Optional[threading.Thread] = None
        board_cfg = load_board_config()
        flap_cfg = load_flap_config()
        for w in flap_cfg.warnings:
            logger.warning("Flap config: %s", w)
        # Who moves the flap: the control board, or the Pi itself while there is no board.
        self.board: Union[BoardLink, PiFlap]
        if flap_cfg.enabled and not board_cfg.enabled:
            self.board = PiFlap(flap_cfg, request_file=BOARD_REQUEST_FILE)
        else:
            self.board = BoardLink(board_cfg, request_file=BOARD_REQUEST_FILE)
        self.board.start()
        try:
            fan_cfg = load_fan_config()
            on_board: Dict[str, Any] = {}
            if board_cfg.enabled and fan_cfg.backend == "board":
                on_board["driver"] = BoardFanDriver(self.board)
            if board_cfg.enabled and fan_cfg.temp_source == "board":
                on_board["temp_reader"] = lambda: self.board.read_temp("air")
                on_board["printer_reader"] = lambda: self.board.read_temp("printer")
            self.thermal = ThermalController(fan_cfg, **on_board)
        except Exception as exc:  # a fan-config/constructor bug must never stop the agent or prints
            logger.error("Fan controller could not be constructed: %s", exc, exc_info=True)
            self.thermal = _InertThermal(str(exc))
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
            snap = self.thermal.snapshot()
            board = self.board.snapshot()
            return snap if board is None else {**snap, "board": board}
        except Exception as exc:
            logger.error("Thermal snapshot failed: %s", exc)
            return {
                "cpuTempC": None,
                "cabinetTempC": None,
                "tempSource": None,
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
        """Cloud name of the printer. Also takes a name that is already the cloud's: callers pass results on."""
        is_canon = queue_or_name == "canon_gx6170" or printer_role_of_queue(queue_or_name) == "canon"
        return "canon_gx6170" if is_canon else "kyocera_pa3500x"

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

            if job.get("status") == "awaiting_cups":
                # Owned by reconcile_deferred_attempts(), which re-checks CUPS on every pass.
                logger.info("Job %s is awaiting CUPS confirmation; leaving it to the reconciler.", order_id)
                continue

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
                flagged = False
                deferred = False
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
                        if att.get("pages_expected"):
                            att_pages = int(att["pages_expected"])
                        elif sheets > 0:
                            att_pages = max(att.get("pages_printed") or 0, sheets)
                        else:
                            att_pages = att.get("pages_printed") or pages_to_print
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
                        # Deterministic eventId + durable outbox: an unacknowledged completion is retried,
                        # it never turns into a failure.
                        self._report_complete(
                            order_id,
                            att_pages,
                            cups_id,
                            attempt_id=att_uid,
                            printer=printer_q,
                        )
                    elif cups_state in CUPS_ACTIVE_STATES and prog.get("verified"):
                        # CUPS still has the job (queued/printing). It is neither failed nor completed:
                        # the background reconciler keeps checking the exact job id.
                        logger.warning(
                            "Attempt %s (CUPS %s) is still %s in CUPS after restart; deferring to reconciler.",
                            att_uid, cups_id, cups_state,
                        )
                        update_print_attempt(
                            att_pk,
                            cups_state=cups_state,
                            error_msg="MONITOR_TIMEOUT: agent restarted while the job was still in CUPS; deferred to reconciler",
                        )
                        deferred = True
                    elif cups_state in CUPS_FAULT_STATES:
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
                            manual_review=True,
                        )
                        if cups_state == "stopped":
                            self._cancel_leftover_cups_job(cups_id, "stopped job found at startup, flagged")
                        flagged = True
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
                            manual_review=True,
                        )
                        if cups_state in ("pending", "held"):
                            # Not started yet: it would print later, after an operator has refunded.
                            self._cancel_leftover_cups_job(cups_id, "pending job found at startup, flagged")
                        flagged = True
                        break

                if flagged:
                    continue
                if deferred:
                    set_job_status(order_id, "awaiting_cups", "Agent restarted while CUPS job(s) were still active")
                    continue
                if self._job_fully_printed(order_id, pages_to_print):
                    mark_job_completed(order_id)
                else:
                    logger.warning("Job %s: attempts confirmed but pages do not cover the order; flagging for MANUAL_REVIEW.", order_id)
                    mark_job_manual_review(order_id, "Recovered attempts do not cover every page of the order. Physical delivery unverified.")
                    self._report_failure(
                        order_id,
                        pages_printed=job.get("pages_printed", 0),
                        reason="Agent restarted during execution. Physical delivery uncertain. Flagged for manual review.",
                        manual_review=True,
                    )
                continue

            # No open CUPS submission. If every attempt already finished 'completed' and the printed
            # total covers the order, only the cloud acknowledgement is outstanding: the completion
            # events are in the durable outbox and will be delivered. Do NOT flag manual review.
            completed = [a for a in attempts if a.get("result") == "completed"]
            if completed and self._job_fully_printed(order_id, pages_to_print):
                # The completion may never have reached the outbox (crash between the local result and
                # the report). Re-send each one: the deterministic eventId makes it idempotent.
                for att in completed:
                    self._report_complete(
                        order_id,
                        int(att.get("pages_expected") or att.get("pages_printed") or pages_to_print or 1),
                        att.get("cups_job_id"),
                        attempt_id=att.get("attempt_id"),
                        printer=att.get("printer_queue") or job.get("printer_name"),
                    )
                logger.info(
                    "Job %s: all %d attempt(s) completed before the restart; completion re-sent, not failed.",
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
                manual_review=True,
            )

    @staticmethod
    def _job_fully_printed(order_id: str, pages_to_print: int) -> bool:
        """Every non-superseded attempt completed AND together they cover every page of the order."""
        attempts = [a for a in get_attempts_for_order(order_id) if a.get("result") != "superseded"]
        if not attempts or not all(a.get("result") == "completed" for a in attempts):
            return False
        done = sum(int(a.get("pages_expected") or a.get("pages_printed") or 0) for a in attempts)
        return done >= int(pages_to_print or 0)

    @staticmethod
    def _all_attempts_completed(order_id: str) -> bool:
        attempts = [a for a in get_attempts_for_order(order_id) if a.get("result") != "superseded"]
        return bool(attempts) and all(a.get("result") == "completed" for a in attempts)

    # ------------------------------------------------------------------
    # Background completion reconciler (incident PB-2026-00045)
    # ------------------------------------------------------------------

    def reconcile_deferred_attempts(self, force: bool = False) -> None:
        """
        Finish attempts whose completion the in-line monitor could not confirm.

        Runs every RECONCILE_INTERVAL_SECONDS from the main loop. For each attempt it asks
        CUPS (active list and completed history) about the exact bound job id:
          completed            -> report completion
          fault state          -> MANUAL_REVIEW (never resubmitted)
          still active/unknown -> keep waiting until DEFERRED_MONITOR_DEADLINE_SECONDS,
                                  then MANUAL_REVIEW ("completion unverified")
        """
        now = time.time()
        if not force and now - self.last_reconcile_time < RECONCILE_INTERVAL_SECONDS:
            return
        self.last_reconcile_time = now

        attempts = get_deferred_attempts()
        if not attempts:
            return

        completed_orders = set()
        for att in attempts:
            self._pet_watchdog()
            order_id = att["order_id"]
            att_pk = att["id"]
            att_uid = att.get("attempt_id")
            cups_id = att["cups_job_id"]
            printer_q = att.get("printer_queue") or KYOCERA_QUEUE
            pages = int(att.get("pages_expected") or att.get("job_pages_to_print") or 1)

            prog = self.cups.get_job_progress(cups_id)
            state = prog.get("state")

            if state == "completed" and prog.get("verified"):
                logger.info("Deferred attempt %s (CUPS %s) confirmed completed by CUPS.", att_uid, cups_id)
                update_print_attempt(
                    att_pk,
                    cups_state="completed",
                    result="completed",
                    pages_printed=pages,
                    sheets_printed=prog.get("sheets_completed") or 0,
                    ended=True,
                )
                self._report_complete(order_id, pages, cups_id, attempt_id=att_uid, printer=printer_q)
                completed_orders.add(order_id)
                continue

            age = int(att.get("age_seconds") or 0)
            if state in CUPS_FAULT_STATES or age >= DEFERRED_MONITOR_DEADLINE_SECONDS:
                if state in CUPS_FAULT_STATES:
                    why = f"CUPS job {cups_id} ended '{state}' ({prog.get('reason') or 'no reason'}) after the monitor timed out"
                else:
                    why = (
                        f"MONITOR_TIMEOUT: completion unverified after {age}s "
                        f"(last CUPS state '{state}') for CUPS job {cups_id}"
                    )
                logger.warning("Deferred attempt %s: %s. Flagging MANUAL_REVIEW.", att_uid, why)
                update_print_attempt(att_pk, cups_state=str(state or "unknown"), result="manual_review", error_msg=why, ended=True)
                mark_job_manual_review(order_id, why)
                self._report_failure(
                    order_id,
                    0,
                    f"MANUAL_REVIEW: {why}. Output uncertain; not reprinted.",
                    attempt_id=att_uid,
                    manual_review=True,
                )
                # Flag is persisted (SQLite + outbox): only now remove a job that could still print later.
                if state in CUPS_ACTIVE_STATES or state == "stopped":
                    self._cancel_if_still_queued(cups_id)
                continue
            # Still printing or not visible yet: check again next pass.

        for order_id in completed_orders:
            job = get_job(order_id) or {}
            if job.get("status") == "awaiting_cups" and self._job_fully_printed(order_id, job.get("pages_to_print") or 0):
                mark_job_completed(order_id)
                logger.info("Job %s completed after deferred CUPS confirmation.", order_id)

    def recheck_manual_review_attempts(self, force: bool = False) -> None:
        """
        Upgrade attempts that were flagged only because completion could not be confirmed,
        once CUPS job history proves the exact bound job completed successfully.
        """
        now = time.time()
        if not force and now - self.last_manual_recheck_time < MANUAL_REVIEW_RECHECK_INTERVAL_SECONDS:
            return
        self.last_manual_recheck_time = now

        for att in get_manual_review_recheck_candidates(MANUAL_REVIEW_RECHECK_WINDOW_HOURS):
            self._pet_watchdog()
            try:
                if has_unsynced_outbox(att["order_id"]):
                    # A queued event of this order (e.g. the `fail` flag) could land AFTER the reconcile
                    # and re-flag the order; wait until the outbox for it is drained or parked.
                    continue
                outcome = self.reconcile_attempt_from_history(att, dry_run=False)
                logger.info("Manual-review re-check for %s / %s: %s", att.get("order_id"), att.get("attempt_id"), outcome.get("action"))
            except Exception as exc:
                logger.warning("Manual-review re-check failed for %s: %s", att.get("attempt_id"), exc)

    def reconcile_attempt_from_history(self, att: Dict[str, Any], dry_run: bool = True) -> Dict[str, Any]:
        """
        Reconcile ONE locally flagged attempt against CUPS history and, if CUPS proves a
        clean completion, ask the cloud to move it manual_review -> completed.

        Never submits a print job. With dry_run=True nothing is sent or written.
        Must work on an agent built without __init__ (see reconcile_order.py).
        """
        order_id = att["order_id"]
        att_pk = att["id"]
        att_uid = att.get("attempt_id") or ""
        cups_id = att.get("cups_job_id") or ""
        printer_q = att.get("printer_queue") or KYOCERA_QUEUE
        out: Dict[str, Any] = {"orderId": order_id, "attemptId": att_uid, "cupsJobId": cups_id, "printer": self._canonical_printer(printer_q)}

        if not att_uid or att_uid.startswith("ATT-LOC-") or not cups_id:
            out.update(action="refused", reason="attempt has no backend attempt id or no bound CUPS job id")
            return out

        prog = self.cups.get_job_progress(cups_id)
        state = prog.get("state")
        out.update(cupsState=state, cupsReason=prog.get("reason"), cupsSource=prog.get("source"), cupsRaw=prog.get("raw"))

        if not (state == "completed" and prog.get("verified")):
            if state in CUPS_FAULT_STATES and not dry_run:
                set_attempt_reconcile_state(att_pk, f"not_completed:{state}")
            out.update(action="not_completed")
            return out

        pages = att.get("pages_expected")
        if not pages:
            siblings = [a for a in get_attempts_for_order(order_id) if a.get("result") != "superseded"]
            if len(siblings) == 1:
                pages = att.get("job_pages_to_print") or (get_job(order_id) or {}).get("pages_to_print")
        if not pages or int(pages) <= 0:
            if not dry_run:
                set_attempt_reconcile_state(att_pk, "needs_staff:pages_unknown")
            out.update(action="refused", reason="expected page count for this attempt is unknown")
            return out
        pages = int(pages)
        out["pagesPrinted"] = pages

        evidence = {
            "source": prog.get("source") or "lpstat",
            "state": "completed",
            "reason": prog.get("reason") or "",
            "raw": (prog.get("raw") or "")[:500],
        }
        out["evidence"] = evidence

        if dry_run:
            out.update(action="would_reconcile", eventId=f"rec_{att_uid}")
            return out

        status, data, text = self._report_reconcile(order_id, att_uid, cups_id, printer_q, pages, evidence)
        out.update(httpStatus=status, cloud=data)

        if status is not None and 200 <= status < 300 and data.get("acknowledged") is True and data.get("eventId") == f"rec_{att_uid}":
            original = (att.get("error_msg") or "")[:250]
            update_print_attempt(
                att_pk,
                cups_state="completed",
                result="completed",
                pages_printed=pages,
                error_msg=f"RECONCILED from CUPS history ({evidence['reason']}). Original flag: {original}",
            )
            set_attempt_reconcile_state(att_pk, "reconciled")
            if data.get("status") == "completed" and self._all_attempts_completed(order_id):
                mark_job_completed(order_id)
            out["action"] = "reconciled"
            return out

        if status in (400, 404, 409, 422):
            set_attempt_reconcile_state(att_pk, f"rejected:{status}")
            logger.warning("Cloud refused reconcile of %s (HTTP %s): %s", att_uid, status, (text or "")[:300])
            out.update(action="rejected", error=(data.get("error") if isinstance(data, dict) else None) or (text or "")[:300])
            return out

        out["action"] = "retry_later"
        return out

    def _report_reconcile(
        self,
        order_id: str,
        attempt_id: str,
        cups_job_id: str,
        printer: str,
        pages_printed: int,
        evidence: Dict[str, Any],
    ) -> Tuple[Optional[int], Dict[str, Any], str]:
        """
        Ask the cloud to move a manual_review attempt to completed on CUPS evidence.
        Sent directly (not via the outbox): the periodic re-check is the retry mechanism,
        and a refusal must stop, not loop. eventId is deterministic per attempt.
        """
        path = f"/api/device/jobs/{order_id}?action=reconcile"
        url = f"{CLOUD_API_URL}{path}"
        payload = {
            "eventId": f"rec_{attempt_id}",
            "orderId": order_id,
            "kioskId": DEVICE_ID,
            "attemptId": attempt_id,
            "cupsJobId": cups_job_id,
            "printer": self._canonical_printer(printer),
            "pagesPrinted": pages_printed,
            "evidence": evidence,
        }
        body = json.dumps(payload).encode("utf-8")
        headers = get_auth_headers(body, method="POST", path=url)  # full URL: the query (?action=) is signed (v3)
        try:
            res = cloud_http.post(url, data=body, headers=headers, timeout=10)
        except Exception as exc:
            logger.warning("Reconcile request for %s failed: %s", attempt_id, exc)
            return None, {}, str(exc)
        try:
            data = res.json() if res.content else {}
        except Exception:
            data = {}
        return res.status_code, data if isinstance(data, dict) else {}, res.text[:500]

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
                busy = self._fan_job_active()
                if any([f.observe(data[f.printer_id], busy) for f in self.finders]):   # list: ask every finder
                    continue   # moved to its new address: look again at once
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

    def _liveness_order(self) -> Optional[str]:
        if self._active_order:
            return self._active_order
        try:
            return get_oldest_unsynced_outbox_order()
        except Exception:
            return None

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
            # Liveness: the order being printed, else the order whose events still wait in the outbox
            # (backoff can be 30 min), so the cloud sees the kiosk is alive and still holds this order.
            "activeJob": self._liveness_order(),
            "outbox": outbox_stats,
            "thermal": thermal,
        }
        try:
            body = json.dumps(device_payload).encode("utf-8")
            headers = get_auth_headers(body, method="POST", path="/api/device/heartbeat")
            res = cloud_http.post(device_url, data=body, headers=headers, timeout=8)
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
            cloud_http.post(admin_url, data=body2, headers=headers2, timeout=8)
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
                # Progress is droppable: a newer progress or a terminal event (complete/fail) supersedes
                # older unsent progress of the order, so a progress stuck in backoff can never delay it.
                is_progress = method == "PATCH" and "?action=" not in url
                supersedes = any(a in url for a in ("?action=bind", "?action=complete", "?action=fail"))
                if is_progress or supersedes:
                    dropped = supersede_older_progress(req_payload.get("orderId"), row_id)
                    if dropped:
                        logger.info("Outbox: %d older progress event(s) of order %s superseded by #%s.",
                                    dropped, req_payload.get("orderId"), event_id)
            except Exception as exc:
                logger.warning("Outbox progress coalescing failed (%s); continuing.", exc)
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
                headers = get_auth_headers(body, method=method, path=url)  # full URL: the query is signed (v3)
                try:
                    if method == "PATCH":
                        r = cloud_http.patch(url, data=body, headers=headers, timeout=8)
                    else:
                        r = cloud_http.post(url, data=body, headers=headers, timeout=8)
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
                        "ALERT: outbox event %s (%s) PARKED (HTTP %s; 400/409 park at once, others after %d tries): %s. "
                        "It is kept in SQLite; inspect with `printbar status` / requeue with `printbar repair --requeue-parked`.",
                        event_id, norm_path, r.status_code, OUTBOX_PARK_AFTER, err,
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
            headers = get_auth_headers(b"", method="GET", path=f"{path}?kioskId={DEVICE_ID}")  # query is signed (v3)
            res = cloud_http.get(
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
                self.board.begin(printer_role_of_queue(target_queue) or "kyocera", for_s=60)
                self.board.wait_ready()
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
            res = cloud_http.post(f"{CLOUD_API_URL}{path}", data=body, headers=headers, timeout=8)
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

    def _can_take_job(self) -> bool:
        if self.degraded or self._stop_event.is_set() or self.draining:
            return False
        if self.job_active() or self.maintenance_mode:
            return False
        return self.kyocera_paper > 0 or self.canon_paper > 0

    def _job_wait_loop(self) -> None:
        """
        Keeps one request open that the cloud answers the moment a PIN is accepted, and hands the order to the main
        loop, which claims it. This thread never claims, so claiming stays on one thread. With a server that does not
        support waiting, the main loop polls every POLL_INTERVAL_SECONDS as before.
        """
        last: Optional[str] = None
        while not self._stop_event.is_set():
            if self._announced_order is not None or not self._can_take_job():
                self._stop_event.wait(0.5)
                continue
            order_id: Optional[str] = None
            pause: float = POLL_INTERVAL_SECONDS
            try:
                path = f"/api/device/jobs?wait={JOB_WAIT_SECONDS}"
                headers = get_auth_headers(b"", method="GET", path=path)
                res = cloud_http.get(f"{CLOUD_API_URL}{path}", headers=headers, timeout=(8, JOB_WAIT_SECONDS + 10))
                if res.status_code == 200:
                    data = res.json()
                    if data.get("longPoll") is True:
                        self._long_poll_ok_until = time.time() + JOB_WAIT_SECONDS + 10
                        pause = 0
                    else:
                        pause = 60  # older server
                    if data.get("jobs"):
                        order_id = data["jobs"][0]["orderId"]
            except Exception as exc:
                logger.warning("Waiting for jobs failed: %s", exc)
            if order_id:
                self._announced_order = order_id
                self._wake.set()
                # Offered again right after the main loop had it: the claim did not work, so do not spin on it.
                pause = POLL_INTERVAL_SECONDS if order_id == last else 0
            last = order_id
            if pause:
                self._stop_event.wait(pause)

    def poll_and_process_jobs(self) -> None:
        """Claim the announced job, or poll the cloud for one. Returns immediately while a job is printing."""
        announced, self._announced_order = self._announced_order, None
        if not self._can_take_job():
            return
        if announced:
            self._claim_and_execute_job(announced)
            return
        if time.time() < self._long_poll_ok_until:
            return

        try:
            path = "/api/device/jobs"
            headers = get_auth_headers(b"", method="GET", path=path)
            res = cloud_http.get(f"{CLOUD_API_URL}{path}", headers=headers, timeout=8)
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
            res = cloud_http.post(f"{CLOUD_API_URL}{path}", data=body, headers=headers, timeout=10)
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

            may_print = record_job_claimed(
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

            if may_print is False:
                # This kiosk already printed, is printing, or flagged this order. Printing it again
                # could duplicate physical output, so hand it to a person instead.
                local = get_job(order_id) or {}
                logger.critical(
                    "Cloud offered order %s again but local status is '%s'. NOT printing; flagging for manual review.",
                    order_id,
                    local.get("status"),
                )
                self._report_failure(
                    order_id,
                    0,
                    f"MANUAL_REVIEW: duplicate claim refused; kiosk already has local status '{local.get('status')}' for this order. Not reprinted.",
                    manual_review=True,
                )
                return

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
                self._sync_board()

        t = threading.Thread(target=_target, name=f"print-{order_id}", daemon=True)
        self._job_thread = t
        t.start()

    # ------------------------------------------------------------------
    # Print Pipeline Execution (runs on the print thread)
    # ------------------------------------------------------------------

    def _sync_board(self) -> None:
        """No print thread is busy: the flap may close, unless the printer still holds an unfinished job."""
        try:
            waiting = get_deferred_attempts()
        except Exception as exc:
            logger.warning("Could not check for unfinished prints: %s", exc)
            waiting = []
        if waiting:
            self.board.begin(printer_role_of_queue(waiting[0].get("printer_queue")) or "kyocera")
        else:
            self.board.end()

    def _recently_down(self, printer_id: str) -> bool:
        """The background status check (every 10-15 s) last saw this printer unable to print."""
        with self._status_lock:
            state = (self._status_snapshot or {}).get(printer_id, {}).get("state")
        return state is not None and state not in PRINTABLE_STATES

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
            if can_fallback:
                # Ask both at once: an unreachable Kyocera takes seconds to time out.
                pool = ThreadPoolExecutor(max_workers=1)
                canon = pool.submit(self.monitor.is_printer_ready, "canon")
                pool.shutdown(wait=False)  # a ready Kyocera must not wait for the Canon's answer
                known_down = attempt == 0 and self._recently_down("kyocera")
                if known_down:
                    ready, reason = False, "not ready at the last status check"
                else:
                    ready, reason = self.monitor.is_printer_ready(target)
                if ready:
                    return primary_queue, False
                fb_ready, fb_reason = canon.result()
                if fb_ready:
                    logger.warning(
                        "Kyocera not ready before job start (%s) — safely routing B&W job to Canon.", reason,
                    )
                    return CANON_QUEUE, True
                if known_down:
                    # Neither: look at the Kyocera itself before making the customer wait.
                    ready, reason = self.monitor.is_printer_ready(target)
                    if ready:
                        return primary_queue, False
            else:
                ready, reason = self.monitor.is_printer_ready(target)
                if ready:
                    return primary_queue, False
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

    def _download_document(self, order_id: str, doc: Dict[str, Any], job_dir: Path) -> Tuple[str, str, int, bool]:
        """Returns (doc_id, file path, pages, whether the backend already applied the sheet layout)."""
        doc_id = doc["id"]
        # Match the backend: pagesAttempted = (selected ?? pages) * copies
        doc_pages = int(doc.get("selected") or doc.get("pages") or 1)
        dl_path = f"/api/device/jobs/{order_id}/files/{doc_id}"
        headers = get_auth_headers(b"", method="GET", path=dl_path)

        logger.info("Downloading document %s for order %s...", doc_id, order_id)
        try:
            dl_res = cloud_http.get(f"{CLOUD_API_URL}{dl_path}", headers=headers, timeout=60, stream=True)
            if dl_res.status_code != 200:
                dl_res.close()
                raise PrePrintError("download_failed", f"Failed to download document {doc_id}: HTTP {dl_res.status_code}")

            imposed = str(dl_res.headers.get("X-PrintBar-Imposed", "1")).strip() != "0"
            ext = "pdf" if "pdf" in dl_res.headers.get("Content-Type", "") else doc.get("kind", "pdf")
            file_path = str(job_dir / f"{doc_id}.{ext}")

            with open(file_path, "wb") as fh:
                for chunk in dl_res.iter_content(chunk_size=65536):
                    fh.write(chunk)
            os.chmod(file_path, 0o600)
        except PrePrintError:
            raise
        except Exception as dl_exc:
            raise PrePrintError("download_failed", f"Failed to download document {doc_id}: {dl_exc}")
        return doc_id, file_path, doc_pages, imposed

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
        t_start = time.monotonic()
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
        printer_job: Optional[PrinterJob] = None
        deferred_attempt_pks: List[int] = []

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

            # 2. Printer check, download and the "processing" report side by side: none needs the others.
            # Leaving the block waits for all three, so `processing` always reaches the cloud before the bind below.
            with ThreadPoolExecutor(max_workers=2 + min(3, max(1, len(docs))), thread_name_prefix="prepare") as pool:
                pool.submit(self._report_processing, order_id)
                downloads = [pool.submit(self._download_document, order_id, doc, job_dir) for doc in docs]
                primary_queue, preflight_rerouted = self._route_printer(color_mode, primary_queue)
                t_printer = time.monotonic()
                # The flap opens while the files are still arriving.
                self.board.begin(printer_role_of_queue(primary_queue) or "kyocera")
            # Every download has ended here, so a failure below never races a file still being written.
            for done in downloads:
                doc_id, file_path, doc_pages, imposed = done.result()
                agent_applies_nup = agent_applies_nup or not imposed
                downloaded_files.append((doc_id, file_path, doc_pages))
            logger.info(
                "Timing %s: printer checked after %.1fs, %d file(s) here after %.1fs (from claim).",
                order_id, t_printer - t_start, len(downloaded_files), time.monotonic() - t_start,
            )

            self.board.wait_ready()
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
                    pages_expected=expected_doc_pages,
                )

                job_title = f"printbar-{uuid.uuid4().hex[:12]}"
                success, cups_job_id, err = self.cups.print_file(
                    file_path=file_path,
                    printer_queue=primary_queue,
                    copies=copies,
                    color_mode=color_mode,
                    paper_size=paper_size,
                    sides=sides,
                    orientation=orientation,
                    number_up=effective_nup,
                    title=job_title,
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
                logger.info("Timing %s: %s handed to the printer queue after %.1fs (from claim).",
                            order_id, cups_job_id, time.monotonic() - t_start)
                if attempt_id:
                    update_print_attempt(attempt_id, cups_job_id=cups_job_id, cups_state="pending")

                # The printer is asked from here on: it knows the last page is out up to 8 s before CUPS does,
                # and a one-page job can finish while the binding below is still on its way to the cloud.
                t_print = time.monotonic()
                printer_job = PrinterJob(self.cups.resolve_queue(primary_queue), job_title, expected_impressions).follow()

                update_job_progress(order_id, total_pages_printed, cups_job_id=cups_job_id, status="printing")

                # Persist (attemptId, cupsJobId) binding on backend BEFORE progress or completion.
                # It also moves the order to "printing", so no separate progress report is needed.
                bound = self._bind_attempt(order_id, attempt_uid, canonical_printer, cups_job_id)
                bind_retries = 0 if bound else self.BIND_RETRIES

                # 5. Monitor CUPS with strict timeout. Progress is only what CUPS/the printer REPORT.
                doc_impr_completed = 0
                poll_start = time.time()
                timeout_secs = max(120, expected_doc_pages * 25)
                terminal_completed = False
                state = "unknown"
                phys = None

                # CUPS history is consulted on every poll (see CupsManager.get_job_progress), so a job
                # that finishes between polls is still seen as completed.
                while time.time() - poll_start < timeout_secs:
                    self._pet_watchdog()
                    prog = self.cups.get_job_progress(cups_job_id)
                    state = prog.get("state", "processing")
                    impr = prog.get("impressions_completed")
                    phys = prog.get("sheets_completed")

                    if state not in CUPS_FAULT_STATES and state != "completed":
                        on_printer = printer_job.latest()
                        if on_printer:
                            if on_printer["impressions"] is not None:
                                impr = on_printer["impressions"]  # printed, where CUPS counts pages sent
                                phys = None
                            if on_printer["done"]:
                                state = "completed"
                                prog = {**prog, "source": "printer"}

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
                        # Not for the last page: the completion follows at once, and this report would hold it up.
                        if state != "completed" and impr < expected_impressions:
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

                    # The screens stay at 0 % until the cloud has the bind: do not leave it to the outbox's slow retries.
                    if bind_retries > 0 and state != "completed":
                        bind_retries -= 1
                        bound = self._bind_attempt(order_id, attempt_uid, canonical_printer, cups_job_id)
                        bind_retries = 0 if bound else bind_retries

                    if state == "completed":
                        terminal_completed = True
                        if isinstance(impr, int) and impr < expected_impressions:
                            logger.warning(
                                "CUPS job %s completed but reported %d/%d impressions. The CUPS impression counter "
                                "counts pages sent to the printer; completion is accepted on job-completed-successfully.",
                                cups_job_id, impr, expected_impressions,
                            )
                        break

                    if state in CUPS_FAULT_STATES:
                        if attempt_id:
                            update_print_attempt(
                                attempt_id,
                                cups_state=state,
                                result="failed",
                                error_msg=f"CUPS state: {state} ({prog.get('reason') or 'no reason'})",
                                pages_printed=min(expected_doc_pages, doc_impr_completed * number_up),
                                ended=True,
                            )
                        raise RuntimeError(
                            f"Printer hardware fault: CUPS job {cups_job_id} halted in state '{state}' "
                            f"at impression {doc_impr_completed}/{expected_impressions}. Output unclear — requires manual review."
                        )

                    self._sleep(1.0)

                printer_job.stop()
                if not terminal_completed:
                    # Window over. One last look (active list + completed history) before deciding.
                    final = self.cups.get_job_progress(cups_job_id)
                    state = final.get("state", "unknown")
                    if final.get("sheets_completed") is not None:
                        phys = final.get("sheets_completed")
                    if state == "completed":
                        terminal_completed = True
                    elif state in CUPS_FAULT_STATES:
                        if attempt_id:
                            update_print_attempt(
                                attempt_id,
                                cups_state=state,
                                result="failed",
                                error_msg=f"CUPS state: {state} ({final.get('reason') or 'no reason'})",
                                pages_printed=min(expected_doc_pages, doc_impr_completed * number_up),
                                ended=True,
                            )
                        raise RuntimeError(
                            f"Printer hardware fault: CUPS job {cups_job_id} ended in state '{state}' "
                            f"at impression {doc_impr_completed}/{expected_impressions}. Output unclear — requires manual review."
                        )
                    else:
                        # Completion not confirmed yet. This is NOT a failure: the job may still be printing
                        # or may have finished without us seeing it. The background reconciler keeps
                        # checking CUPS and reports the real outcome (or flags manual review after
                        # DEFERRED_MONITOR_DEADLINE_SECONDS). The CUPS job is left alone.
                        logger.warning(
                            "CUPS job %s not confirmed within %ds (state '%s'). Deferring to reconciler; not reporting failure.",
                            cups_job_id, timeout_secs, state,
                        )
                        if attempt_id:
                            update_print_attempt(
                                attempt_id,
                                cups_state=str(state or "unknown"),
                                error_msg=f"MONITOR_TIMEOUT: completion not confirmed within {timeout_secs}s; deferred to reconciler",
                            )
                            deferred_attempt_pks.append(attempt_id)
                        leftover_cups_job = None   # owned by the reconciler now
                        self._active_cups_job = None
                        continue

                logger.info("CUPS job %s confirmed completed (attempt %s).", cups_job_id, attempt_uid)
                logger.info("Timing %s: %d side(s) out after %.1fs in the printer queue (told by %s).",
                            order_id, expected_impressions, time.monotonic() - t_print,
                            "the printer" if prog.get("source") == "printer" else "CUPS")
                t_out = time.monotonic()
                if idx == len(downloaded_files) - 1 and not deferred_attempt_pks:
                    self.board.end()    # all paper is out: the flap does not wait for the reports below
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
                if not bound:
                    # The cloud refuses a completion before its bind.
                    self._bind_attempt(order_id, attempt_uid, canonical_printer, cups_job_id)
                ack = self._report_complete(
                    order_id,
                    expected_doc_pages,
                    cups_job_id,
                    attempt_id=attempt_uid,
                    printer=canonical_printer,
                )
                logger.info("Timing %s: finish %s by the cloud after %.1fs.",
                            order_id, "accepted" if ack else "NOT accepted", time.monotonic() - t_out)
                if not ack:
                    all_acked = False
                leftover_cups_job = None
                self._active_cups_job = None

            if deferred_attempt_pks:
                update_job_progress(order_id, total_pages_printed, status="awaiting_cups")
                logger.warning(
                    "Job %s: %d attempt(s) awaiting CUPS confirmation; the reconciler will finish the order.",
                    order_id, len(deferred_attempt_pks),
                )
                return

            # 6. Every document printed and confirmed by CUPS. The completion events are durable in the
            #    outbox (deterministic eventIds), so the job is complete locally even if the cloud has not
            #    acknowledged yet; restart recovery re-sends instead of failing it.
            mark_job_completed(order_id)
            if all_acked:
                logger.info("Job %s fully completed and acknowledged by cloud.", order_id)
            else:
                logger.warning("Job %s finished printing but cloud acknowledgement pending. Outbox will retry.", order_id)

        except Exception as exc:
            logger.error("Job %s execution failed: %s", order_id, exc)
            if attempt_id and attempt_id not in deferred_attempt_pks:
                update_print_attempt(attempt_id, result="failed", error_msg=str(exc), ended=True)
            for pk in deferred_attempt_pks:
                # Their completion is still unknown; keep them eligible for a CUPS-history re-check.
                update_print_attempt(pk, result="manual_review", ended=True)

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
            if printer_job:
                printer_job.stop()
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

        # (a deterministic eventId re-uses its existing row)
        row_id = save_outbox_event("cloud_request", payload.get("orderId"), payload, DEVICE_ID, event_id=event_id)
        existing = get_outbox_event(row_id) if row_id else None
        if existing and existing.get("synced"):
            return True
        if existing and existing.get("backlog_status") == "parked":
            logger.warning("Event %s is parked after cloud rejections (%s); not resending.", event_id, existing.get("last_error"))
            return False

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
        headers = get_auth_headers(body, method="POST", path=url)  # full URL: the query (?action=) is signed (v3)
        try:
            res = cloud_http.post(url, data=body, headers=headers, timeout=8)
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
            # One bind per attempt: calling this again re-sends the same event.
            "eventId": f"bind_{attempt_id}",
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
            # One completion per attempt: a deterministic eventId lets the cloud deduplicate
            # re-sends from the outbox, restart recovery and the reconciler.
            payload["eventId"] = f"cmp_{attempt_id}"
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
                "flap": self.board.status() if isinstance(self.board, PiFlap) else None,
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
            self.reconcile_deferred_attempts()
            if not self.job_active():
                self._sync_board()
            self._pet_watchdog()
            self.recheck_manual_review_attempts()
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
            self._wake.set()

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
        self.board.stop()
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

        if not self.degraded:
            threading.Thread(target=self._job_wait_loop, name="job-wait", daemon=True).start()

        while not self._stop_event.is_set():
            self._wake.clear()
            try:
                if self._announced_order is not None:
                    self.poll_and_process_jobs()  # a customer is waiting: before the routine duties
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

            if not self._stop_event.is_set():
                self._wake.wait(POLL_INTERVAL_SECONDS)

        self.graceful_shutdown()


if __name__ == "__main__":
    PrintBarAgent().run()
