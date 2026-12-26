"""
How fast a print starts once the PIN is accepted: the open "any job for me?" request, the printer check and downloads
side by side, and connections that stay open. HTTP and CUPS are mocked: timing on a real Pi is not proven here.
"""
import os
import threading
import time
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from unittest.mock import MagicMock, patch

from test_hardening import C_Q, K_Q, AgentTestCase

import agent as agent_mod
import cloud_http


def answer(jobs=(), long_poll=True):
    r = MagicMock(status_code=200)
    r.json.return_value = {"jobs": [{"orderId": j} for j in jobs], **({"longPoll": True} if long_poll else {})}
    return r


class JobAnnouncementTests(AgentTestCase):
    def waiting(self, get):
        a = self.make_agent()
        a.config_errors = []
        p = patch("agent.cloud_http.get", side_effect=get)
        p.start()
        self.addCleanup(p.stop)
        t = threading.Thread(target=a._job_wait_loop, daemon=True)
        self.addCleanup(t.join, 3)
        self.addCleanup(a._stop_event.set)
        t.start()
        return a

    def test_announced_order_wakes_the_main_loop_and_is_claimed_without_another_poll(self):
        urls = []

        def get(url, **kw):
            urls.append(url)
            return answer(["PB-1"])

        a = self.waiting(get)
        self.assertTrue(a._wake.wait(2))
        self.assertTrue(urls[0].endswith(f"/api/device/jobs?wait={agent_mod.JOB_WAIT_SECONDS}"))
        with patch.object(a, "_claim_and_execute_job") as claim:
            a.poll_and_process_jobs()
        claim.assert_called_once_with("PB-1")

    def test_an_order_that_cannot_be_claimed_does_not_cause_a_request_storm(self):
        calls = []
        a = self.waiting(lambda url, **kw: calls.append(url) or answer(["PB-1"]))
        with patch.object(a, "_claim_and_execute_job"):
            end = time.time() + 2
            while time.time() < end:
                a.poll_and_process_jobs()
                time.sleep(0.02)
        self.assertLessEqual(len(calls), 3)

    def test_older_server_without_waiting_keeps_the_ordinary_poll(self):
        calls = []
        a = self.waiting(lambda url, **kw: calls.append(url) or answer(long_poll=False))
        time.sleep(0.4)
        self.assertEqual(len(calls), 1, "no spinning on a server that answers at once")
        a.poll_and_process_jobs()
        self.assertTrue(calls[-1].endswith("/api/device/jobs"))
        self.assertEqual(len(calls), 2)

    def test_main_loop_does_not_poll_while_waiting_works(self):
        a = self.make_agent()
        a.config_errors = []
        a._long_poll_ok_until = time.time() + 5
        with patch("agent.cloud_http.get") as get:
            a.poll_and_process_jobs()
            get.assert_not_called()
            a._long_poll_ok_until = 0
            get.return_value = answer()
            a.poll_and_process_jobs()
            get.assert_called_once()

    def test_no_request_is_opened_while_jobs_may_not_be_taken(self):
        for block in ("maintenance", "drain", "paper"):
            with self.subTest(block):
                a = self.make_agent()
                a.config_errors = []
                if block == "maintenance":
                    a.maintenance_mode = True
                elif block == "drain":
                    (self.tmp / "drain").write_text("1")
                else:
                    a.kyocera_paper = a.canon_paper = 0
                a._announced_order = "PB-1"
                with patch.object(a, "_claim_and_execute_job") as claim:
                    a.poll_and_process_jobs()
                claim.assert_not_called()
                with patch("agent.cloud_http.get") as get:
                    t = threading.Thread(target=a._job_wait_loop, daemon=True)
                    t.start()
                    time.sleep(0.1)
                    a._stop_event.set()
                    t.join(3)
                get.assert_not_called()
                (self.tmp / "drain").unlink(missing_ok=True)


class SideBySideTests(AgentTestCase):
    DOCS = [{"id": "D1", "pages": 1}, {"id": "D2", "pages": 1}]

    def test_printer_check_and_all_downloads_overlap(self):
        a = self.make_agent()
        together = threading.Barrier(3, timeout=5)  # printer check + two downloads: passes only if all are running

        def ready(key):
            if key == "canon":  # asked too, but not waited for
                return False, "x"
            together.wait()
            return True, "ready"

        def download(_order, doc, job_dir):
            together.wait()
            return doc["id"], str(job_dir / doc["id"]), 1, True

        with patch.object(a, "_download_document", side_effect=download):
            rec = self.run_pipeline(a, docs=self.DOCS, ready=ready)
        self.assertFalse(together.broken)
        self.assertTrue(rec["print_file"].call_args_list[0].kwargs["file_path"].endswith("/D1"), "files keep their order")

    def test_nothing_prints_when_one_of_two_files_fails_and_no_file_is_left_behind(self):
        a = self.make_agent()

        def download(_order, doc, job_dir):
            if doc["id"] == "D2":
                raise agent_mod.PrePrintError("download_failed", "HTTP 410")
            time.sleep(0.2)  # still being written when the other one fails
            (job_dir / "D1.pdf").write_bytes(b"customer document")
            return "D1", str(job_dir / "D1.pdf"), 1, True

        with patch.object(a, "_download_document", side_effect=download):
            rec = self.run_pipeline(a, order="ORD-2F", docs=self.DOCS)
        rec["print_file"].assert_not_called()
        self.assertEqual(rec["fail"][0][1]["failure_code"], "download_failed")
        self.assertIs(rec["fail"][0][1]["manual_review"], False)
        self.assertEqual(list((self.tmp / "jobs").iterdir()), [])


class CanonReportTests(AgentTestCase):
    def test_canon_prints_are_reported_as_canon(self):
        # They were reported as Kyocera, so the cloud refused every update and the order never completed.
        a = self.make_agent()
        sent = []
        with patch.object(a, "_cloud_request", side_effect=lambda path, payload, method="POST": sent.append(payload) or True):
            for name in (C_Q, "canon_gx6170"):
                a._bind_attempt("O", "ATT-1", a._canonical_printer(name), "PRINTBAR_CANON-1")
                a._report_progress("O", 0, attempt_id="ATT-1", printer=a._canonical_printer(name), cups_job_id="PRINTBAR_CANON-1")
                a._report_complete("O", 1, "PRINTBAR_CANON-1", attempt_id="ATT-1", printer=a._canonical_printer(name))
        self.assertEqual({p["printer"] for p in sent}, {"canon_gx6170"})
        self.assertEqual(a._canonical_printer(K_Q), "kyocera_pa3500x")


class RoutingSpeedTests(AgentTestCase):
    def route(self, a, answers):
        with patch.object(a.monitor, "is_printer_ready", side_effect=lambda k: answers[k]()):
            t = time.monotonic()
            return a._route_printer("bw", K_Q), time.monotonic() - t

    @staticmethod
    def after(seconds, ready):
        return lambda: (time.sleep(seconds), (ready, "x"))[1]

    def test_ready_kyocera_does_not_wait_for_a_slow_canon(self):
        got, took = self.route(self.make_agent(), {"kyocera": self.after(0, True), "canon": self.after(1.5, False)})
        self.assertEqual(got, (K_Q, False))
        self.assertLess(took, 1)

    def test_kyocera_known_down_goes_straight_to_canon(self):
        a = self.make_agent()
        a._status_snapshot = {"kyocera": {"state": "offline"}, "canon": {"state": "ready"}}
        got, took = self.route(a, {"kyocera": self.after(1.5, False), "canon": self.after(0, True)})
        self.assertEqual(got, (C_Q, True))
        self.assertLess(took, 1)

    def test_stale_bad_news_about_kyocera_is_rechecked_before_giving_up(self):
        a = self.make_agent()
        a._status_snapshot = {"kyocera": {"state": "offline"}}
        got, _ = self.route(a, {"kyocera": self.after(0, True), "canon": self.after(0, False)})
        self.assertEqual(got, (K_Q, False))


class KeepAliveTests(unittest.TestCase):
    def test_calls_share_one_connection(self):
        peers = set()

        class H(BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"

            def do_GET(self):
                peers.add(self.client_address)
                self.send_response(200)
                self.send_header("Content-Length", "2")
                self.end_headers()
                self.wfile.write(b"ok")

            def log_message(self, *args):
                pass

        srv = ThreadingHTTPServer(("127.0.0.1", 0), H)
        threading.Thread(target=srv.serve_forever, daemon=True).start()
        try:
            for _ in range(4):
                self.assertEqual(cloud_http.get(f"http://127.0.0.1:{srv.server_port}/", timeout=5).text, "ok")
        finally:
            srv.shutdown()
            srv.server_close()
        self.assertEqual(len(peers), 1)


if __name__ == "__main__":
    unittest.main()


class ControlBoardTests(AgentTestCase):
    """The flap opens before anything is printed and may close only when the printer is done."""

    def record(self, a):
        calls = []
        a.board = MagicMock()
        a.board.snapshot.return_value = None
        a.board.begin.side_effect = lambda p, for_s=None: calls.append(f"begin {p}")
        a.board.wait_ready.side_effect = lambda: calls.append("wait")
        a.board.end.side_effect = lambda: calls.append("end")
        return calls

    def test_flap_opens_before_the_print(self):
        for ready, printer in ((lambda k: (True, "ready"), "kyocera"), (lambda k: (k == "canon", "x"), "canon")):
            a = self.make_agent()
            calls = self.record(a)
            a.board.wait_ready.side_effect = lambda a=a: calls.append(f"wait, printed={a.cups.print_file.called}")
            with patch.object(a, "_ensure_backend_attempt", return_value={"attemptId": "ATT-2", "attemptNo": 2}):
                rec = self.run_pipeline(a, order=f"ORD-{printer}", ready=ready, print_result=(True, f"JOB-{printer}", None))
            self.assertEqual(calls, [f"begin {printer}", "wait, printed=False", "end"])
            rec["print_file"].assert_called_once()

    def test_the_print_ends_after_the_last_file_and_before_the_final_report(self):
        a = self.make_agent()
        calls = self.record(a)
        with patch.object(a, "_ensure_backend_attempt", side_effect=lambda **k: {"attemptId": f"ATT-{k['doc_id']}", "attemptNo": 2}), \
                patch("agent.update_print_attempt", side_effect=lambda *x, **k: calls.append("done") if k.get("result") == "completed" else None):
            self.run_pipeline(a, docs=[{"id": "D1", "pages": 1}, {"id": "D2", "pages": 1}])
        self.assertEqual(calls, ["begin kyocera", "wait", "done", "end", "done"])

    def test_who_moves_the_flap(self):
        on_pi = {"FLAP_ENABLED": "true", "FLAP_CLOSED_NS": "1300000", "FLAP_OPEN_NS": "2000000"}
        with patch.dict(os.environ, on_pi), patch("pi_flap.PiFlap.start"):
            self.assertIsInstance(self.make_agent().board, agent_mod.PiFlap)
        with patch.dict(os.environ, {**on_pi, "BOARD_ENABLED": "true"}), patch("board_link.BoardLink.start"):
            self.assertIsInstance(self.make_agent().board, agent_mod.BoardLink)
        self.assertIsInstance(self.make_agent().board, agent_mod.BoardLink)

    def test_flap_closes_only_when_no_print_is_unfinished(self):
        a = self.make_agent()
        calls = self.record(a)
        with patch("agent.get_deferred_attempts", return_value=[{"printer_queue": K_Q}]):
            a._sync_board()
        with patch("agent.get_deferred_attempts", return_value=[]):
            a._sync_board()
        self.assertEqual(calls, ["begin kyocera", "end"])
