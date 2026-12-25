"""
CUPS Printer Manager for PrintBar Raspberry Pi Agent.
Manages Kyocera ECOSYS PA3500x (Primary B&W) and Canon MAXIFY GX6170 (Color & B&W Fallback).
Supports authentic page-level progress monitoring, hardware status checks, queue flushing,
test page generation, and precise printer-option routing.

STRICT PRODUCTION RULES:
- Zero simulation or mock code.
- If CUPS executables (lp, lpstat, cancel) are missing, return explicit errors.
- Never invent 'sim-*' job IDs or fabricate readiness.
"""
import subprocess
import re
import os
import tempfile
import time
import logging
from typing import Dict, Any, Optional, Tuple, List
from config import KYOCERA_QUEUE, CANON_QUEUE, queue_aliases
import ipp_query

logger = logging.getLogger("printbar.cups")


class CupsManager:
    def __init__(self):
        self.kyocera_queue = KYOCERA_QUEUE
        self.canon_queue = CANON_QUEUE
        self._queue_cache: Dict[str, Tuple[float, str]] = {}

    def installed_queues(self) -> List[str]:
        """Names of all CUPS queues (from `lpstat -v`). Empty list if CUPS is unavailable."""
        try:
            res = subprocess.run(["lpstat", "-v"], capture_output=True, text=True, timeout=5)
            if res.returncode != 0:
                return []
            return re.findall(r"^device for ([^:\s]+):", res.stdout or "", re.MULTILINE)
        except Exception:
            return []

    def resolve_queue(self, queue: str) -> str:
        """
        Map a canonical queue name (PRINTBAR_KYOCERA / PRINTBAR_CANON) to the queue that
        actually exists on this Pi, accepting the legacy lowercase aliases
        (printbar-kyocera, ...). Falls back to the name given.
        """
        now = time.time()
        cached = self._queue_cache.get(queue)
        if cached and now - cached[0] < 60:
            return cached[1]
        installed = {q.lower(): q for q in self.installed_queues()}
        resolved = queue
        for cand in queue_aliases(queue):
            if cand.lower() in installed:
                resolved = installed[cand.lower()]
                break
        self._queue_cache[queue] = (now, resolved)
        return resolved

    def check_printer_status(self) -> Dict[str, Any]:
        """
        Delegates exclusively to the authoritative PrinterMonitor implementation.
        Eliminates duplicate status logic, hardcoded toner flags, and fabricated readings.
        """
        from printer_monitor import PrinterMonitor, STATE_READY
        monitor = PrinterMonitor(
            kyocera_queue=self.kyocera_queue,
            canon_queue=self.canon_queue,
        )
        all_status = monitor.get_all_printer_status()
        k_stat = all_status.get("kyocera", {})
        c_stat = all_status.get("canon", {})

        k_ready = k_stat.get("state") == STATE_READY
        c_ready = c_stat.get("state") == STATE_READY

        cups_ok = k_stat.get("cups_state") not in (None, "missing") and c_stat.get("cups_state") not in (None, "missing")
        err = k_stat.get("reason") or c_stat.get("reason") or None

        return {
            "cups_reachable": cups_ok,
            "kyocera_ready": k_ready,
            "canon_ready": c_ready,
            "kyocera_status": k_stat.get("state", "unknown"),
            "canon_status": c_stat.get("state", "unknown"),
            "paper_ready": k_ready or c_ready,
            "toner_ok": None,  # Honest: unsupported/not fabricated
            "error": err,
            "source": "printer_monitor",
            "details": all_status,
        }

    def print_file(
        self,
        file_path: str,
        printer_queue: str,
        copies: int = 1,
        color_mode: str = "bw",
        paper_size: str = "A4",
        sides: str = "single",
        orientation: str = "portrait",
        page_range: Optional[str] = None,
        number_up: int = 1,
        title: Optional[str] = None,
    ) -> Tuple[bool, Optional[str], Optional[str]]:
        """
        Submit a document to the specified CUPS printer queue.
        Validates capabilities before submission.
        Returns (success: bool, cups_job_id: Optional[str], error_message: Optional[str])
        """
        if not os.path.isfile(file_path):
            return False, None, f"File does not exist: {file_path}"

        # Capability validation: Kyocera PA3500x is strictly monochrome
        if color_mode == "color" and printer_queue == self.kyocera_queue:
            return (
                False,
                None,
                f"Queue '{printer_queue}' is monochrome only and does not support colour printing.",
            )

        printer_queue = self.resolve_queue(printer_queue)
        cmd = ["lp", "-d", printer_queue]

        # Job name: lets printer_job.py find this exact job on the printer
        if title:
            cmd.extend(["-t", title])

        # Copies
        cmd.extend(["-n", str(max(1, copies))])

        # Media size
        cmd.extend(["-o", f"media={paper_size}"])

        # Duplex / sides
        if sides == "double":
            cmd.extend(["-o", "sides=two-sided-long-edge"])
        else:
            cmd.extend(["-o", "sides=one-sided"])

        # Orientation
        if orientation == "landscape":
            cmd.extend(["-o", "orientation-requested=4"])
        else:
            cmd.extend(["-o", "orientation-requested=3"])

        # Color mode
        if color_mode == "color":
            cmd.extend(["-o", "print-color-mode=color"])
        else:
            cmd.extend(["-o", "print-color-mode=monochrome"])

        # N-up (pages per sheet). The PrintBar backend imposes N-up into the PDF it serves,
        # so the agent passes number_up=1. Passing it here as well would impose twice.
        if number_up and number_up > 1:
            if number_up in (2, 4, 6, 9, 16):
                cmd.extend(["-o", f"number-up={number_up}"])
            else:
                return (
                    False,
                    None,
                    f"Unsupported N-up value: {number_up}. Supported options: 1, 2, 4, 6, 9, 16.",
                )

        # Optional page range
        if page_range:
            cmd.extend(["-o", f"page-ranges={page_range}"])

        cmd.append(file_path)

        logger.info(f"Submitting authentic CUPS job: {' '.join(cmd)}")

        try:
            res = subprocess.run(cmd, capture_output=True, text=True, timeout=15)
            if res.returncode == 0:
                match = re.search(r"request id is ([^\s]+)", res.stdout)
                if match:
                    cups_job_id = match.group(1)
                    logger.info(f"CUPS accepted job: {cups_job_id}")
                    return True, cups_job_id, None
                logger.error("Uncertain CUPS submission: lp succeeded (code 0) but job ID could not be extracted: %s", res.stdout)
                return False, "UNKNOWN/RECONCILIATION_REQUIRED", "CUPS submission output unparseable. Output is uncertain; physical reconciliation required."
            else:
                error_msg = res.stderr.strip() or f"lp exited with code {res.returncode}"
                logger.error(f"CUPS print failure: {error_msg}")
                return False, None, error_msg

        except FileNotFoundError:
            err = "CUPS client binary (lp) not found. System printing packages not installed."
            logger.critical(err)
            return False, None, err
        except subprocess.TimeoutExpired:
            # lp may have created the job before timing out: the outcome is UNCERTAIN, never "nothing printed".
            err = "CUPS submission (lp) timed out after 15s; job may or may not exist"
            logger.error(err)
            return False, "UNKNOWN/RECONCILIATION_REQUIRED", err
        except Exception as e:
            logger.error(f"Exception during print submission: {e}")
            return False, None, str(e)

    def print_test_page(self, printer_queue: str) -> Tuple[bool, Optional[str], Optional[str]]:
        """
        Generates and submits a genuine test page to the requested printer queue.
        """
        temp_dir = tempfile.gettempdir()
        test_file = os.path.join(temp_dir, f"printbar_test_{printer_queue}_{int(time.time())}.txt")
        try:
            timestamp = time.strftime("%Y-%m-%d %H:%M:%S IST")
            with open(test_file, "w") as f:
                f.write("=========================================\n")
                f.write("       PRINTBAR KIOSK TEST PAGE          \n")
                f.write("  Location: SGU Food Court, Kolhapur     \n")
                f.write("=========================================\n\n")
                f.write(f"Target Queue: {printer_queue}\n")
                f.write(f"Timestamp:    {timestamp}\n")
                f.write("Status:       Hardware Diagnostics Verification\n")
                f.write("Status:       OK - CUPS Pipeline Functional\n\n")
                f.write("=========================================\n")

            return self.print_file(
                file_path=test_file,
                printer_queue=printer_queue,
                copies=1,
                color_mode="bw",
                paper_size="A4",
                sides="single",
                orientation="portrait",
            )
        finally:
            if os.path.exists(test_file):
                try:
                    os.remove(test_file)
                except Exception:
                    pass

    def get_cups_queue(self, printer_queue: Optional[str] = None) -> List[Dict[str, Any]]:
        """
        Query CUPS for pending jobs in the queue.
        """
        queue_jobs = []
        try:
            cmd = ["lpstat", "-o"]
            if printer_queue:
                cmd.append(printer_queue)
            res = subprocess.run(cmd, capture_output=True, text=True, timeout=5)
            if res.returncode == 0 and res.stdout:
                for line in res.stdout.strip().split("\n"):
                    if not line.strip():
                        continue
                    parts = line.split()
                    if parts:
                        queue_jobs.append(
                            {
                                "job_id": parts[0],
                                "user": parts[1] if len(parts) > 1 else "",
                                "size": parts[2] if len(parts) > 2 else "",
                                "raw": line,
                            }
                        )
        except Exception as e:
            logger.error(f"Error reading CUPS queue: {e}")
        return queue_jobs

    def clear_stuck_jobs(self, printer_queue: Optional[str] = None) -> bool:
        """
        Cancel stuck or pending jobs in the specified printer queue or all queues.
        """
        try:
            cmd = ["cancel", "-a"]
            if printer_queue:
                cmd.append(printer_queue)
            res = subprocess.run(cmd, capture_output=True, text=True, timeout=5)
            return res.returncode == 0
        except Exception as e:
            logger.error(f"Error clearing stuck jobs: {e}")
            return False

    def restart_cups(self) -> Tuple[bool, str]:
        """
        Restart CUPS. The agent unit sets NoNewPrivileges, so `sudo` cannot work; the installer
        ships a polkit rule that lets the printbar user manage cups.service via plain systemctl.
        `sudo -n` is kept only as a fallback for hand-installed setups. (UNVERIFIED on a real Pi.)
        """
        last_err = ""
        for cmd in (["systemctl", "restart", "cups"], ["sudo", "-n", "systemctl", "restart", "cups"]):
            try:
                res = subprocess.run(cmd, capture_output=True, text=True, timeout=20)
                if res.returncode == 0:
                    return True, "CUPS service restarted successfully."
                last_err = res.stderr.strip() or f"{cmd[0]} exited with {res.returncode}"
            except Exception as e:
                last_err = str(e)
        return False, last_err

    def cancel_job(self, cups_job_id: str) -> bool:
        """Cancel a CUPS job by ID"""
        try:
            res = subprocess.run(["cancel", cups_job_id], capture_output=True, text=True, timeout=5)
            return res.returncode == 0
        except Exception:
            return False

    def get_job_progress(self, cups_job_id: str) -> Dict[str, Any]:
        """
        Honest job progress. Query order: pycups -> ipptool (ipp://localhost/jobs/N) -> lpstat.

        Keys:
          state                  pending|held|processing|stopped|canceled|aborted|completed|unknown
                                 plus completed_with_errors|terminal_unknown (finished without
                                 job-completed-successfully). ONLY "completed" is a successful print;
                                 "unknown" = CUPS has no readable record (never read as processing)
          reason                 job-state-reasons / lpstat Alerts, comma separated
          raw                    lpstat block text (evidence), lpstat source only
          impressions_completed  int, or None when CUPS/the printer does not report it (NEVER 0 by default)
          sheets_completed       int, or None when not reported
          progress_available     True only if impressions_completed is a measured value
          is_active              job still in a non-terminal state
          verified               the state itself came from CUPS (not guessed)
          source                 pycups | ipptool | lpstat | none
        A caller must not turn progress_available=False into a percentage.
        """
        result: Dict[str, Any] = {
            "state": "unknown",
            "impressions_completed": None,
            "sheets_completed": None,
            "progress_available": False,
            "is_active": False,
            "verified": False,
            "source": "none",
            "reason": "",
            "raw": "",
        }

        if not cups_job_id or cups_job_id in ("unknown_job_id", "UNKNOWN/RECONCILIATION_REQUIRED"):
            return result

        # 1 + 2: structured IPP attributes (pycups first, then ipptool). CUPS keeps finished jobs in
        # its history, so a job that completed between polls is still answered here.
        for fetch in (ipp_query.job_attributes_pycups, ipp_query.job_attributes_ipptool):
            attrs = fetch(cups_job_id)
            if attrs:
                reasons = [r.strip().lower() for r in str(attrs.get("reasons") or "").split(",") if r.strip()]
                state = attrs["state"]
                if attrs.get("state_code") == 9:
                    # Finished: only job-completed-successfully counts as printed.
                    state = completed_state_from_reasons(reasons)
                result["state"] = state
                result["reason"] = ",".join(reasons)
                result["impressions_completed"] = attrs["impressions_completed"]
                result["sheets_completed"] = attrs["sheets_completed"]
                result["progress_available"] = attrs["impressions_completed"] is not None
                result["is_active"] = attrs["state_code"] in (3, 4, 5, 6)
                result["verified"] = state != "terminal_unknown"
                result["source"] = attrs["method"]
                return result

        # 3: lpstat text, scoped to the job's queue: the active list first, then completed history,
        # matching the EXACT job id. `lpstat -l <job>` lists unfinished jobs only and answers a
        # finished job with empty output and exit 0, so an empty reply is never read as "processing".
        queue = cups_job_id.rsplit("-", 1)[0] if "-" in cups_job_id else ""
        try:
            active_args = ["lpstat", "-W", "not-completed", "-l", "-o"] + ([queue] if queue else [])
            active = self._run_lpstat(active_args)
            if active is not None and active.returncode == 0:
                block = find_lpstat_job_block(active.stdout, cups_job_id)
                if block is not None:
                    return classify_active_block(block, result)

            done_args = ["lpstat", "-W", "completed", "-l", "-o"] + ([queue] if queue else [])
            done = self._run_lpstat(done_args)
            if done is not None and done.returncode == 0:
                block = find_lpstat_job_block(done.stdout, cups_job_id)
                if block is not None:
                    return classify_completed_block(block, result)
        except FileNotFoundError:
            result["is_active"] = False
            return result
        except Exception as e:
            logger.debug("Could not read lpstat progress for %s: %s", cups_job_id, e)

        # Found nowhere: unknown (never "processing"). Callers treat unknown as unconfirmed.
        result["is_active"] = False
        return result

    @staticmethod
    def _run_lpstat(args: List[str]):
        env = dict(os.environ)
        env["LC_ALL"] = "C"
        env["LANG"] = "C"
        return subprocess.run(args, capture_output=True, text=True, timeout=10, env=env)


# ---------------------------------------------------------------------------
# lpstat parsing helpers (pure; unit-tested with captured lpstat output)
# ---------------------------------------------------------------------------

_SUCCESS_REASON = "job-completed-successfully"


def find_lpstat_job_block(output: str, cups_job_id: str) -> Optional[List[str]]:
    """
    Return the lines of the `lpstat -l` block for exactly `cups_job_id`, or None.

    A block starts with an unindented header line whose first field is the job id
    (e.g. "PRINTBAR_KYOCERA-38  printbar  1024  Mon Dec  1 14:08:12 2026") and
    continues over the indented lines below it. Matching the whole first field means
    "PRINTBAR_KYOCERA-3" never matches "PRINTBAR_KYOCERA-38".
    """
    if not output or not cups_job_id:
        return None
    lines = output.splitlines()
    for i, line in enumerate(lines):
        if not line or line[0].isspace():
            continue
        fields = line.split()
        if not fields or fields[0] != cups_job_id:
            continue
        block = [line]
        for nxt in lines[i + 1:]:
            if nxt and not nxt[0].isspace():
                break
            block.append(nxt)
        return block
    return None


def _block_alerts(block: List[str]) -> List[str]:
    reasons: List[str] = []
    for line in block[1:]:
        stripped = line.strip()
        if stripped.lower().startswith("alerts:"):
            reasons.extend(r.strip().lower() for r in stripped.split(":", 1)[1].replace(",", " ").split() if r.strip())
    return reasons


def _block_counters(block: List[str], result: Dict[str, Any]) -> None:
    text = "\n".join(block).lower()
    impr = re.search(r"job-impressions-completed[:=]\s*(\d+)", text)
    if impr:
        result["impressions_completed"] = int(impr.group(1))
        result["progress_available"] = True
    sheets = re.search(r"job-media-sheets-completed[:=]\s*(\d+)", text)
    if sheets:
        result["sheets_completed"] = int(sheets.group(1))


def completed_state_from_reasons(reasons: List[str]) -> str:
    """Map the job-state-reasons of a finished job to an agent state."""
    rs = [r.lower() for r in reasons]
    if any("canceled" in r or "cancelled" in r for r in rs):
        return "canceled"
    if any("aborted" in r for r in rs):
        return "aborted"
    if any("with-errors" in r or "with-warnings" in r for r in rs):
        return "completed_with_errors"
    if _SUCCESS_REASON in rs:
        return "completed"
    return "terminal_unknown"


def classify_active_block(block: List[str], base: Dict[str, Any]) -> Dict[str, Any]:
    """Classify a job found in `lpstat -W not-completed -l` output."""
    result = dict(base)
    reasons = _block_alerts(block)
    _block_counters(block, result)
    if any(r in ("job-stopped", "printer-stopped") for r in reasons):
        state = "stopped"
    elif any(r.startswith("job-hold") or r == "job-held" for r in reasons):
        state = "held"
    elif reasons == ["none"] or "job-incoming" in reasons or "job-queued" in reasons:
        state = "pending"
    else:
        state = "processing"
    result.update({
        "state": state,
        "reason": ",".join(reasons),
        "is_active": True,
        "verified": True,
        "source": "lpstat",
        "raw": "\n".join(block)[:500],
    })
    return result


def classify_completed_block(block: List[str], base: Dict[str, Any]) -> Dict[str, Any]:
    """Classify a job found in `lpstat -W completed -l` (which also lists canceled/aborted jobs)."""
    result = dict(base)
    reasons = _block_alerts(block)
    _block_counters(block, result)
    state = completed_state_from_reasons(reasons)
    result.update({
        "state": state,
        "reason": ",".join(reasons),
        "is_active": False,
        "verified": state != "terminal_unknown",
        "source": "lpstat",
        "raw": "\n".join(block)[:500],
    })
    return result
