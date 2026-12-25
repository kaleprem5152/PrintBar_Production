"""The printer's own word that the last page is out ends the wait; anything less keeps waiting for CUPS."""
import os
import sys
from unittest.mock import MagicMock, patch

import pytest

AGENT_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
if AGENT_DIR not in sys.path:
    sys.path.insert(0, AGENT_DIR)

import printer_job
from printer_job import PrinterJob, device_uri, finished_cleanly, parse_jobs

OK = "job-completed-successfully"


def _reply(*jobs):
    """Shape captured from `ipptool -tv` against ippeveprinter (CUPS 2.4.7)."""
    out = ("    Get-Jobs:\n        printer-uri (uri) = ipps://p:443/ipp/print\n"
           "        requested-attributes (1setOf keyword) = job-id,job-name\n"
           "        status-code = successful-ok (successful-ok)\n")
    for job_id, name, state, reasons, impressions in jobs:
        out += f"        job-name (nameWithoutLanguage) = {name}\n        job-id (integer) = {job_id}\n"
        if impressions is not None:
            out += f"        job-impressions-completed (integer) = {impressions}\n"
        out += f"        job-state (enum) = {state}\n        job-state-reasons (keyword) = {reasons}\n"
    return out


def _job(state="completed", reasons=OK, impressions=2):
    job = {"job-state": state, "job-state-reasons": reasons}
    if impressions is not None:
        job["job-impressions-completed"] = str(impressions)
    return job


@pytest.mark.parametrize("job,expected", [
    (_job(), True),
    (_job(reasons="none"), True),                          # every page counted
    (_job(impressions=None), True),                        # no counter, but a clean success
    (_job(impressions=0), True),                           # the real Kyocera PA3500x: never counts
    (_job(reasons="none", impressions=0), False),
    (_job(state="processing", reasons="job-printing", impressions=0), False),
    (_job(reasons="none", impressions=None), False),       # neither: not proof
    (_job(impressions=1), False),                          # a page is missing
    (_job(state="processing", impressions=2), False),
    (_job(state="aborted", reasons="job-aborted-by-system"), False),
    (_job(reasons="job-completed-with-errors"), False),
    (_job(reasons=OK + ",job-canceled-at-device"), False),
])
def test_finished_cleanly(job, expected):
    assert finished_cleanly(job, 2) is expected


def test_parse_jobs_separates_jobs_and_ignores_the_request():
    jobs = parse_jobs(_reply((4, "a", "processing", "job-printing", 0), (5, "b", "pending", "none", 0)))
    assert [(j["job-id"], j["job-name"]) for j in jobs] == [("4", "a"), ("5", "b")]


def test_device_uri_only_for_ipp_printers():
    for line, expected in [("device for K: ipps://192.168.1.101:443/ipp/print", "ipps://192.168.1.101:443/ipp/print"),
                           ("device for K: socket://192.168.1.101:9100", None), ("", None)]:
        with patch("printer_job.subprocess.run", return_value=MagicMock(stdout=line)):
            assert device_uri("K") == expected


def _watch(replies):
    with patch.object(printer_job, "device_uri", return_value="ipps://p/ipp/print"):
        job = PrinterJob("K", "mine", 2)
    return job, patch.object(printer_job.ipp_query, "run_ipptool_text", side_effect=replies)


def test_follows_only_the_job_with_our_title():
    job, asked = _watch([
        _reply((6, "someone-else", "completed", OK, 9)),
        _reply(),
        _reply((6, "someone-else", "completed", OK, 9), (7, "mine", "processing", "job-printing", 0)),
        _reply((7, "mine", "processing", "job-printing", 1)),
        _reply((7, "someone-else", "completed", OK, 9)),
        _reply((7, "mine", "completed", OK, 2)),
    ])
    with asked as run:
        assert job.poll() is None
        assert job.poll() == {"done": False, "impressions": 1}
        assert job.poll() is None
        assert job.poll() == {"done": True, "impressions": 2}
        assert "job-id 7" in run.call_args[0][1]


def test_stops_asking_a_printer_that_does_not_answer():
    job, asked = _watch([None] * 20)
    with asked as run:
        for _ in range(20):
            assert job.poll() is None
        assert run.call_count == printer_job.MAX_FAILURES


def test_finds_a_job_that_was_over_before_the_first_look():
    done = _reply((7, "mine", "completed", OK, 2))
    job, asked = _watch([_reply(), done, done])
    with asked as run:
        assert job.poll() == {"done": True, "impressions": 2}
        assert ["which-jobs " + w + "\n" in c[0][1] for w, c in zip(("not-completed", "completed"), run.call_args_list)] == [True, True]


def test_follow_keeps_the_last_answer_and_ends_by_itself():
    job, asked = _watch([])
    answers = [None, {"done": False, "impressions": 1}, {"done": True, "impressions": 2}]
    with patch.object(printer_job, "FOLLOW_INTERVAL", 0.01), patch.object(job, "poll", side_effect=answers) as poll:
        job._follow()
        assert poll.call_count == 3
    assert job.latest() == {"done": True, "impressions": 2}


def test_follow_survives_an_unexpected_error():
    job, _ = _watch([])
    with patch.object(job, "poll", side_effect=ValueError("x")):
        job._follow()
    assert job.latest() is None


def test_real_kyocera_answer():
    """Captured from the kiosk's PA3500x on 2026-12-25 (job over, counter still 0, job-uri in between)."""
    text = """        requested-attributes (1setOf keyword) = job-id,job-name,job-state,job-state-reasons,job-impressions-completed
        status-code = successful-ok (successful-ok)
        job-id (integer) = 1001
        job-uri (uri) = ipps://KM3B3F07:443/jobs/1001
        job-name (nameWithoutLanguage) = mine
        job-state (enum) = completed
        job-state-reasons (keyword) = job-completed-successfully
        job-impressions-completed (integer) = 0
        job-id (integer) = 1000
        job-uri (uri) = ipps://KM3B3F07:443/jobs/1000
        job-name (nameWithoutLanguage) = printbar-fed910e951dd
        job-state (enum) = completed
        job-state-reasons (keyword) = job-completed-successfully
        job-impressions-completed (integer) = 0
"""
    job, asked = _watch([_reply(), text, text.split("        job-id (integer) = 1000")[0]])
    with asked:
        assert job.poll() == {"done": True, "impressions": 0}
    assert job.job_id == 1001
