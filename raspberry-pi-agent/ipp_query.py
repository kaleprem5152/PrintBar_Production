"""
IPP query helpers (ipptool + pycups) for printer and job attributes.

Everything here is best-effort and returns None / empty results when a method is
unavailable. NOTHING in this module invents values: callers must treat a missing
attribute as "unknown", never as zero.

UNVERIFIED on real hardware: whether the Kyocera PA3500x / Canon GX6170 report
job-impressions-completed or printer-input-tray. `printbar diagnose` and
`printbar printers --raw` print the raw attribute dump so this can be checked
against a real job.
"""
import os
import re
import shutil
import subprocess
import tempfile
import logging
import importlib
from typing import Any, Dict, List, Optional

logger = logging.getLogger("printbar.ipp")

JOB_STATE_NAMES = {
    3: "pending", 4: "held", 5: "processing", 6: "stopped",
    7: "canceled", 8: "aborted", 9: "completed",
}
_JOB_STATE_BY_NAME = {v: k for k, v in JOB_STATE_NAMES.items()}
_PRINTER_STATE_BY_NAME = {"idle": 3, "processing": 4, "stopped": 5}

_ATTR_LINE = re.compile(r"^\s+([A-Za-z0-9._-]+)\s+\(([^)]*)\)\s*=\s*(.*)$")

_JOB_TEST = """{
  NAME "printbar get-job-attributes"
  OPERATION Get-Job-Attributes
  GROUP operation-attributes-tag
  ATTR charset attributes-charset utf-8
  ATTR language attributes-natural-language en
  ATTR uri job-uri $uri
  ATTR name requesting-user-name printbar
  ATTR keyword requested-attributes job-state,job-state-reasons,job-impressions-completed,job-media-sheets-completed,job-impressions,job-media-sheets
}
"""

_PRINTER_TEST = """{
  NAME "printbar get-printer-attributes"
  OPERATION Get-Printer-Attributes
  GROUP operation-attributes-tag
  ATTR charset attributes-charset utf-8
  ATTR language attributes-natural-language en
  ATTR uri printer-uri $uri
  ATTR name requesting-user-name printbar
  ATTR keyword requested-attributes printer-state,printer-state-reasons,printer-state-message,printer-is-accepting-jobs,printer-input-tray,marker-levels,marker-names,marker-types,printer-make-and-model
}
"""


def ipptool_path() -> Optional[str]:
    return shutil.which("ipptool")


def parse_ipptool_output(text: str) -> Dict[str, Dict[str, Any]]:
    """Parse `ipptool -v` output into {attr: {"type": str, "values": [str, ...], "raw": str}}."""
    attrs: Dict[str, Dict[str, Any]] = {}
    for line in (text or "").splitlines():
        m = _ATTR_LINE.match(line)
        if not m:
            continue
        name, typ, raw = m.group(1), m.group(2), m.group(3).strip()
        values = [v.strip() for v in raw.split(",")] if typ != "octetString" else [raw]
        attrs[name] = {"type": typ, "values": values, "raw": raw}
    return attrs


def run_ipptool_text(uri: str, test_body: str, timeout: float) -> Optional[str]:
    """Raw `ipptool -tv` output, or None when ipptool is missing, times out or prints nothing."""
    tool = ipptool_path()
    if not tool:
        return None
    path = None
    try:
        fd, path = tempfile.mkstemp(prefix="printbar-ipp-", suffix=".test")
        with os.fdopen(fd, "w") as fh:
            fh.write(test_body)
        res = subprocess.run(
            [tool, "-tv", uri, path], capture_output=True, text=True, timeout=timeout
        )
        if res.returncode != 0:
            logger.debug("ipptool %s rc=%s: %s", uri, res.returncode, (res.stderr or res.stdout)[:200])
        return res.stdout or None
    except (subprocess.TimeoutExpired, OSError) as exc:
        logger.debug("ipptool error for %s: %s", uri, exc)
        return None
    finally:
        if path:
            try:
                os.unlink(path)
            except OSError:
                pass


def _run_ipptool(uri: str, test_body: str, timeout: float) -> Optional[Dict[str, Dict[str, Any]]]:
    text = run_ipptool_text(uri, test_body, timeout)
    return (parse_ipptool_output(text) or None) if text else None


# ---------------------------------------------------------------------------
# Printer attributes
# ---------------------------------------------------------------------------

def parse_input_trays(values: List[str]) -> List[Dict[str, Any]]:
    """
    Parse printer-input-tray octetString values (PWG 5100.13), e.g.
    'type=sheetFeedAuto;maxcapacity=250;level=120;status=0;name=tray-1;'.
    level -1/-2 => unknown, -3 => "some remaining". Unknown stays None.
    """
    trays: List[Dict[str, Any]] = []
    for v in values:
        for chunk in re.split(r",(?=\s*type=)", v):
            kv = dict(
                part.split("=", 1) for part in chunk.strip().split(";") if "=" in part
            )
            if "level" not in kv and "maxcapacity" not in kv:
                continue

            def _int(key: str) -> Optional[int]:
                try:
                    return int(kv[key])
                except (KeyError, ValueError):
                    return None

            level, cap = _int("level"), _int("maxcapacity")
            trays.append({
                "name": kv.get("name"),
                "sheets": level if (level is not None and level >= 0) else None,
                "some_remaining": level == -3,
                "capacity": cap if (cap is not None and cap > 0) else None,
                "empty": level == 0,
            })
    return trays


def printer_attributes_ipptool(uri: str, timeout: float = 6.0) -> Optional[Dict[str, Any]]:
    """Query the printer itself with ipptool. Returns a normalised dict or None."""
    attrs = _run_ipptool(uri, _PRINTER_TEST, timeout)
    if not attrs or "printer-state" not in attrs:
        return None
    raw_state = attrs["printer-state"]["values"][0].lower()
    state = _PRINTER_STATE_BY_NAME.get(raw_state)
    if state is None and raw_state.isdigit():
        state = int(raw_state)
    reasons = ", ".join(attrs.get("printer-state-reasons", {}).get("values", []))

    markers: Dict[str, int] = {}
    lv = attrs.get("marker-levels", {}).get("values", [])
    nm = attrs.get("marker-names", {}).get("values", [])
    for i, level in enumerate(lv):
        try:
            n = int(level)
        except ValueError:
            continue
        if 0 <= n <= 100:
            markers[nm[i] if i < len(nm) else f"marker{i}"] = n
    out: Dict[str, Any] = {
        "success": True,
        "printer_state": state,
        "printer_state_reasons": reasons,
        "printer_state_message": attrs.get("printer-state-message", {}).get("raw", ""),
        "accepting_jobs": attrs.get("printer-is-accepting-jobs", {}).get("raw", "").lower() in ("true", "1"),
        "markers": markers,
        "input_trays": parse_input_trays(attrs.get("printer-input-tray", {}).get("values", [])),
        "model": attrs.get("printer-make-and-model", {}).get("raw"),
        "method": "ipptool",
    }
    if markers:
        out["markers"] = dict(markers)
        out["toner"] = min(markers.values())
    return out


# ---------------------------------------------------------------------------
# Job attributes
# ---------------------------------------------------------------------------

def _job_number(cups_job_id: str) -> Optional[int]:
    """'PRINTBAR_KYOCERA-42' -> 42 ; '42' -> 42."""
    if not cups_job_id:
        return None
    m = re.search(r"(\d+)$", cups_job_id.strip())
    return int(m.group(1)) if m else None


def job_attributes_pycups(cups_job_id: str) -> Optional[Dict[str, Any]]:
    """
    Job attributes via pycups. Returns None if pycups is not importable or the
    job is unknown to CUPS. Absent impression/sheet counters stay None.
    """
    job_num = _job_number(cups_job_id)
    if job_num is None:
        return None
    try:
        cups = importlib.import_module("cups")
        conn = cups.Connection()
        attrs = conn.getJobAttributes(
            job_num,
            requested_attributes=[
                "job-state", "job-state-reasons", "job-impressions-completed",
                "job-media-sheets-completed",
            ],
        )
    except ImportError:
        return None
    except Exception as exc:  # cups.IPPError for unknown/finished job, no daemon, ...
        logger.debug("pycups getJobAttributes(%s) failed: %s", job_num, exc)
        return None
    if not attrs:
        return None
    reasons = attrs.get("job-state-reasons", "")
    if isinstance(reasons, (list, tuple)):
        reasons = ", ".join(str(r) for r in reasons)
    return {
        "state_code": attrs.get("job-state"),
        "state": JOB_STATE_NAMES.get(attrs.get("job-state"), "processing"),
        "reasons": str(reasons),
        "impressions_completed": _opt_int(attrs.get("job-impressions-completed")),
        "sheets_completed": _opt_int(attrs.get("job-media-sheets-completed")),
        "method": "pycups",
    }


def job_attributes_ipptool(cups_job_id: str, host: str = "localhost", timeout: float = 6.0) -> Optional[Dict[str, Any]]:
    """Job attributes via ipptool against the local CUPS scheduler (ipp://localhost/jobs/N)."""
    job_num = _job_number(cups_job_id)
    if job_num is None:
        return None
    attrs = _run_ipptool(f"ipp://{host}:631/jobs/{job_num}", _JOB_TEST, timeout)
    if not attrs or "job-state" not in attrs:
        return None
    name = attrs["job-state"]["values"][0].lower()
    code = _JOB_STATE_BY_NAME.get(name)
    if code is None and name.isdigit():
        code = int(name)
        name = JOB_STATE_NAMES.get(code, "processing")
    return {
        "state_code": code,
        "state": name if name in _JOB_STATE_BY_NAME else "processing",
        "reasons": ", ".join(attrs.get("job-state-reasons", {}).get("values", [])),
        "impressions_completed": _opt_int(_first(attrs, "job-impressions-completed")),
        "sheets_completed": _opt_int(_first(attrs, "job-media-sheets-completed")),
        "method": "ipptool",
    }


def _first(attrs: Dict[str, Dict[str, Any]], key: str) -> Optional[str]:
    vals = attrs.get(key, {}).get("values")
    return vals[0] if vals else None


def _opt_int(value: Any) -> Optional[int]:
    try:
        if value is None or value == "":
            return None
        return int(value)
    except (TypeError, ValueError):
        return None
