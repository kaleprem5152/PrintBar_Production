"""
Print completion & reconciliation (incident PB-2026-00045, CUPS job PRINTBAR_KYOCERA-38).

What went wrong: `lpstat -l <job>` only lists unfinished jobs, so once the job had
printed it returned nothing with exit 0; the old parser read that as "processing",
the 120 s monitor timed out, and a successful print was reported as a failure.

These tests pin the fixed behaviour:
  - CUPS completed-job history is read for the exact job id (and only a clean
    job-completed-successfully counts as printed);
  - a monitor timeout never reports failure: the attempt is handed to a background
    reconciler that finishes it from CUPS history;
  - restart recovery and duplicate claims never cause a second physical print;
  - completion events use deterministic event ids; permanent cloud rejections stop retrying;
  - a manual-review attempt flagged only for unconfirmed completion can be reconciled.
"""
import os
import sys
import json
from unittest.mock import MagicMock, patch

import pytest

AGENT_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
if AGENT_DIR not in sys.path:
    sys.path.insert(0, AGENT_DIR)

import cups_manager
from cups_manager import (
    CupsManager,
    find_lpstat_job_block,
    classify_completed_block,
    completed_state_from_reasons,
)

# Captured on the production Pi (`lpstat -W completed -l -o PRINTBAR_KYOCERA`), from the
# incident report. The header's trailing columns were not included in the report.
REAL_COMPLETED_HISTORY = """PRINTBAR_KYOCERA-38
    Status:
    Alerts: job-completed-successfully
    queued for PRINTBAR_KYOCERA
"""

# NOT captured output: built from the CUPS job-state-reasons keywords
# (job-canceled-by-user, job-aborted-by-system). Replace with real lpstat output
# from a cancelled test job when available.
CONSTRUCTED_MIXED_HISTORY = """PRINTBAR_KYOCERA-3      printbar          1024   Mon Dec  1 10:00:00 2026
    Status:
    Alerts: job-canceled-by-user
    queued for PRINTBAR_KYOCERA
PRINTBAR_KYOCERA-38     printbar          1024   Mon Dec  1 14:08:12 2026
    Status:
    Alerts: job-completed-successfully
    queued for PRINTBAR_KYOCERA
PRINTBAR_KYOCERA-380    printbar          1024   Tue Dec  2 09:00:00 2026
    Status:
    Alerts: job-aborted-by-system
    queued for PRINTBAR_KYOCERA
"""


def _no_ipp():
    """Force the lpstat fallback: pycups and ipptool both unavailable (lane-A IPP stages)."""
    return patch.multiple(
        cups_manager.ipp_query,
        job_attributes_pycups=MagicMock(return_value=None),
        job_attributes_ipptool=MagicMock(return_value=None),
    )


def _proc(stdout="", returncode=0):
    m = MagicMock()
    m.stdout = stdout
    m.stderr = ""
    m.returncode = returncode
    return m


def _lpstat_router(active_out="", completed_out="", legacy_out=""):
    """Route subprocess.run calls by the lpstat -W argument."""
    def run(args, **kwargs):
        if "-W" in args:
            which = args[args.index("-W") + 1]
            return _proc(active_out if which == "not-completed" else completed_out)
        return _proc(legacy_out)
    return run


# ── 1. lpstat parsing ──────────────────────────────────────────────────────

def test_real_completed_history_is_completed():
    block = find_lpstat_job_block(REAL_COMPLETED_HISTORY, "PRINTBAR_KYOCERA-38")
    assert block is not None
    res = classify_completed_block(block, {"impressions_completed": 0, "sheets_completed": 0})
    assert res["state"] == "completed"
    assert res["verified"] is True
    assert res["reason"] == "job-completed-successfully"


def test_block_match_is_exact_job_id():
    assert find_lpstat_job_block(CONSTRUCTED_MIXED_HISTORY, "PRINTBAR_KYOCERA-3")[1].strip() == "Status:"
    b38 = find_lpstat_job_block(CONSTRUCTED_MIXED_HISTORY, "PRINTBAR_KYOCERA-38")
    b380 = find_lpstat_job_block(CONSTRUCTED_MIXED_HISTORY, "PRINTBAR_KYOCERA-380")
    assert classify_completed_block(b38, {})["state"] == "completed"
    assert classify_completed_block(b380, {})["state"] == "aborted"
    assert classify_completed_block(find_lpstat_job_block(CONSTRUCTED_MIXED_HISTORY, "PRINTBAR_KYOCERA-3"), {})["state"] == "canceled"
    assert find_lpstat_job_block(CONSTRUCTED_MIXED_HISTORY, "PRINTBAR_KYOCERA-39") is None


@pytest.mark.parametrize("reasons,expected", [
    (["job-completed-successfully"], "completed"),
    (["job-completed-with-errors"], "completed_with_errors"),
    (["job-completed-with-warnings"], "completed_with_errors"),
    (["job-canceled-by-user"], "canceled"),
    (["job-canceled-at-device"], "canceled"),
    (["job-aborted-by-system"], "aborted"),
    ([], "terminal_unknown"),
    (["none"], "terminal_unknown"),
])
def test_completed_reason_mapping(reasons, expected):
    assert completed_state_from_reasons(reasons) == expected


# ── 2. get_job_progress ────────────────────────────────────────────────────

def test_finished_job_found_in_history_is_completed():
    cups = CupsManager()
    with _no_ipp():
        with patch("subprocess.run", side_effect=_lpstat_router(active_out="", completed_out=REAL_COMPLETED_HISTORY)) as run:
            prog = cups.get_job_progress("PRINTBAR_KYOCERA-38")
    assert prog["state"] == "completed"
    assert prog["verified"] is True
    assert prog["is_active"] is False
    assert prog["source"] == "lpstat"
    # Scoped to the job's own queue, in the C locale
    first_args = run.call_args_list[0][0][0]
    assert first_args[-1] == "PRINTBAR_KYOCERA"
    assert run.call_args_list[0][1]["env"]["LC_ALL"] == "C"


def test_job_nowhere_is_unknown_not_processing():
    """The incident: empty lpstat output with exit 0 must not read as 'processing'."""
    cups = CupsManager()
    with _no_ipp():
        with patch("subprocess.run", side_effect=_lpstat_router(active_out="", completed_out="")):
            prog = cups.get_job_progress("PRINTBAR_KYOCERA-38")
    assert prog["state"] == "unknown"
    assert prog["verified"] is False


def test_cancelled_job_in_history_is_not_completed():
    cups = CupsManager()
    with _no_ipp():
        with patch("subprocess.run", side_effect=_lpstat_router(completed_out=CONSTRUCTED_MIXED_HISTORY)):
            assert cups.get_job_progress("PRINTBAR_KYOCERA-3")["state"] == "canceled"
            assert cups.get_job_progress("PRINTBAR_KYOCERA-380")["state"] == "aborted"


def test_active_job_is_reported_active():
    active = "PRINTBAR_KYOCERA-38  printbar  1024  Mon Dec  1 14:08:12 2026\n    Status: Printing page 1\n    Alerts: job-printing\n"
    cups = CupsManager()
    with _no_ipp():
        with patch("subprocess.run", side_effect=_lpstat_router(active_out=active, completed_out=REAL_COMPLETED_HISTORY)):
            prog = cups.get_job_progress("PRINTBAR_KYOCERA-38")
    assert prog["state"] == "processing"
    assert prog["is_active"] is True


def _ipp(state_code, state, reasons):
    return {"state_code": state_code, "state": state, "reasons": reasons,
            "impressions_completed": None, "sheets_completed": None, "method": "pycups"}


def test_ipp_completed_only_counts_with_success_reason():
    """Lane-A IPP stage: job-state 9 alone is not a clean print; the reason must say so."""
    cups = CupsManager()
    with patch.object(cups_manager.ipp_query, "job_attributes_pycups", return_value=_ipp(9, "completed", "job-completed-successfully")):
        assert cups.get_job_progress("PRINTBAR_KYOCERA-38")["state"] == "completed"
    with patch.object(cups_manager.ipp_query, "job_attributes_pycups", return_value=_ipp(9, "completed", "job-canceled-by-user")):
        assert cups.get_job_progress("PRINTBAR_KYOCERA-38")["state"] == "canceled"
    with patch.object(cups_manager.ipp_query, "job_attributes_pycups", return_value=_ipp(9, "completed", "")):
        prog = cups.get_job_progress("PRINTBAR_KYOCERA-38")
    assert prog["state"] == "terminal_unknown"
    assert prog["verified"] is False


# ── helpers for agent tests ────────────────────────────────────────────────

@pytest.fixture
def agent(dev_env, fresh_db):
    from agent import PrintBarAgent
    with patch("agent.validate_config"):
        return PrintBarAgent()


class FakeClock:
    """time.time() that jumps forward on every call so monitor windows end instantly."""
    def __init__(self, step=60.0):
        self.t = 1_000_000.0
        self.step = step

    def __call__(self):
        self.t += self.step
        return self.t


def _run_pipeline(agent, fresh_db, progress_side_effect, order_id="PB-2026-00045", cups_job="PRINTBAR_KYOCERA-38"):
    settings = {"colorMode": "bw", "copies": 1, "pagesPerSheet": 1}
    docs = [{"id": "doc_1", "pages": 1, "kind": "pdf"}]
    claim_attempts = [{"attemptId": "ATT-DB11DB6651DEC2C7", "attemptNo": 1, "docId": "doc_1", "printerName": "kyocera_pa3500x"}]
    fresh_db.record_job_claimed(order_id, "JOB-486548C37A7B", "printbar-kyocera", 1, "bw", 1, settings)
    dl = MagicMock(status_code=200, headers={"Content-Type": "application/pdf"})
    dl.iter_content.return_value = [b"%PDF-1.4"]
    with patch.object(agent.monitor, "is_printer_ready", return_value=(True, "ready")), \
         patch("agent.cloud_http.get", return_value=dl), \
         patch.object(agent.cups, "print_file", return_value=(True, cups_job, None)), \
         patch.object(agent.cups, "get_job_progress", side_effect=progress_side_effect), \
         patch.object(agent, "_report_processing", return_value=True), \
         patch.object(agent, "_bind_attempt", return_value=True), \
         patch.object(agent, "_report_progress", return_value=True), \
         patch.object(agent, "_report_complete", return_value=True) as complete, \
         patch.object(agent, "_report_failure", return_value=True) as fail, \
         patch("agent.time.time", FakeClock()), patch("agent.time.sleep"):
        agent._execute_print_pipeline(order_id, "JOB-486548C37A7B", "printbar-kyocera", docs, settings, 1, claim_attempts=claim_attempts)
    return complete, fail


def _job(fresh_db, order_id):
    with fresh_db.get_connection() as conn:
        return dict(conn.execute("SELECT * FROM local_jobs WHERE order_id = ?", (order_id,)).fetchone())


def _attempts(fresh_db, order_id):
    return fresh_db.get_attempts_for_order(order_id)


# ── 3. Monitor timeout no longer reports failure ──────────────────────────

def test_monitor_timeout_defers_instead_of_failing(agent, fresh_db):
    pending = {"state": "unknown", "verified": False, "impressions_completed": 0, "sheets_completed": 0}
    complete, fail = _run_pipeline(agent, fresh_db, progress_side_effect=lambda *_: dict(pending))
    fail.assert_not_called()
    complete.assert_not_called()
    assert _job(fresh_db, "PB-2026-00045")["status"] == "awaiting_cups"
    att = _attempts(fresh_db, "PB-2026-00045")[0]
    assert att["result"] is None
    assert att["error_msg"].startswith("MONITOR_TIMEOUT")
    assert att["pages_expected"] == 1


def test_completion_seen_on_final_history_check(agent, fresh_db):
    # The in-window poll sees nothing; the job finished between polls and the final
    # check (which reads completed-job history) finds it.
    calls = {"n": 0}

    def progress(_job_id):
        calls["n"] += 1
        return {"state": "unknown"} if calls["n"] < 2 else {"state": "completed", "verified": True}

    complete, fail = _run_pipeline(agent, fresh_db, progress_side_effect=progress)
    assert calls["n"] == 2
    fail.assert_not_called()
    complete.assert_called_once()
    args, kwargs = complete.call_args
    assert args[0] == "PB-2026-00045" and args[1] == 1 and args[2] == "PRINTBAR_KYOCERA-38"
    assert kwargs["attempt_id"] == "ATT-DB11DB6651DEC2C7"
    assert _job(fresh_db, "PB-2026-00045")["status"] == "completed"


def test_completed_job_is_marked_complete_even_if_ack_pending(agent, fresh_db):
    """The completion is durable in the outbox; restart recovery must not fail the job later."""
    def progress(_):
        return {"state": "completed", "verified": True}
    settings = {"colorMode": "bw", "copies": 1, "pagesPerSheet": 1}
    fresh_db.record_job_claimed("ORD-ACK", "JR", "printbar-kyocera", 1, "bw", 1, settings)
    dl = MagicMock(status_code=200, headers={"Content-Type": "application/pdf"})
    dl.iter_content.return_value = [b"%PDF"]
    with patch.object(agent.monitor, "is_printer_ready", return_value=(True, "")), \
         patch("agent.cloud_http.get", return_value=dl), \
         patch.object(agent.cups, "print_file", return_value=(True, "printbar-kyocera-9", None)), \
         patch.object(agent.cups, "get_job_progress", side_effect=progress), \
         patch.object(agent, "_report_processing", return_value=True), \
         patch.object(agent, "_bind_attempt", return_value=True), \
         patch.object(agent, "_report_progress", return_value=True), \
         patch.object(agent, "_report_complete", return_value=False), \
         patch.object(agent, "_report_failure") as fail:
        agent._execute_print_pipeline("ORD-ACK", "JR", "printbar-kyocera", [{"id": "d", "pages": 1}], settings, 1,
                                      claim_attempts=[{"attemptId": "ATT-ACK", "attemptNo": 1, "docId": "d"}])
    fail.assert_not_called()
    assert _job(fresh_db, "ORD-ACK")["status"] == "completed"


# ── 4. Background reconciler ──────────────────────────────────────────────

def _deferred_job(fresh_db, order_id="ORD-DEF", cups_job="printbar-kyocera-50", attempt="ATT-DEF-1"):
    fresh_db.record_job_claimed(order_id, "JR", "printbar-kyocera", 2, "bw", 1, {})
    pk = fresh_db.record_print_attempt(order_id, 1, "printbar-kyocera", cups_job_id=cups_job, attempt_id=attempt, pages_expected=2)
    fresh_db.update_print_attempt(pk, error_msg="MONITOR_TIMEOUT: completion not confirmed within 120s; deferred to reconciler")
    fresh_db.set_job_status(order_id, "awaiting_cups")
    return pk


def test_reconciler_completes_deferred_attempt(agent, fresh_db):
    _deferred_job(fresh_db)
    with patch.object(agent.cups, "get_job_progress", return_value={"state": "completed", "verified": True}), \
         patch.object(agent, "_report_complete", return_value=True) as complete, \
         patch.object(agent, "_report_failure") as fail:
        agent.reconcile_deferred_attempts(force=True)
    complete.assert_called_once_with("ORD-DEF", 2, "printbar-kyocera-50", attempt_id="ATT-DEF-1", printer="printbar-kyocera")
    fail.assert_not_called()
    assert _job(fresh_db, "ORD-DEF")["status"] == "completed"
    assert _attempts(fresh_db, "ORD-DEF")[0]["result"] == "completed"


def test_reconciler_waits_while_job_active(agent, fresh_db):
    _deferred_job(fresh_db)
    with patch.object(agent.cups, "get_job_progress", return_value={"state": "processing", "verified": True, "is_active": True}), \
         patch.object(agent, "_report_complete") as complete, \
         patch.object(agent, "_report_failure") as fail:
        agent.reconcile_deferred_attempts(force=True)
    complete.assert_not_called()
    fail.assert_not_called()
    assert _job(fresh_db, "ORD-DEF")["status"] == "awaiting_cups"


def test_reconciler_flags_after_deadline(agent, fresh_db):
    pk = _deferred_job(fresh_db)
    with fresh_db.get_connection() as conn:
        conn.execute("UPDATE print_attempts SET started_at = datetime('now', '-2 hours') WHERE id = ?", (pk,))
        conn.commit()
    with patch.object(agent.cups, "get_job_progress", return_value={"state": "unknown", "verified": False}), \
         patch.object(agent, "_report_complete") as complete, \
         patch.object(agent, "_report_failure") as fail:
        agent.reconcile_deferred_attempts(force=True)
    complete.assert_not_called()
    fail.assert_called_once()
    assert fail.call_args[1]["manual_review"] is True
    assert "MONITOR_TIMEOUT" in fail.call_args[0][2]
    assert _job(fresh_db, "ORD-DEF")["status"] == "manual_review"


def test_reconciler_cancels_still_queued_job_only_after_flagging(agent, fresh_db):
    """Lane-A guarantee kept: a job that could still print after a refund is cancelled AFTER the flag."""
    pk = _deferred_job(fresh_db)
    with fresh_db.get_connection() as conn:
        conn.execute("UPDATE print_attempts SET started_at = datetime('now', '-2 hours') WHERE id = ?", (pk,))
        conn.commit()
    calls = []
    with patch.object(agent.cups, "get_job_progress", return_value={"state": "pending", "verified": True, "is_active": True}), \
         patch.object(agent.cups, "cancel_job", side_effect=lambda j: calls.append(("cancel", j)) or True), \
         patch.object(agent, "_report_failure", side_effect=lambda *a, **k: calls.append(("flag",)) or True):
        agent.reconcile_deferred_attempts(force=True)
    assert calls == [("flag",), ("cancel", "printbar-kyocera-50")]


def test_reconciler_flags_cancelled_job(agent, fresh_db):
    _deferred_job(fresh_db)
    with patch.object(agent.cups, "get_job_progress", return_value={"state": "canceled", "verified": True, "reason": "job-canceled-by-user"}), \
         patch.object(agent, "_report_complete") as complete, \
         patch.object(agent, "_report_failure") as fail:
        agent.reconcile_deferred_attempts(force=True)
    complete.assert_not_called()
    fail.assert_called_once()
    assert _attempts(fresh_db, "ORD-DEF")[0]["result"] == "manual_review"


# ── 5. Restart recovery never fails a printed job, never reprints ──────────

def test_restart_with_locally_completed_attempt_resends_completion(dev_env, fresh_db):
    from agent import PrintBarAgent
    fresh_db.record_job_claimed("ORD-UNACKED", "JR", "printbar-kyocera", 3, "bw", 1, {})
    pk = fresh_db.record_print_attempt("ORD-UNACKED", 1, "printbar-kyocera", cups_job_id="printbar-kyocera-77", attempt_id="ATT-UNACKED", pages_expected=3)
    fresh_db.update_print_attempt(pk, result="completed", cups_state="completed", ended=True)
    fresh_db.update_job_progress("ORD-UNACKED", 3, status="printing")
    with patch("agent.validate_config"), \
         patch.object(PrintBarAgent, "_report_complete", return_value=True) as complete, \
         patch.object(PrintBarAgent, "_report_failure") as fail:
        PrintBarAgent()
    fail.assert_not_called()
    complete.assert_called_once_with("ORD-UNACKED", 3, "printbar-kyocera-77", attempt_id="ATT-UNACKED", printer="printbar-kyocera")
    assert _job(fresh_db, "ORD-UNACKED")["status"] == "completed"


def test_restart_with_job_still_in_cups_defers(dev_env, fresh_db):
    from agent import PrintBarAgent
    fresh_db.record_job_claimed("ORD-STILL", "JR", "printbar-kyocera", 3, "bw", 1, {})
    fresh_db.record_print_attempt("ORD-STILL", 1, "printbar-kyocera", cups_job_id="printbar-kyocera-78", attempt_id="ATT-STILL", pages_expected=3)
    fresh_db.update_job_progress("ORD-STILL", 0, status="printing")
    with patch("agent.validate_config"), \
         patch.object(CupsManager, "get_job_progress", return_value={"state": "processing", "verified": True, "is_active": True}), \
         patch.object(PrintBarAgent, "_report_complete") as complete, \
         patch.object(PrintBarAgent, "_report_failure") as fail:
        PrintBarAgent()
    fail.assert_not_called()
    complete.assert_not_called()
    assert _job(fresh_db, "ORD-STILL")["status"] == "awaiting_cups"


def test_recovery_failures_are_flagged_as_manual_review(dev_env, fresh_db):
    from agent import PrintBarAgent
    fresh_db.record_job_claimed("ORD-GONE", "JR", "printbar-kyocera", 3, "bw", 1, {})
    fresh_db.record_print_attempt("ORD-GONE", 1, "printbar-kyocera", cups_job_id="printbar-kyocera-79", attempt_id="ATT-GONE")
    fresh_db.update_job_progress("ORD-GONE", 0, status="printing")
    with patch("agent.validate_config"), \
         patch.object(CupsManager, "get_job_progress", return_value={"state": "unknown", "verified": False}), \
         patch.object(PrintBarAgent, "_report_failure") as fail:
        PrintBarAgent()
    fail.assert_called_once()
    assert fail.call_args[1]["manual_review"] is True


def test_duplicate_claim_is_never_reprinted(agent, fresh_db):
    fresh_db.record_job_claimed("PB-2026-00045", "JR", "printbar-kyocera", 1, "bw", 1, {})
    fresh_db.mark_job_manual_review("PB-2026-00045", "Print monitoring timed out")
    claim = MagicMock(status_code=200)
    claim.json.return_value = {
        "jobRef": "JOB-NEW", "settings": {"colorMode": "bw", "copies": 1}, "docs": [{"id": "d", "pages": 1}],
        "pagesToPrint": 1, "attempts": [{"attemptId": "ATT-NEW", "attemptNo": 2, "docId": "d"}],
    }
    with patch("agent.cloud_http.post", return_value=claim), \
         patch.object(agent, "_execute_print_pipeline") as pipeline, \
         patch.object(agent, "_report_failure") as fail:
        agent._claim_and_execute_job("PB-2026-00045")
    pipeline.assert_not_called()
    fail.assert_called_once()
    assert fail.call_args[1]["manual_review"] is True


# ── 6. Outbox: deterministic ids and permanent rejections ──────────────────

def _ok(event_id):
    r = MagicMock(status_code=200)
    r.json.return_value = {"ok": True, "acknowledged": True, "eventId": event_id}
    r.content = b"{}"
    return r


def test_completion_event_id_is_deterministic_and_deduplicated(agent, fresh_db):
    with patch("agent.cloud_http.post", return_value=_ok("cmp_ATT-X")) as post:
        assert agent._report_complete("ORD-X", 1, "printbar-kyocera-1", attempt_id="ATT-X", printer="printbar-kyocera") is True
        assert agent._report_complete("ORD-X", 1, "printbar-kyocera-1", attempt_id="ATT-X", printer="printbar-kyocera") is True
    assert post.call_count == 1  # second call short-circuits on the synced outbox row
    sent = json.loads(post.call_args[1]["data"])
    assert sent["eventId"] == "cmp_ATT-X"
    with fresh_db.get_connection() as conn:
        n = conn.execute("SELECT count(*) FROM outbox_events WHERE event_id = 'cmp_ATT-X'").fetchone()[0]
    assert n == 1


def test_permanent_rejection_is_parked(agent, fresh_db):
    r409 = MagicMock(status_code=409, text="Cannot complete order from state 'requires_manual_review'")
    with patch("agent.cloud_http.post", return_value=r409):
        assert agent._report_complete("ORD-409", 1, "printbar-kyocera-2", attempt_id="ATT-409", printer="printbar-kyocera") is False
    assert not any(e["event_id"] == "cmp_ATT-409" for e in fresh_db.get_pending_outbox())
    assert fresh_db.get_outbox_stats()["parked_events"] == 1


def test_server_error_keeps_retrying(agent, fresh_db):
    r503 = MagicMock(status_code=503, text="Database unavailable")
    with patch("agent.cloud_http.post", return_value=r503):
        agent._report_complete("ORD-503", 1, "printbar-kyocera-3", attempt_id="ATT-503", printer="printbar-kyocera")
    with fresh_db.get_connection() as conn:
        row = conn.execute("SELECT backlog_status, last_status FROM outbox_events WHERE event_id = 'cmp_ATT-503'").fetchone()
    assert row["backlog_status"] == "retrying"
    assert row["last_status"] == 503


# ── 7. Manual-review re-check (the PB-2026-00045 recovery path) ────────────

def _incident_state(fresh_db, error_msg="Print monitoring timed out after 120s for CUPS job PRINTBAR_KYOCERA-38."):
    """Local state exactly as reported for PB-2026-00045."""
    fresh_db.record_job_claimed("PB-2026-00045", "JOB-486548C37A7B", "PRINTBAR_KYOCERA", 1, "bw", 1, {})
    pk = fresh_db.record_print_attempt("PB-2026-00045", 1, "PRINTBAR_KYOCERA", cups_job_id="PRINTBAR_KYOCERA-38", attempt_id="ATT-DB11DB6651DEC2C7")
    fresh_db.update_print_attempt(pk, result="failed", error_msg=error_msg, ended=True)
    fresh_db.mark_job_manual_review("PB-2026-00045", "Print monitoring timed out after 120s for CUPS job PRINTBAR_KYOCERA-38.")
    return pk


COMPLETED_PROGRESS = {
    "state": "completed", "verified": True, "source": "lpstat",
    "reason": "job-completed-successfully", "raw": REAL_COMPLETED_HISTORY,
}


def test_incident_attempt_is_a_recheck_candidate(fresh_db):
    _incident_state(fresh_db)
    cands = fresh_db.get_manual_review_recheck_candidates(72)
    assert [c["attempt_id"] for c in cands] == ["ATT-DB11DB6651DEC2C7"]


def test_hardware_fault_is_not_a_recheck_candidate(fresh_db):
    _incident_state(fresh_db, error_msg="CUPS state: stopped (job-stopped)")
    with fresh_db.get_connection() as conn:
        conn.execute("UPDATE local_jobs SET recovery_state = 'Printer hardware fault' WHERE order_id = 'PB-2026-00045'")
        conn.commit()
    assert fresh_db.get_manual_review_recheck_candidates(72) == []


def test_dry_run_sends_nothing(agent, fresh_db):
    _incident_state(fresh_db)
    att = fresh_db.get_manual_review_recheck_candidates(72)[0]
    with patch.object(agent.cups, "get_job_progress", return_value=dict(COMPLETED_PROGRESS)), \
         patch("agent.cloud_http.post") as post:
        out = agent.reconcile_attempt_from_history(att, dry_run=True)
    post.assert_not_called()
    assert out["action"] == "would_reconcile"
    assert out["eventId"] == "rec_ATT-DB11DB6651DEC2C7"
    assert out["pagesPrinted"] == 1
    assert _job(fresh_db, "PB-2026-00045")["status"] == "manual_review"


def test_apply_reconciles_when_cloud_acknowledges(agent, fresh_db):
    _incident_state(fresh_db)
    att = fresh_db.get_manual_review_recheck_candidates(72)[0]
    resp = MagicMock(status_code=200, content=b"{}", text="{}")
    resp.json.return_value = {"ok": True, "acknowledged": True, "eventId": "rec_ATT-DB11DB6651DEC2C7", "status": "completed"}
    with patch.object(agent.cups, "get_job_progress", return_value=dict(COMPLETED_PROGRESS)), \
         patch.object(agent.cups, "print_file") as print_file, \
         patch("agent.cloud_http.post", return_value=resp) as post:
        out = agent.reconcile_attempt_from_history(att, dry_run=False)
    print_file.assert_not_called()  # never a second physical print
    assert out["action"] == "reconciled"
    url = post.call_args[0][0]
    assert url.endswith("/api/device/jobs/PB-2026-00045?action=reconcile")
    sent = json.loads(post.call_args[1]["data"])
    assert sent["eventId"] == "rec_ATT-DB11DB6651DEC2C7"
    assert sent["attemptId"] == "ATT-DB11DB6651DEC2C7"
    assert sent["cupsJobId"] == "PRINTBAR_KYOCERA-38"
    assert sent["printer"] == "kyocera_pa3500x"
    assert sent["pagesPrinted"] == 1
    assert sent["evidence"]["state"] == "completed"
    assert sent["evidence"]["reason"] == "job-completed-successfully"
    a = _attempts(fresh_db, "PB-2026-00045")[0]
    assert a["result"] == "completed" and a["reconcile_state"] == "reconciled"
    assert "Print monitoring timed out" in a["error_msg"]  # original reason kept for the audit trail
    assert _job(fresh_db, "PB-2026-00045")["status"] == "completed"


def test_cloud_refusal_stops_and_changes_nothing(agent, fresh_db):
    _incident_state(fresh_db)
    att = fresh_db.get_manual_review_recheck_candidates(72)[0]
    resp = MagicMock(status_code=409, content=b"{}", text="Order has 1 refund record(s)")
    resp.json.return_value = {"error": "Order has 1 refund record(s) (REFUND_REQUESTED); reconcile refused."}
    with patch.object(agent.cups, "get_job_progress", return_value=dict(COMPLETED_PROGRESS)), \
         patch("agent.cloud_http.post", return_value=resp):
        out = agent.reconcile_attempt_from_history(att, dry_run=False)
    assert out["action"] == "rejected"
    a = _attempts(fresh_db, "PB-2026-00045")[0]
    assert a["result"] == "failed" and a["reconcile_state"] == "rejected:409"
    assert _job(fresh_db, "PB-2026-00045")["status"] == "manual_review"
    assert fresh_db.get_manual_review_recheck_candidates(72) == []  # not retried forever


def test_not_completed_in_cups_is_left_for_staff(agent, fresh_db):
    _incident_state(fresh_db)
    att = fresh_db.get_manual_review_recheck_candidates(72)[0]
    with patch.object(agent.cups, "get_job_progress", return_value={"state": "canceled", "verified": True}), \
         patch("agent.cloud_http.post") as post:
        out = agent.reconcile_attempt_from_history(att, dry_run=False)
    post.assert_not_called()
    assert out["action"] == "not_completed"
    assert _job(fresh_db, "PB-2026-00045")["status"] == "manual_review"


def test_recovery_script_dry_run(dev_env, fresh_db, capsys):
    import reconcile_order
    _incident_state(fresh_db)
    with patch.object(CupsManager, "get_job_progress", return_value=dict(COMPLETED_PROGRESS)), \
         patch("agent.cloud_http.post") as post:
        rc = reconcile_order.main(["--order", "PB-2026-00045", "--expect-cups-job", "PRINTBAR_KYOCERA-38", "--env-file", ""])
    post.assert_not_called()
    assert rc == 0
    assert "DRY RUN" in capsys.readouterr().out


def test_recovery_script_refuses_wrong_cups_job(dev_env, fresh_db):
    import reconcile_order
    _incident_state(fresh_db)
    with patch("agent.cloud_http.post") as post:
        rc = reconcile_order.main(["--order", "PB-2026-00045", "--expect-cups-job", "PRINTBAR_KYOCERA-39", "--env-file", "", "--apply"])
    post.assert_not_called()
    assert rc == 3


def test_complete_before_bind_is_retried_not_dropped(agent, fresh_db):
    """
    Bind is delayed in the outbox by a network error; the completion reaches the cloud first
    and gets 422 ("no CUPS job bound"). It must stay pending and be delivered after the bind.
    """
    import requests as _rq

    # 1. Bind fails on the network and waits in the outbox
    with patch("agent.cloud_http.post", side_effect=_rq.ConnectionError("blip")):
        assert agent._bind_attempt("ORD-RACE", "ATT-RACE", "printbar-kyocera", "printbar-kyocera-5") is False

    # 2. Completion is rejected with 422 because the bind has not landed yet
    r422 = MagicMock(status_code=422, text="Attempt 'ATT-RACE' has no persisted CUPS job ID bound.")
    with patch("agent.cloud_http.post", return_value=r422):
        assert agent._report_complete("ORD-RACE", 1, "printbar-kyocera-5", attempt_id="ATT-RACE", printer="printbar-kyocera") is False
    with fresh_db.get_connection() as conn:
        row = conn.execute("SELECT backlog_status FROM outbox_events WHERE event_id = 'cmp_ATT-RACE'").fetchone()
    assert row["backlog_status"] != "parked"

    # 3. Cloud is reachable again: the flush delivers the bind first, then the completion
    with fresh_db.get_connection() as conn:
        conn.execute("UPDATE outbox_events SET next_retry_at = datetime('now', '-1 seconds')")
        conn.commit()
    sent = []

    def ack(url, data=None, headers=None, timeout=None):
        body = json.loads(data)
        sent.append(url.split("?")[-1] if "?" in url else url)
        return _ok(body["eventId"])

    agent.last_outbox_flush_time = 0
    with patch("agent.cloud_http.post", side_effect=ack):
        agent.flush_outbox()
    assert sent == ["action=bind", "action=complete"]
    with fresh_db.get_connection() as conn:
        n = conn.execute("SELECT count(*) FROM outbox_events WHERE synced = 0").fetchone()[0]
    assert n == 0


# ── The printer knows before CUPS ─────────────────────────────────────────

def _run_with_printer(agent, fresh_db, answers, cups):
    with patch("agent.PrinterJob") as watch:
        watch.return_value.follow.return_value.latest.side_effect = answers
        return _run_pipeline(agent, fresh_db, progress_side_effect=cups)


def test_printer_finish_completes_the_order_while_cups_still_waits(agent, fresh_db):
    # CUPS counts the page as soon as it is sent and stays "processing" up to 8 s after paper out.
    calls = {"n": 0}

    def cups(_):
        calls["n"] += 1
        return {"state": "processing", "verified": True, "impressions_completed": 1}

    complete, fail = _run_with_printer(agent, fresh_db, [{"done": True, "impressions": 1}], cups)
    assert calls["n"] == 1
    complete.assert_called_once()
    fail.assert_not_called()


def test_cups_fault_wins_over_the_printer(agent, fresh_db):
    complete, fail = _run_with_printer(agent, fresh_db, [{"done": True, "impressions": 1}],
                                       lambda _: {"state": "canceled", "verified": True})
    complete.assert_not_called()
    fail.assert_called_once()
