"""
The printer's own record of the job being printed.

Why: CUPS notices the end of a job late. While waiting, its IPP backend sleeps 1, 1, 2, 3, 5, 8 s
between looks (repeating), so an order could stay "printing" for up to 8 s after the last page
was out. CUPS also counts pages when they are SENT, not when they are printed. This module asks
the printer itself, with the same Get-Job-Attributes request CUPS uses.

It only ever ADDS certainty: when the printer cannot be asked, does not know the job, or its answer
is not a clean finish of every page, poll() says so and the caller keeps waiting for CUPS.
"""
import logging
import re
import subprocess
from typing import Any, Dict, List, Optional

import ipp_query

logger = logging.getLogger("printbar.printer_job")

MAX_FAILURES = 4          # give up on this job after this many unanswered requests in a row
MAX_NOT_LISTED = 40       # ... or when the printer never lists the job
QUERY_TIMEOUT = 4.0

_HEAD = """  GROUP operation-attributes-tag
  ATTR charset attributes-charset utf-8
  ATTR language attributes-natural-language en
  ATTR uri printer-uri $uri
"""
_TAIL = """  ATTR name requesting-user-name printbar
  ATTR keyword requested-attributes job-id,job-name,job-state,job-state-reasons,job-impressions-completed
}
"""
_LIST_TEST = '{\n  NAME "printbar get-jobs"\n  OPERATION Get-Jobs\n' + _HEAD + _TAIL
_JOB_TEST = '{\n  NAME "printbar get-job"\n  OPERATION Get-Job-Attributes\n' + _HEAD + "  ATTR integer job-id %d\n" + _TAIL

_ATTR = re.compile(r"^\s+(job-[a-z-]+)\s+\([^)]*\)\s*=\s*(.*)$")


def device_uri(queue: str) -> Optional[str]:
    """ipp(s):// address of the printer behind a CUPS queue; None for USB, raw socket and the like."""
    try:
        res = subprocess.run(["lpstat", "-v", queue], capture_output=True, text=True, timeout=5)
    except (OSError, subprocess.SubprocessError):
        return None
    m = re.search(r"device for [^:]+:\s*(ipps?://\S+)", str(res.stdout or ""))
    return m.group(1) if m else None


def parse_jobs(text: str) -> List[Dict[str, str]]:
    """Jobs in `ipptool -tv` output. A repeated attribute name starts the next job."""
    jobs: List[Dict[str, str]] = []
    cur: Dict[str, str] = {}
    for line in (text or "").split("status-code = ", 1)[-1].splitlines():
        m = _ATTR.match(line)
        if not m:
            continue
        name, value = m.group(1), m.group(2).strip()
        if name in cur:
            jobs.append(cur)
            cur = {}
        cur[name] = value
    if cur:
        jobs.append(cur)
    return jobs


def finished_cleanly(job: Dict[str, str], expected_impressions: int) -> bool:
    """True only if the printer says this job is completed, without problems, with every page out."""
    if job.get("job-state", "").lower() not in ("completed", "9"):
        return False
    reasons = [r.strip().lower() for r in job.get("job-state-reasons", "").split(",") if r.strip()]
    success = "job-completed-successfully" in reasons
    if any(r not in ("none", "job-completed-successfully") for r in reasons):
        return False
    printed = ipp_query._opt_int(job.get("job-impressions-completed"))
    if printed is None:
        return success
    return printed >= expected_impressions


class PrinterJob:
    """Follows one job on the printer, found by the unique title it was submitted with."""

    def __init__(self, queue: str, title: str, expected_impressions: int):
        self.title = title
        self.expected = expected_impressions
        self.uri = device_uri(queue)
        self.job_id: Optional[int] = None
        self._failures = 0
        self._not_listed = 0

    def _ask(self, test: str) -> Optional[List[Dict[str, str]]]:
        text = ipp_query.run_ipptool_text(self.uri, test, QUERY_TIMEOUT) if self.uri else None
        if text is None or "status-code = " not in text:
            self._failures += 1
            if self._failures >= MAX_FAILURES and self.uri:
                logger.info("The printer does not answer job questions; relying on CUPS for this job.")
                self.uri = None
            return None
        self._failures = 0
        return parse_jobs(text)

    def poll(self) -> Optional[Dict[str, Any]]:
        """{"done": bool, "impressions": int | None} from the printer, or None when it has nothing to say."""
        if not self.uri:
            return None
        if self.job_id is None:
            jobs = self._ask(_LIST_TEST)
            for job in jobs or []:
                if job.get("job-name") == self.title:
                    self.job_id = ipp_query._opt_int(job.get("job-id"))
            if self.job_id is None:
                if jobs is not None:
                    self._not_listed += 1
                    if self._not_listed >= MAX_NOT_LISTED:
                        self.uri = None
                return None
        jobs = self._ask(_JOB_TEST % self.job_id)
        # The title must match on every answer: never read another job's state as this one's.
        job = jobs[0] if jobs and len(jobs) == 1 and jobs[0].get("job-name") == self.title else None
        if job is None:
            return None
        return {
            "done": finished_cleanly(job, self.expected),
            "impressions": ipp_query._opt_int(job.get("job-impressions-completed")),
        }
