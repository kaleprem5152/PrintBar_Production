"""
Hardening tests (unittest style: runnable with `python -m unittest` AND `python -m pytest`).

Covers: honest progress, pre-print failure contract, N-up, routing, stopped-job cancel ordering,
recovery of completed-but-unacknowledged jobs, non-blocking print thread, outbox parking,
retention, startup sweep, printer detection states, IPP parsing, sd_notify, version.
All hardware access (CUPS, ipptool, sockets, lsusb) is mocked: nothing here proves real-hardware behaviour.
"""
import json
import os
import socket
import sys
import tempfile
import threading
import time
import unittest
from pathlib import Path
from unittest.mock import MagicMock, patch

AGENT_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
if AGENT_DIR not in sys.path:
    sys.path.insert(0, AGENT_DIR)

_TMP_ROOT = tempfile.mkdtemp(prefix="pb_hardening_")
os.environ.setdefault("LOCAL_DATA_DIR", _TMP_ROOT)
os.environ.setdefault("DOCUMENT_STORAGE_DIR", os.path.join(_TMP_ROOT, "jobs"))
os.environ.setdefault("CLOUD_API_URL", "http://localhost:9999")
os.environ.setdefault("DEVICE_AUTH_SECRET", "test-secret-at-least-32-chars-long!!")
os.environ.setdefault("PRODUCTION_MODE", "false")

import agent as agent_mod  # noqa: E402
import db  # noqa: E402
import ipp_query  # noqa: E402
import printer_monitor as pm  # noqa: E402
import sdnotify  # noqa: E402
import version  # noqa: E402
from cups_manager import CupsManager  # noqa: E402

K_Q, C_Q = "PRINTBAR_KYOCERA", "PRINTBAR_CANON"


class AgentTestCase(unittest.TestCase):
    """Base: isolated SQLite + job dir per test, agent without real network or sleeping."""

    def setUp(self):
        self._td = tempfile.TemporaryDirectory(prefix="pb_t_")
        self.tmp = Path(self._td.name)
        (self.tmp / "jobs").mkdir()
        self._orig_db_path = db.SQLITE_DB_PATH
        db.SQLITE_DB_PATH = self.tmp / "agent.db"
        db.init_db()
        self._patches = [
            patch.object(agent_mod, "DOCUMENT_STORAGE_DIR", self.tmp / "jobs"),
            patch.object(agent_mod, "AGENT_STATE_FILE", self.tmp / "agent.state.json"),
            patch.object(agent_mod, "DRAIN_FLAG_FILE", self.tmp / "drain"),
        ]
        for p in self._patches:
            p.start()

    def tearDown(self):
        for p in self._patches:
            p.stop()
        db.SQLITE_DB_PATH = self._orig_db_path
        self._td.cleanup()

    def make_agent(self):
        with patch("agent.validate_config"):
            a = agent_mod.PrintBarAgent()
        a.PREFLIGHT_RETRIES = 0
        a.PREFLIGHT_RETRY_DELAY = 0
        a.ATTEMPT_CREATE_DELAY = 0
        a._sleep = lambda s: None
        return a

    @staticmethod
    def dl_response(headers=None):
        r = MagicMock(status_code=200, headers={"Content-Type": "application/pdf", **(headers or {})})
        r.iter_content.return_value = [b"%PDF-1.4 secret customer document"]
        return r

    def run_pipeline(self, a, order="ORD-1", docs=None, settings=None, claim_attempts=None,
                     ready=lambda key: (True, "ready"), print_result=(True, "PRINTBAR_KYOCERA-1", None),
                     progress=None, dl=None, create_attempt=None, queue=K_Q, pages=4, bind=None):
        docs = docs or [{"id": "D1", "pages": 4}]
        settings = settings or {"colorMode": "bw", "copies": 1, "pagesPerSheet": 1}
        db.record_job_claimed(order, "JR-1", queue, pages, settings.get("colorMode", "bw"), 1, settings)
        if claim_attempts is None:
            claim_attempts = [{"attemptId": "ATT-REAL1", "attemptNo": 1, "docId": "D1", "printerName": "kyocera_pa3500x"}]
        progress = progress or [{"state": "completed", "impressions_completed": 4, "sheets_completed": 4}]
        rec = {"fail": [], "progress": [], "complete": [], "bind": [], "calls": []}

        def _fail(*args, **kw):
            rec["calls"].append("flag")
            rec["fail"].append((args, kw))
            return True

        def _cancel(job_id):
            rec["calls"].append("cancel")
            return True

        with patch.object(a.monitor, "is_printer_ready", side_effect=ready), \
             patch("agent.cloud_http.get", return_value=dl or self.dl_response()), \
             patch.object(a.cups, "print_file", return_value=print_result) as pf, \
             patch.object(a.cups, "get_job_progress", side_effect=list(progress) + [progress[-1]] * 20), \
             patch.object(a.cups, "cancel_job", side_effect=_cancel) as cj, \
             patch.object(a, "_report_processing", return_value=True), \
             patch.object(a, "_bind_attempt", side_effect=lambda *x: rec["bind"].append(x) or (bind.pop(0) if bind else True)), \
             patch.object(a, "_report_progress", side_effect=lambda *x, **k: rec["progress"].append((x, k)) or True), \
             patch.object(a, "_report_complete", side_effect=lambda *x, **k: rec["complete"].append((x, k)) or True), \
             patch.object(a, "_report_failure", side_effect=_fail), \
             patch.object(a, "_create_backend_attempt", return_value=create_attempt):
            a._execute_print_pipeline(order, "JR-1", queue, docs, settings, pages, claim_attempts=claim_attempts)
        rec["print_file"] = pf
        rec["cancel_job"] = cj
        return rec

    def job_status(self, order):
        with db.get_connection() as c:
            return c.execute("SELECT status FROM local_jobs WHERE order_id=?", (order,)).fetchone()["status"]


# ---------------------------------------------------------------------------
# Pre-print failure contract (auto-refund)
# ---------------------------------------------------------------------------
class PrePrintFailureTests(AgentTestCase):
    def assert_pre_print(self, rec, code):
        self.assertEqual(len(rec["fail"]), 1)
        args, kw = rec["fail"][0]
        self.assertIs(kw.get("manual_review"), False)
        self.assertEqual(kw.get("failure_stage"), "pre_print")
        self.assertEqual(kw.get("failure_code"), code)
        reason = args[2]
        self.assertTrue(reason.startswith(f"PRE_PRINT_FAILURE:{code}"), reason)
        low = reason.lower()
        self.assertNotIn("uncertain", low)       # backend would force manual review
        self.assertNotIn("manual_review", low)
        self.assertEqual(args[1], 0)             # pagesPrinted
        self.assertEqual(kw.get("attempt_id"), "ATT-REAL1")

    def test_both_printers_down_is_pre_print(self):
        a = self.make_agent()
        rec = self.run_pipeline(a, ready=lambda k: (False, "paper-out"), order="ORD-DOWN")
        self.assert_pre_print(rec, "printers_unavailable")
        rec["print_file"].assert_not_called()
        self.assertEqual(self.job_status("ORD-DOWN"), "failed")

    def test_colour_job_never_falls_back_to_kyocera(self):
        a = self.make_agent()
        seen = []
        def ready(k):
            seen.append(k)
            return (k == "kyocera", "x")
        rec = self.run_pipeline(a, ready=ready, queue=C_Q, order="ORD-COL",
                                settings={"colorMode": "color", "copies": 1, "pagesPerSheet": 1})
        self.assert_pre_print(rec, "printer_unavailable")
        self.assertEqual(set(seen), {"canon"})
        rec["print_file"].assert_not_called()

    def test_download_failure_is_pre_print(self):
        a = self.make_agent()
        bad = MagicMock(status_code=410, headers={})
        rec = self.run_pipeline(a, dl=bad, order="ORD-DL")
        self.assert_pre_print(rec, "download_failed")
        rec["print_file"].assert_not_called()

    def test_download_network_exception_is_pre_print(self):
        a = self.make_agent()
        import requests
        with patch("agent.cloud_http.get", side_effect=requests.ConnectionError("down")):
            pass
        bad = MagicMock()
        bad.status_code = 200
        bad.headers = {}
        bad.iter_content.side_effect = requests.ConnectionError("reset")
        rec = self.run_pipeline(a, dl=bad, order="ORD-DL2")
        self.assert_pre_print(rec, "download_failed")

    def test_no_backend_attempt_never_prints_under_local_id(self):
        a = self.make_agent()
        rec = self.run_pipeline(a, claim_attempts=[{"attemptId": None, "docId": "D1"}], create_attempt=None,
                                order="ORD-NOATT")
        args, kw = rec["fail"][0]
        self.assertEqual(kw["failure_code"], "attempt_unavailable")
        self.assertIsNone(kw.get("attempt_id"))   # no backend attempt exists to reference
        rec["print_file"].assert_not_called()
        with db.get_connection() as c:
            n = c.execute("SELECT count(*) FROM print_attempts WHERE attempt_id LIKE 'ATT-LOC-%'").fetchone()[0]
        self.assertEqual(n, 0)

    def test_lp_rejection_is_pre_print_but_lp_timeout_is_not(self):
        a = self.make_agent()
        rec = self.run_pipeline(a, print_result=(False, None, "lp: queue does not exist"), order="ORD-REJ")
        self.assert_pre_print(rec, "submit_rejected")

        a2 = self.make_agent()
        rec2 = self.run_pipeline(a2, print_result=(False, "UNKNOWN/RECONCILIATION_REQUIRED", "timed out"), order="ORD-TMO")
        args, kw = rec2["fail"][0]
        self.assertTrue(kw["manual_review"])       # may have printed: never refunded automatically
        self.assertIsNone(kw.get("failure_stage"))
        self.assertEqual(self.job_status("ORD-TMO"), "manual_review")

    def test_reason_helper_strips_review_words(self):
        r = agent_mod.pre_print_reason("download_failed", "Output uncertain, MANUAL_REVIEW needed")
        self.assertNotIn("uncertain", r.lower())
        self.assertNotIn("manual_review", r.lower())


# ---------------------------------------------------------------------------
# Honest progress, N-up, routing, stopped jobs
# ---------------------------------------------------------------------------
class PipelineBehaviourTests(AgentTestCase):
    def test_a_lost_bind_is_sent_again_while_printing(self):
        waiting = {"state": "processing", "impressions_completed": None, "sheets_completed": None}
        rec = self.run_pipeline(self.make_agent(), order="ORD-BIND", bind=[False, False, True],
                                progress=[waiting, waiting, waiting, {"state": "completed", "impressions_completed": 4}])
        self.assertEqual(len(rec["bind"]), 3)
        self.assertEqual(len(rec["complete"]), 1)

    def test_a_bind_still_missing_at_the_end_goes_before_the_completion(self):
        rec = self.run_pipeline(self.make_agent(), order="ORD-BIND2", bind=[False, True])
        self.assertEqual(len(rec["bind"]), 2)
        self.assertEqual(len(rec["complete"]), 1)

    def test_no_impressions_reported_means_no_invented_progress(self):
        a = self.make_agent()
        rec = self.run_pipeline(a, order="ORD-NOP", progress=[
            {"state": "processing", "impressions_completed": None, "sheets_completed": None},
            {"state": "processing", "impressions_completed": None, "sheets_completed": None},
            {"state": "completed", "impressions_completed": None, "sheets_completed": None},
        ])
        # none at all: binding the job already shows the order as printing
        self.assertEqual(rec["progress"], [])
        self.assertEqual(len(rec["complete"]), 1)
        self.assertEqual(rec["complete"][0][0][1], 4)

    def test_complete_requires_cups_completed_state(self):
        a = self.make_agent()
        # job never reaches 'completed' within the monitor window -> must NOT report completion, and
        # (incident PB-2026-00045) must NOT report failure either: it is handed to the reconciler, which
        # flags manual review + cancels only after DEFERRED_MONITOR_DEADLINE_SECONDS.
        with patch.object(agent_mod.time, "time", side_effect=[0, 0, 1, 2, 5000, 5000, 5000, 5000, 5000, 5000, 5000, 5000]):
            rec = self.run_pipeline(a, order="ORD-STUCK", progress=[{"state": "processing", "impressions_completed": None}])
        self.assertEqual(rec["complete"], [])
        self.assertEqual(rec["fail"], [])
        self.assertEqual(self.job_status("ORD-STUCK"), "awaiting_cups")
        rec["cancel_job"].assert_not_called()

    def test_measured_progress_converts_impressions_to_logical_pages(self):
        a = self.make_agent()
        rec = self.run_pipeline(
            a, order="ORD-MEAS", pages=6,
            docs=[{"id": "D1", "pages": 6}],
            settings={"colorMode": "bw", "copies": 1, "pagesPerSheet": 2},
            progress=[
                {"state": "processing", "impressions_completed": 1, "sheets_completed": 1, "source": "pycups"},
                {"state": "completed", "impressions_completed": 3, "sheets_completed": 3},
            ],
        )
        measured = [(x, k) for (x, k) in rec["progress"] if k.get("measured")]
        self.assertEqual(len(measured), 1)
        self.assertEqual(measured[0][0][1], 2)                 # 1 impression x 2-up = 2 logical pages
        self.assertEqual(rec["complete"][0][0][1], 6)

    def test_nup_not_passed_to_cups_when_backend_imposes(self):
        a = self.make_agent()
        rec = self.run_pipeline(a, order="ORD-NUP", settings={"colorMode": "bw", "copies": 1, "pagesPerSheet": 2},
                                docs=[{"id": "D1", "pages": 4}],
                                progress=[{"state": "completed", "impressions_completed": 2}])
        self.assertEqual(rec["print_file"].call_args.kwargs["number_up"], 1)

    def test_nup_applied_if_backend_says_not_imposed(self):
        a = self.make_agent()
        rec = self.run_pipeline(a, order="ORD-NUP0", settings={"colorMode": "bw", "copies": 1, "pagesPerSheet": 2},
                                docs=[{"id": "D1", "pages": 4}], dl=self.dl_response({"X-PrintBar-Imposed": "0"}),
                                progress=[{"state": "completed", "impressions_completed": 2}])
        self.assertEqual(rec["print_file"].call_args.kwargs["number_up"], 2)

    def test_selected_pages_drive_expected_count(self):
        a = self.make_agent()
        rec = self.run_pipeline(a, order="ORD-SEL", pages=3, docs=[{"id": "D1", "pages": 10, "selected": 3}],
                                progress=[{"state": "completed", "impressions_completed": 3}])
        self.assertEqual(rec["complete"][0][0][1], 3)

    def test_bw_falls_back_to_canon_only_before_printing(self):
        a = self.make_agent()
        created = []
        def mk(**kw):
            created.append(kw)
            return {"attemptId": "ATT-CANON-1", "attemptNo": 2}
        with patch.object(a, "_ensure_backend_attempt", side_effect=lambda **kw: mk(**kw)):
            rec = self.run_pipeline(a, order="ORD-FB", ready=lambda k: (k == "canon", "x"),
                                    print_result=(True, "PRINTBAR_CANON-9", None))
        self.assertEqual(rec["print_file"].call_args.kwargs["printer_queue"], C_Q)
        self.assertTrue(created[0]["is_fallback"])
        self.assertEqual(created[0]["supersede_attempt_id"], "ATT-REAL1")

    def test_stopped_job_flagged_then_cancelled(self):
        a = self.make_agent()
        rec = self.run_pipeline(a, order="ORD-STOP", progress=[{"state": "stopped", "impressions_completed": 1}])
        self.assertEqual(rec["calls"], ["flag", "cancel"])       # flag persisted BEFORE cancel
        self.assertEqual(self.job_status("ORD-STOP"), "manual_review")
        self.assertTrue(rec["fail"][0][1]["manual_review"])


# ---------------------------------------------------------------------------
# Recovery
# ---------------------------------------------------------------------------
class RecoveryTests(AgentTestCase):
    def test_all_attempts_completed_but_unacked_is_not_manual_review(self):
        db.record_job_claimed("ORD-R1", "JR", K_Q, 4, "bw", 1, {})
        pk = db.record_print_attempt("ORD-R1", 1, K_Q, attempt_id="ATT-R1", doc_id="D1")
        db.update_print_attempt(pk, cups_job_id="PRINTBAR_KYOCERA-5", cups_state="completed",
                                result="completed", pages_printed=4, ended=True)
        db.update_job_progress("ORD-R1", 4, status="printing")
        with patch.object(agent_mod.PrintBarAgent, "_report_failure") as fail:
            self.make_agent()
            fail.assert_not_called()
        self.assertEqual(self.job_status("ORD-R1"), "completed")

    def test_partially_completed_multidoc_is_manual_review(self):
        db.record_job_claimed("ORD-R2", "JR", K_Q, 8, "bw", 1, {})
        pk = db.record_print_attempt("ORD-R2", 1, K_Q, attempt_id="ATT-R2", doc_id="D1")
        db.update_print_attempt(pk, cups_job_id="PRINTBAR_KYOCERA-6", result="completed", pages_printed=3, ended=True)
        db.update_job_progress("ORD-R2", 3, status="printing")
        with patch.object(agent_mod.PrintBarAgent, "_report_failure") as fail:
            self.make_agent()
            fail.assert_called_once()
        self.assertEqual(self.job_status("ORD-R2"), "manual_review")

    def test_stopped_job_at_startup_is_flagged_then_cancelled(self):
        db.record_job_claimed("ORD-R3", "JR", K_Q, 4, "bw", 1, {})
        pk = db.record_print_attempt("ORD-R3", 1, K_Q, attempt_id="ATT-R3", doc_id="D1")
        db.update_print_attempt(pk, cups_job_id="PRINTBAR_KYOCERA-7")
        db.update_job_progress("ORD-R3", 1, status="printing")
        calls = []
        with patch.object(agent_mod.PrintBarAgent, "_report_failure", side_effect=lambda *a, **k: calls.append("flag")), \
             patch.object(CupsManager, "get_job_progress", return_value={"state": "stopped", "verified": True,
                                                                          "impressions_completed": 1}), \
             patch.object(CupsManager, "cancel_job", side_effect=lambda j: calls.append("cancel") or True):
            self.make_agent()
        self.assertEqual(calls, ["flag", "cancel"])


# ---------------------------------------------------------------------------
# Threading, commands, shutdown
# ---------------------------------------------------------------------------
class ConcurrencyTests(AgentTestCase):
    def test_heartbeat_and_outbox_run_while_a_job_is_printing(self):
        a = self.make_agent()
        a.config_errors = []
        release = threading.Event()
        started = threading.Event()

        def slow_pipeline(*args, **kw):
            started.set()
            release.wait(10)

        with patch.object(a, "_execute_print_pipeline", side_effect=slow_pipeline):
            a._start_job_thread("ORD-T", "JR", K_Q, [], {}, 1, [])
            self.assertTrue(started.wait(2))
            self.assertTrue(a.job_active())
            ok = MagicMock(status_code=200)
            ok.json.return_value = {"paperReady": True}
            with patch("agent.cloud_http.post", return_value=ok) as post, \
                 patch("agent.cloud_http.get", return_value=MagicMock(status_code=200, json=lambda: {"jobs": [{"orderId": "NEW"}]})) as get, \
                 patch.object(a, "_claim_and_execute_job") as claim:
                t0 = time.time()
                a.run_once()
                self.assertLess(time.time() - t0, 3)
                self.assertTrue(post.called)            # heartbeat went out during the print
                claim.assert_not_called()               # no second job claimed while busy
            release.set()
            a._job_thread.join(3)
        self.assertFalse(a.job_active())

    def test_destructive_commands_refused_while_printing(self):
        a = self.make_agent()
        release = threading.Event()
        with patch.object(a, "_execute_print_pipeline", side_effect=lambda *x, **k: release.wait(5)):
            a._start_job_thread("ORD-BUSY", "JR", K_Q, [], {}, 1, [])
            for action in ("clear_stuck_jobs", "restart_agent", "restart_print_service"):
                with patch.object(a, "_acknowledge_command", return_value=True) as ack, \
                     patch.object(a.cups, "clear_stuck_jobs") as clr, patch.object(a.cups, "restart_cups") as rst:
                    a._execute_command({"id": f"C-{action}", "command": action, "printerId": "kyocera_pa3500x"})
                    self.assertEqual(ack.call_args[0][1], "failed")
                    self.assertIn("Refused", ack.call_args[0][2])
                    clr.assert_not_called()
                    rst.assert_not_called()
                self.assertFalse(a._stop_event.is_set())
            release.set()
            a._job_thread.join(3)

    def test_restart_agent_when_idle_requests_clean_exit(self):
        a = self.make_agent()
        with patch.object(a, "_acknowledge_command", return_value=True):
            a._execute_command({"id": "C-R", "command": "restart_agent"})
        self.assertTrue(a._stop_event.is_set())

    def test_drain_flag_blocks_new_claims(self):
        a = self.make_agent()
        a.config_errors = []
        (self.tmp / "drain").write_text("1")
        with patch("agent.cloud_http.get") as get:
            a.poll_and_process_jobs()
            get.assert_not_called()

    def test_degraded_agent_makes_no_cloud_calls(self):
        a = self.make_agent()
        a.config_errors = ["DEVICE_AUTH_SECRET is not set"]
        with patch("agent.cloud_http.post") as post, patch("agent.cloud_http.get") as get:
            a.run_once()
            post.assert_not_called()
            get.assert_not_called()
        state = json.loads((self.tmp / "agent.state.json").read_text())
        self.assertTrue(state["degraded"])

    def test_graceful_shutdown_waits_for_active_job(self):
        a = self.make_agent()
        release = threading.Event()
        with patch.object(a, "_execute_print_pipeline", side_effect=lambda *x, **k: release.wait(5)):
            a._start_job_thread("ORD-SD", "JR", K_Q, [], {}, 1, [])
            threading.Timer(0.3, release.set).start()
            with patch.object(a, "flush_outbox"):
                t0 = time.time()
                a.graceful_shutdown()
            self.assertGreaterEqual(time.time() - t0, 0.25)
            self.assertFalse(a.job_active())


# ---------------------------------------------------------------------------
# Outbox parking and retention
# ---------------------------------------------------------------------------
class OutboxTests(AgentTestCase):
    def _event(self, a, order="ORD-O"):
        payload = {"orderId": order, "attemptId": "ATT-LOC-ABC", "pagesPrinted": 1}
        payload["eventId"] = "evt_" + os.urandom(6).hex()
        payload["_url"] = f"http://localhost:9999/api/device/jobs/{order}"
        payload["_method"] = "PATCH"
        row = db.save_outbox_event("cloud_request", order, payload, "PB-K01", event_id=payload["eventId"])
        return row, payload["eventId"]

    def test_404_events_are_parked_after_n_tries_and_kept(self):
        a = self.make_agent()
        row, eid = self._event(a)
        res = MagicMock(status_code=404, text="Attempt not found")
        with patch("agent.cloud_http.patch", return_value=res):
            for _ in range(agent_mod.OUTBOX_PARK_AFTER):
                self.assertFalse(a._deliver(row, eid, "http://x/api/device/jobs/O", "PATCH", {"eventId": eid}))
        self.assertEqual(db.get_outbox_stats()["parked_events"], 1)
        self.assertEqual(db.get_pending_outbox(due_only=True), [])
        self.assertEqual(len(db.get_parked_outbox()), 1)
        self.assertIn(eid, a._parked_alerted)
        # kept, retried only after an operator requeues it
        self.assertEqual(db.requeue_parked_outbox(eid), 1)
        self.assertEqual(db.get_outbox_stats()["parked_events"], 0)

    def test_server_errors_and_network_failures_are_never_parked(self):
        a = self.make_agent()
        row, eid = self._event(a)
        with patch("agent.cloud_http.patch", return_value=MagicMock(status_code=503, text="down")):
            for _ in range(12):
                a._deliver(row, eid, "http://x/y", "PATCH", {"eventId": eid})
        import requests
        with patch("agent.cloud_http.patch", side_effect=requests.ConnectionError("x")):
            for _ in range(12):
                a._deliver(row, eid, "http://x/y", "PATCH", {"eventId": eid})
        self.assertEqual(db.get_outbox_stats()["parked_events"], 0)
        self.assertEqual(db.get_outbox_stats()["pending_events"], 1)

    def test_401_is_never_parked(self):
        a = self.make_agent()
        row, eid = self._event(a)
        with patch("agent.cloud_http.patch", return_value=MagicMock(status_code=401, text="no")):
            for _ in range(10):
                a._deliver(row, eid, "http://x/y", "PATCH", {"eventId": eid})
        self.assertEqual(db.get_outbox_stats()["parked_events"], 0)

    def test_acknowledged_event_is_synced(self):
        a = self.make_agent()
        row, eid = self._event(a)
        res = MagicMock(status_code=200, content=b"{}")
        res.json.return_value = {"acknowledged": True, "eventId": eid}
        with patch("agent.cloud_http.patch", return_value=res):
            self.assertTrue(a._deliver(row, eid, "http://x/y", "PATCH", {"eventId": eid}))
        self.assertEqual(db.get_outbox_stats()["pending_events"], 0)

    def test_failure_report_omits_local_attempt_ids(self):
        a = self.make_agent()
        with patch.object(a, "_cloud_request", return_value=True) as cr:
            a._report_failure("ORD-X", 0, "r", attempt_id="ATT-LOC-123", manual_review=True)
            self.assertNotIn("attemptId", cr.call_args[0][1])
            a._report_failure("ORD-X", 0, "r", attempt_id="ATT-REAL", manual_review=False,
                              failure_stage="pre_print", failure_code="download_failed")
            payload = cr.call_args[0][1]
            self.assertEqual(payload["attemptId"], "ATT-REAL")
            self.assertEqual(payload["failureStage"], "pre_print")
            self.assertFalse(payload["manualReview"])


class RetentionTests(AgentTestCase):
    def test_prune_never_deletes_unsynced_or_active_data(self):
        for oid, status in (("OLD-DONE", "completed"), ("OLD-UNSYNCED", "completed"),
                            ("OLD-ACTIVE", "printing"), ("NEW-DONE", "completed")):
            db.record_job_claimed(oid, "JR", K_Q, 1, "bw", 1, {})
            db.record_print_attempt(oid, 1, K_Q, attempt_id="ATT-" + oid)
            with db.get_connection() as c:
                age = "-90 days" if oid.startswith("OLD") else "-1 days"
                c.execute("UPDATE local_jobs SET status=?, updated_at=datetime('now', ?) WHERE order_id=?", (status, age, oid))
                c.commit()
        # an unsynced event keeps OLD-UNSYNCED; an old synced one is deleted
        keep = db.save_outbox_event("cloud_request", "OLD-UNSYNCED", {"orderId": "OLD-UNSYNCED"}, "PB-K01", event_id="evt_keep00000")
        gone = db.save_outbox_event("cloud_request", "OLD-DONE", {"orderId": "OLD-DONE"}, "PB-K01", event_id="evt_gone00000")
        db.mark_outbox_synced(gone)
        with db.get_connection() as c:
            c.execute("UPDATE outbox_events SET synced_at=datetime('now','-90 days') WHERE id=?", (gone,))
            c.commit()
        for i in range(12):
            db.record_printer_state("kyocera", "ready", "monitor", {})
        counts = db.prune_history(30)
        with db.get_connection() as c:
            jobs = {r[0] for r in c.execute("SELECT order_id FROM local_jobs")}
            atts = {r[0] for r in c.execute("SELECT order_id FROM print_attempts")}
            events = {r[0] for r in c.execute("SELECT event_id FROM outbox_events")}
        self.assertEqual(jobs, {"OLD-UNSYNCED", "OLD-ACTIVE", "NEW-DONE"})
        self.assertEqual(atts, jobs)                     # attempts deleted with (and before) their jobs
        self.assertIn("evt_keep00000", events)
        self.assertNotIn("evt_gone00000", events)
        self.assertEqual(counts["local_jobs"], 1)

    def test_printer_state_history_is_capped_and_only_written_on_change(self):
        a = self.make_agent()
        for _ in range(5):
            a._record_state_change("kyocera", {"state": "ready"})
        a._record_state_change("kyocera", {"state": "offline"})
        with db.get_connection() as c:
            n = c.execute("SELECT count(*) FROM printer_state_history").fetchone()[0]
        self.assertEqual(n, 2)


class SweepTests(AgentTestCase):
    def test_startup_sweep_removes_leftover_job_folders(self):
        leftover = self.tmp / "jobs" / "deadbeef"
        leftover.mkdir()
        (leftover / "D1.pdf").write_bytes(b"customer data" * 100)
        (self.tmp / "jobs" / "stray.pdf").write_bytes(b"x")
        a = self.make_agent()
        self.assertEqual(list((self.tmp / "jobs").iterdir()), [])

    def test_secure_delete_removes_file(self):
        a = self.make_agent()
        f = self.tmp / "x.pdf"
        f.write_bytes(b"A" * 3000000)
        a._secure_delete_file(str(f))
        self.assertFalse(f.exists())

    def test_pipeline_leaves_no_files_behind(self):
        a = self.make_agent()
        self.run_pipeline(a, order="ORD-CLEAN")
        self.assertEqual(list((self.tmp / "jobs").iterdir()), [])


# ---------------------------------------------------------------------------
# Printer detection
# ---------------------------------------------------------------------------
class PrinterStateTests(unittest.TestCase):
    def mon(self):
        return pm.PrinterMonitor(kyocera_ip="10.0.0.5", canon_ip="10.0.0.6", kyocera_queue=K_Q, canon_queue=C_Q)

    def status(self, cups=None, tcp=True, ipp=None, ip="10.0.0.5", usb=None):
        m = self.mon()
        cups = cups if cups is not None else {"state": "idle", "reason": "", "device_uri": "ipp://10.0.0.5/ipp/print"}
        with patch.object(m, "_check_cups_queue", return_value=cups), \
             patch.object(m, "_check_tcp", return_value=tcp), \
             patch.object(m, "_check_ipp_status", return_value=ipp or {"success": False}), \
             patch.object(m, "_check_snmp", return_value={"supported": False}), \
             patch.object(m, "_check_usb", return_value=usb):
            return m, m.get_unified_status("kyocera", ip, K_Q)

    def test_ready_only_with_ipp_proof(self):
        _, st = self.status(ipp={"success": True, "printer_state": 3, "printer_state_reasons": "none", "method": "ipptool"})
        self.assertEqual(st["state"], pm.STATE_READY)
        self.assertEqual(st["methods"]["ipp"], "ipptool")

    def test_queue_alone_is_never_ready(self):
        _, st = self.status(ipp={"success": False})
        self.assertEqual(st["state"], pm.STATE_ONLINE)

    def test_printing(self):
        _, st = self.status(cups={"state": "processing", "reason": "", "device_uri": ""},
                            ipp={"success": True, "printer_state": 4, "printer_state_reasons": "none"})
        self.assertEqual(st["state"], pm.STATE_PRINTING)

    def test_paper_out_low_paper_jam(self):
        _, st = self.status(ipp={"success": True, "printer_state": 3, "printer_state_reasons": "media-empty-error"})
        self.assertEqual(st["state"], pm.STATE_PAPER_OUT)
        _, st = self.status(ipp={"success": True, "printer_state": 3, "printer_state_reasons": "media-low-warning"})
        self.assertEqual(st["state"], pm.STATE_LOW_PAPER)
        _, st = self.status(ipp={"success": True, "printer_state": 5, "printer_state_reasons": "media-jam-error"})
        self.assertEqual(st["state"], pm.STATE_PAPER_JAM)

    def test_informational_report_reasons_do_not_block(self):
        _, st = self.status(ipp={"success": True, "printer_state": 3,
                                 "printer_state_reasons": "toner-low-report, media-empty-report"})
        self.assertEqual(st["state"], pm.STATE_READY)

    def test_stopped_printer_is_error(self):
        _, st = self.status(ipp={"success": True, "printer_state": 5, "printer_state_reasons": "none"})
        self.assertEqual(st["state"], pm.STATE_ERROR)

    def test_offline_when_unreachable(self):
        _, st = self.status(tcp=False)
        self.assertEqual(st["state"], pm.STATE_OFFLINE)

    def test_unavailable_when_queue_missing_disabled_or_not_accepting(self):
        for cups in ({"state": "missing"}, {"state": "disabled", "reason": "paused"}, {"state": "not_accepting"}):
            _, st = self.status(cups=cups)
            self.assertEqual(st["state"], pm.STATE_UNAVAILABLE, cups)

    def test_printer_reporting_not_accepting_is_unavailable(self):
        _, st = self.status(ipp={"success": True, "printer_state": 3, "printer_state_reasons": "none",
                                 "accepting_jobs": False})
        self.assertEqual(st["state"], pm.STATE_UNAVAILABLE)

    def test_unknown_without_cups_client(self):
        _, st = self.status(cups={"state": None, "reason": "lpstat missing"})
        self.assertEqual(st["state"], pm.STATE_UNKNOWN)

    def test_host_taken_from_cups_device_uri_when_ip_not_configured(self):
        m = self.mon()
        seen = []
        with patch.object(m, "_check_cups_queue", return_value={"state": "idle", "device_uri": "ipp://192.0.2.77:631/ipp/print"}), \
             patch.object(m, "_check_tcp", side_effect=lambda h, p, *a, **k: seen.append(h) or False):
            st = m.get_unified_status("kyocera", "", K_Q)
        self.assertEqual(set(seen), {"192.0.2.77"})
        self.assertEqual(st["state"], pm.STATE_OFFLINE)

    def test_usb_queue_present_but_status_unreadable_is_online(self):
        m, st = self.status(cups={"state": "idle", "device_uri": "usb://Kyocera/ECOSYS"}, ip="", usb=True)
        self.assertEqual(st["state"], pm.STATE_ONLINE)
        self.assertTrue(st["methods"]["usb"])
        _, st = self.status(cups={"state": "idle", "device_uri": "usb://Kyocera/ECOSYS"}, ip="", usb=False)
        self.assertEqual(st["state"], pm.STATE_OFFLINE)

    def test_measured_and_estimated_paper_are_separate(self):
        ipp = {"success": True, "printer_state": 3, "printer_state_reasons": "none",
               "input_trays": [{"name": "t1", "sheets": 120, "capacity": 250}, {"name": "b", "sheets": None, "capacity": 100}]}
        _, st = self.status(ipp=ipp)
        self.assertEqual(st["paper"]["measured"]["sheets"], 120)
        self.assertIsNone(st["paper"]["estimated"])          # the monitor never estimates
        _, st2 = self.status(ipp={"success": True, "printer_state": 3, "printer_state_reasons": "none"})
        self.assertIsNone(st2["paper"]["measured"])          # not reported -> None, never 0 or 250

    def test_is_printer_ready_matrix(self):
        m = self.mon()
        for state, expected in ((pm.STATE_READY, True), (pm.STATE_PRINTING, True), (pm.STATE_LOW_PAPER, True),
                                (pm.STATE_ONLINE, False), (pm.STATE_OFFLINE, False), (pm.STATE_PAPER_OUT, False),
                                (pm.STATE_UNAVAILABLE, False), (pm.STATE_UNKNOWN, False)):
            with patch.object(m, "get_unified_status", return_value={"state": state, "cups_state": "idle", "reason": ""}):
                self.assertEqual(m.is_printer_ready("kyocera")[0], expected, state)

    def test_agent_payload_state_mapping_matches_backend_vocabulary(self):
        for state, mapped in ((pm.STATE_READY, "idle"), (pm.STATE_LOW_PAPER, "idle"), (pm.STATE_PRINTING, "printing"),
                              (pm.STATE_OFFLINE, "offline"), (pm.STATE_UNAVAILABLE, "offline"),
                              (pm.STATE_PAPER_OUT, "error"), (pm.STATE_PAPER_JAM, "error"), (pm.STATE_ONLINE, "error")):
            self.assertEqual(agent_mod._admin_state(state), mapped)
            self.assertIn(mapped, ("idle", "printing", "error", "offline"))


class HeartbeatPayloadTests(AgentTestCase):
    def test_measured_paper_only_in_paperRemaining_and_estimate_separate(self):
        a = self.make_agent()
        a.config_errors = []
        states = {
            "kyocera": {"state": "ready", "paper": {"measured": {"sheets": 77}}, "toner_pct": 40},
            "canon": {"state": "offline", "paper": {"measured": None}, "reason": "unreachable"},
        }
        sent = []
        ok = MagicMock(status_code=200)
        ok.json.return_value = {"kyoceraPaper": 200, "canonPaper": 100}
        with patch.object(a, "_get_printer_states", return_value=states), \
             patch("agent.cloud_http.post", side_effect=lambda url, data=None, **k: sent.append((url, json.loads(data))) or ok):
            a.send_heartbeat()
        admin = [p for (u, p) in sent if u.endswith("/api/agent/heartbeat")][0]
        k, c = admin["printers"]
        self.assertEqual(k["paperRemaining"], 77)
        self.assertEqual(k["paperSource"], "measured")
        self.assertIsNone(c["paperRemaining"])                # estimate must never be sent as telemetry
        self.assertEqual(c["paperSource"], "estimated-only")
        self.assertEqual(c["paperEstimated"], 250)            # estimate sent in its own field (value before the reply)
        self.assertEqual(c["state"], "offline")
        device = [p for (u, p) in sent if u.endswith("/api/device/heartbeat")][0]
        self.assertTrue(device["kyoceraReady"])
        self.assertFalse(device["canonReady"])
        self.assertIsNone(device["tonerOk"])


# ---------------------------------------------------------------------------
# ipptool / IPP parsing, job progress sources
# ---------------------------------------------------------------------------
PRINTER_DUMP = """Get-Printer-Attributes:
    attributes-charset (charset) = utf-8
    printer-state (enum) = idle
    printer-state-reasons (keyword) = media-low-warning,toner-low-report
    printer-is-accepting-jobs (boolean) = true
    printer-make-and-model (text) = Kyocera ECOSYS PA3500x
    printer-input-tray (octetString) = type=sheetFeedAuto;maxcapacity=250;level=120;status=0;name=tray-1;,type=sheetFeedManual;maxcapacity=100;level=-2;status=0;name=bypass;
    marker-levels (integer) = 80,15
    marker-names (name) = Black Toner,Waste Toner
"""

JOB_DUMP = """Get-Job-Attributes:
    job-state (enum) = processing
    job-impressions-completed (integer) = 3
    job-media-sheets-completed (integer) = 2
"""


class IppQueryTests(unittest.TestCase):
    def run_result(self, stdout, rc=0):
        return MagicMock(returncode=rc, stdout=stdout, stderr="")

    def test_parse_printer_attributes_from_ipptool(self):
        with patch.object(ipp_query, "ipptool_path", return_value="/usr/bin/ipptool"), \
             patch.object(ipp_query.subprocess, "run", return_value=self.run_result(PRINTER_DUMP)):
            info = ipp_query.printer_attributes_ipptool("ipp://10.0.0.5/ipp/print")
        self.assertEqual(info["printer_state"], 3)
        self.assertIn("media-low-warning", info["printer_state_reasons"])
        self.assertTrue(info["accepting_jobs"])
        self.assertEqual(info["markers"], {"Black Toner": 80, "Waste Toner": 15})
        self.assertEqual(info["input_trays"][0]["sheets"], 120)
        self.assertEqual(info["input_trays"][0]["capacity"], 250)
        self.assertIsNone(info["input_trays"][1]["sheets"])      # level=-2 => unknown, not 0

    def test_ipptool_missing_returns_none(self):
        with patch.object(ipp_query, "ipptool_path", return_value=None):
            self.assertIsNone(ipp_query.printer_attributes_ipptool("ipp://x/ipp/print"))
            self.assertIsNone(ipp_query.job_attributes_ipptool("PRINTBAR_KYOCERA-3"))

    def test_job_attributes_via_ipptool(self):
        with patch.object(ipp_query, "ipptool_path", return_value="/usr/bin/ipptool"), \
             patch.object(ipp_query.subprocess, "run", return_value=self.run_result(JOB_DUMP)) as run:
            info = ipp_query.job_attributes_ipptool("PRINTBAR_KYOCERA-42")
        self.assertEqual(info["state"], "processing")
        self.assertEqual(info["impressions_completed"], 3)
        self.assertEqual(info["sheets_completed"], 2)
        self.assertIn("ipp://localhost:631/jobs/42", run.call_args[0][0])

    def test_job_without_impression_counter_reports_none(self):
        dump = "Get-Job-Attributes:\n    job-state (enum) = processing\n"
        with patch.object(ipp_query, "ipptool_path", return_value="/usr/bin/ipptool"), \
             patch.object(ipp_query.subprocess, "run", return_value=self.run_result(dump)):
            info = ipp_query.job_attributes_ipptool("PRINTBAR_KYOCERA-42")
        self.assertIsNone(info["impressions_completed"])

    def test_job_number_parsing(self):
        self.assertEqual(ipp_query._job_number("PRINTBAR_KYOCERA-42"), 42)
        self.assertEqual(ipp_query._job_number("7"), 7)
        self.assertIsNone(ipp_query._job_number("UNKNOWN/RECONCILIATION_REQUIRED"))

    def test_pycups_job_attributes_when_module_present(self):
        fake_cups = MagicMock()
        conn = fake_cups.Connection.return_value
        conn.getJobAttributes.return_value = {"job-state": 5, "job-impressions-completed": 1}
        with patch.dict(sys.modules, {"cups": fake_cups}):
            info = ipp_query.job_attributes_pycups("PRINTBAR_KYOCERA-9")
        self.assertEqual(info["state"], "processing")
        self.assertEqual(info["impressions_completed"], 1)
        self.assertIsNone(info["sheets_completed"])

    def test_get_job_progress_unavailable_counters_are_none_not_zero(self):
        cups = CupsManager()
        lpstat = MagicMock(returncode=0, stdout="PRINTBAR_KYOCERA-5 root 1024 Mon\n  Status: processing\n", stderr="")
        with patch.object(ipp_query, "job_attributes_pycups", return_value=None), \
             patch.object(ipp_query, "job_attributes_ipptool", return_value=None), \
             patch("cups_manager.subprocess.run", return_value=lpstat):
            prog = cups.get_job_progress("PRINTBAR_KYOCERA-5")
        self.assertIsNone(prog["impressions_completed"])
        self.assertFalse(prog["progress_available"])
        self.assertEqual(prog["state"], "processing")
        self.assertEqual(prog["source"], "lpstat")

    def test_get_job_progress_prefers_pycups_then_ipptool(self):
        cups = CupsManager()
        good = {"state": "processing", "state_code": 5, "impressions_completed": 2, "sheets_completed": 1, "method": "ipptool"}
        with patch.object(ipp_query, "job_attributes_pycups", return_value=None), \
             patch.object(ipp_query, "job_attributes_ipptool", return_value=good), \
             patch("cups_manager.subprocess.run") as run:
            prog = cups.get_job_progress("PRINTBAR_KYOCERA-5")
            run.assert_not_called()
        self.assertTrue(prog["progress_available"])
        self.assertEqual(prog["impressions_completed"], 2)
        self.assertEqual(prog["source"], "ipptool")


class CupsQueueAliasTests(unittest.TestCase):
    def test_resolves_legacy_lowercase_queue_when_canonical_missing(self):
        cups = CupsManager()
        lpstat_v = MagicMock(returncode=0, stdout="device for printbar-kyocera: ipp://10.0.0.5/ipp/print\n")
        with patch("cups_manager.subprocess.run", return_value=lpstat_v):
            self.assertEqual(cups.resolve_queue("PRINTBAR_KYOCERA"), "printbar-kyocera")

    def test_prefers_canonical_when_present(self):
        cups = CupsManager()
        out = "device for printbar-kyocera: ipp://a\ndevice for PRINTBAR_KYOCERA: ipp://a\n"
        with patch("cups_manager.subprocess.run", return_value=MagicMock(returncode=0, stdout=out)):
            self.assertEqual(cups.resolve_queue("PRINTBAR_KYOCERA"), "PRINTBAR_KYOCERA")

    def test_lp_timeout_is_uncertain_never_plain_failure(self):
        import subprocess as sp
        cups = CupsManager()
        f = Path(tempfile.mkdtemp()) / "a.pdf"
        f.write_bytes(b"%PDF")
        with patch.object(cups, "resolve_queue", return_value=K_Q), \
             patch("cups_manager.subprocess.run", side_effect=sp.TimeoutExpired("lp", 15)):
            ok, job, err = cups.print_file(str(f), K_Q)
        self.assertFalse(ok)
        self.assertEqual(job, "UNKNOWN/RECONCILIATION_REQUIRED")


# ---------------------------------------------------------------------------
# sd_notify and version
# ---------------------------------------------------------------------------
class SdNotifyTests(unittest.TestCase):
    def test_noop_without_notify_socket(self):
        with patch.dict(os.environ, {}, clear=False):
            os.environ.pop("NOTIFY_SOCKET", None)
            self.assertFalse(sdnotify.watchdog())
            self.assertFalse(sdnotify.ready())

    @unittest.skipUnless(hasattr(socket, "AF_UNIX"), "no AF_UNIX on this platform")
    def test_abstract_socket_prefix_and_payload(self):
        sock = MagicMock()
        with patch.dict(os.environ, {"NOTIFY_SOCKET": "@/org/freedesktop/systemd1/notify/abc"}), \
             patch("sdnotify.socket.socket", return_value=sock):
            self.assertTrue(sdnotify.ready("up"))
        sock.connect.assert_called_once_with("\0/org/freedesktop/systemd1/notify/abc")
        sock.sendall.assert_called_once_with(b"READY=1\nSTATUS=up")

    @unittest.skipUnless(hasattr(socket, "AF_UNIX"), "no AF_UNIX on this platform")
    def test_filesystem_socket_and_watchdog(self):
        sock = MagicMock()
        with patch.dict(os.environ, {"NOTIFY_SOCKET": "/run/systemd/notify"}), \
             patch("sdnotify.socket.socket", return_value=sock):
            sdnotify.watchdog()
        sock.connect.assert_called_once_with("/run/systemd/notify")
        sock.sendall.assert_called_once_with(b"WATCHDOG=1")

    def test_watchdog_interval_is_half_of_usec(self):
        with patch.dict(os.environ, {"WATCHDOG_USEC": "120000000"}):
            self.assertEqual(sdnotify.watchdog_interval_seconds(), 60.0)
        with patch.dict(os.environ, {"WATCHDOG_USEC": ""}):
            self.assertEqual(sdnotify.watchdog_interval_seconds(), 0.0)


class VersionTests(unittest.TestCase):
    def test_single_version_file_feeds_agent(self):
        text = (Path(AGENT_DIR) / "VERSION").read_text().strip()
        self.assertRegex(text, r"^\d+\.\d+\.\d+$")
        self.assertEqual(version.get_version(), text)
        self.assertEqual(agent_mod.AGENT_VERSION, text)


if __name__ == "__main__":
    unittest.main()
