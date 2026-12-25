"""
Agent-level tests for: fan integration + heartbeat `thermal` contract, per-order outbox FIFO,
recovery re-bind, command override, backoff jitter. unittest style (no pytest needed).

Run:  cd raspberry-pi-agent/tests && python -m unittest test_lane_a_agent
All network, CUPS and GPIO access is mocked: this proves logic only, not hardware or backend behaviour.
"""
import json
import os
import sys
import unittest
from unittest.mock import MagicMock, patch

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

import test_hardening as th  # noqa: E402  (sets env + imports agent/db)

agent_mod = th.agent_mod
db = th.db
K_Q = th.K_Q

THERMAL_KEYS = {"cpuTempC", "cabinetTempC", "tempSource", "fanState", "controlMode", "lastTransitionAt", "lastTransitionReason",
                "activeJob", "fault", "telemetryAt"}


def ack_post(url, data=None, headers=None, timeout=None):
    """Fake backend: acknowledges every event with its eventId."""
    body = json.loads(data.decode("utf-8")) if data else {}
    r = MagicMock(status_code=200, content=b"{}", text="{}")
    r.json.return_value = {"ok": True, "acknowledged": True, "eventId": body.get("eventId")}
    return r


class FanAgent(th.AgentTestCase):
    def make_fan_agent(self, **env):
        base = {"FAN_CONTROL_ENABLED": "true", "FAN_GPIO_BACKEND": "fake", "PRODUCTION_MODE": "false"}
        base.update(env)
        with patch.dict(os.environ, base):
            a = self.make_agent()
        self.addCleanup(a.thermal.shutdown)
        return a


class HeartbeatThermalTests(FanAgent):
    def _heartbeat_payloads(self, a):
        sent = {}

        def post(url, data=None, headers=None, timeout=None):
            sent[url.rsplit("/api/", 1)[1]] = json.loads(data.decode("utf-8"))
            return MagicMock(status_code=500, text="")

        a.last_heartbeat_time = 0.0
        with patch("agent.cloud_http.post", side_effect=post), \
             patch.object(a, "_get_printer_states", return_value={"kyocera": {}, "canon": {}}):
            a.send_heartbeat()
        return sent

    def test_both_heartbeats_carry_the_thermal_object_and_stay_compatible(self):
        a = self.make_fan_agent()
        a.thermal.tick(False)
        sent = self._heartbeat_payloads(a)
        self.assertEqual(set(sent), {"device/heartbeat", "agent/heartbeat"})
        for payload in sent.values():
            self.assertEqual(set(payload["thermal"]), THERMAL_KEYS)
            self.assertEqual(payload["thermal"]["fanState"], "on")
            self.assertIs(payload["thermal"]["activeJob"], False)
        # pre-existing fields untouched
        self.assertIn("pi", sent["agent/heartbeat"])
        self.assertIn("tempC", sent["agent/heartbeat"]["pi"])
        self.assertIn("printers", sent["agent/heartbeat"])
        self.assertIsNone(sent["device/heartbeat"]["activeJob"])        # still the order-id string slot
        self.assertIn("kyoceraReady", sent["device/heartbeat"])

    def test_thermal_is_reported_even_when_fan_control_is_disabled(self):
        a = self.make_agent()                       # default env: fan control disabled
        sent = self._heartbeat_payloads(a)
        t = sent["agent/heartbeat"]["thermal"]
        self.assertEqual(set(t), THERMAL_KEYS)
        self.assertEqual(t["fanState"], "unknown")
        self.assertEqual(t["fault"], "fan_control_disabled")

    def test_broken_controller_does_not_break_the_heartbeat(self):
        a = self.make_agent()
        with patch.object(a.thermal, "snapshot", side_effect=RuntimeError("boom")):
            sent = self._heartbeat_payloads(a)
        t = sent["agent/heartbeat"]["thermal"]
        self.assertEqual(set(t), THERMAL_KEYS)
        self.assertEqual(t["fault"], "telemetry_error")

    def test_state_file_contains_thermal(self):
        a = self.make_fan_agent()
        a.write_state_file()
        state = json.loads((self.tmp / "agent.state.json").read_text())
        self.assertEqual(set(state["thermal"]), THERMAL_KEYS)

    def test_gpio_failure_is_a_fault_and_does_not_stop_the_print_path(self):
        with patch("gpio_manager.FakeBackend.open", side_effect=__import__("gpio_manager").GpioError("no relay")):
            a = self.make_fan_agent()
        a.thermal.tick(True)
        self.assertIn("gpio_unavailable", a.thermal_telemetry()["fault"])   # (+ temp_read_failed off-Pi: no sysfs)
        # print pipeline still runs end-to-end with the relay dead
        rec = self.run_pipeline(a)
        self.assertEqual(rec["fail"], [])
        self.assertEqual(len(rec["complete"]), 1)

    def test_thermal_constructor_failure_never_stops_the_agent_or_prints(self):
        # R25: constructing the controller is inside the try
        with patch("agent.ThermalController", side_effect=RuntimeError("ctor boom")):
            a = self.make_agent()
        snap = a.thermal_telemetry()
        self.assertEqual(snap["fault"], "controller_error")
        self.assertEqual(set(snap), THERMAL_KEYS)
        self.assertFalse(a.thermal.set_override("on", 60)["ok"])
        self.assertFalse(a.thermal.clear_override())
        rec = self.run_pipeline(a)
        self.assertEqual(rec["fail"], [])
        self.assertEqual(len(rec["complete"]), 1)

    def test_job_signal_covers_claim_before_thread_start(self):
        a = self.make_agent()
        self.assertFalse(a._fan_job_active())
        a._active_order = "ORD-X"
        self.assertTrue(a._fan_job_active())


class FanCommandTests(FanAgent):
    def _run_cmd(self, a, command, payload):
        acks = []
        with patch.object(a, "_acknowledge_command", side_effect=lambda i, s, m: acks.append((s, m)) or True):
            a._execute_command({"id": "", "command": command, "payload": payload})
        return acks[-1]

    def test_override_is_time_limited_and_capped(self):
        a = self.make_fan_agent()
        status, msg = self._run_cmd(a, "fan_override", {"state": "on", "seconds": 10 ** 9})
        self.assertEqual(status, "succeeded")
        self.assertIn("capped", msg)
        snap = a.thermal_telemetry()
        self.assertEqual(snap["controlMode"], "override")
        status, _ = self._run_cmd(a, "fan_auto", {})
        self.assertEqual(status, "succeeded")
        self.assertEqual(a.thermal_telemetry()["controlMode"], "auto")

    def test_bad_override_requests_fail_cleanly(self):
        a = self.make_fan_agent()
        for payload in ({"state": "off", "seconds": 0}, {"state": "banana", "seconds": 60},
                        {"state": "off", "seconds": "x"}):
            status, _ = self._run_cmd(a, "fan_override", payload)
            self.assertEqual(status, "failed", payload)
        self.assertEqual(a.thermal_telemetry()["controlMode"], "auto")

    def test_minutes_payload_is_accepted(self):
        a = self.make_fan_agent()
        status, _ = self._run_cmd(a, "fan_override", {"state": "on", "minutes": 5})
        self.assertEqual(status, "succeeded")


class OutboxOrderingTests(th.AgentTestCase):
    def _all_rows(self):
        with db.get_connection() as c:
            return [dict(r) for r in c.execute("SELECT id, event_id, synced, backlog_status FROM outbox_events ORDER BY id")]

    def _make_due(self):
        with db.get_connection() as c:
            c.execute("UPDATE outbox_events SET next_retry_at = datetime('now','-5 seconds') WHERE synced = 0")
            c.commit()

    def test_later_event_never_overtakes_a_pending_bind(self):
        a = self.make_agent()
        calls = []

        def failing(url, data=None, headers=None, timeout=None):
            calls.append(url)
            raise ConnectionError("network blip")

        with patch("agent.cloud_http.post", side_effect=failing):
            a._bind_attempt("ORD-F1", "ATT-1", "kyocera_pa3500x", "PRINTBAR_KYOCERA-9")
        self.assertEqual(len(calls), 1)

        with patch("agent.cloud_http.post", side_effect=failing) as post:
            ok = a._report_complete("ORD-F1", 4, "PRINTBAR_KYOCERA-9", attempt_id="ATT-1", printer="kyocera_pa3500x")
            self.assertFalse(ok)
            post.assert_not_called()           # the complete event waited behind the bind

        # backend recovers: delivered strictly in creation order
        order = []

        def good(url, data=None, headers=None, timeout=None):
            order.append(url.split("?action=")[1])
            return ack_post(url, data)

        self._make_due()
        with patch("agent.cloud_http.post", side_effect=good):
            a.flush_outbox(force=True)
        self.assertEqual(order, ["bind", "complete"])
        self.assertTrue(all(r["synced"] == 1 for r in self._all_rows()))

    def test_other_orders_are_not_blocked(self):
        a = self.make_agent()
        with patch("agent.cloud_http.post", side_effect=ConnectionError("down")):
            a._bind_attempt("ORD-A", "ATT-A", "kyocera_pa3500x", "Q-1")
        with patch("agent.cloud_http.post", side_effect=ack_post) as post:
            self.assertTrue(a._report_processing("ORD-B"))
            post.assert_called_once()

    def test_parked_older_event_does_not_wedge_the_order(self):
        a = self.make_agent()
        row = db.save_outbox_event("cloud_request", "ORD-P", {"orderId": "ORD-P"}, "K")
        with db.get_connection() as c:
            c.execute("UPDATE outbox_events SET backlog_status='parked' WHERE id=?", (row,))
            c.commit()
        self.assertFalse(db.has_older_blocking_outbox("ORD-P", row + 1))
        with patch("agent.cloud_http.post", side_effect=ack_post):
            self.assertTrue(a._report_processing("ORD-P"))

    def test_event_with_ten_failed_retries_stops_blocking(self):
        row = db.save_outbox_event("cloud_request", "ORD-Q", {"orderId": "ORD-Q"}, "K")
        self.assertTrue(db.has_older_blocking_outbox("ORD-Q", row + 1))
        with db.get_connection() as c:
            c.execute("UPDATE outbox_events SET retry_count = 10 WHERE id=?", (row,))
            c.commit()
        self.assertFalse(db.has_older_blocking_outbox("ORD-Q", row + 1))

    def test_no_job_id_means_no_ordering_constraint(self):
        self.assertFalse(db.has_older_blocking_outbox(None, 99))

    # -- R22: progress is droppable and never blocks / delays a terminal event ---------------------------------
    def _backoff_all(self):
        with db.get_connection() as c:
            c.execute("UPDATE outbox_events SET next_retry_at = datetime('now','+1800 seconds') WHERE synced = 0")
            c.commit()

    def _down_patch(self):
        return patch("agent.cloud_http.patch", side_effect=ConnectionError("down"))

    def test_complete_is_not_blocked_by_an_older_unsynced_progress(self):
        a = self.make_agent()
        with self._down_patch():
            a._report_progress("ORD-R", 1, "Q-1", attempt_id="ATT-1", printer="kyocera_pa3500x")
        self._backoff_all()                                    # progress sits in 30 min backoff
        with patch("agent.cloud_http.post", side_effect=ack_post) as post:
            ok = a._report_complete("ORD-R", 4, "Q-1", attempt_id="ATT-1", printer="kyocera_pa3500x")
        self.assertTrue(ok)
        post.assert_called_once()                              # complete went out immediately
        rows = {r["event_id"]: r for r in self._all_rows()}
        self.assertEqual(rows["cmp_ATT-1"]["synced"], 1)
        self.assertEqual([r["backlog_status"] for r in rows.values() if r["event_id"] != "cmp_ATT-1"], ["superseded"])

    def test_fail_is_not_blocked_by_older_progress(self):
        a = self.make_agent()
        with self._down_patch():
            a._report_progress("ORD-R2", 1, "Q-1", attempt_id="ATT-1", printer="kyocera_pa3500x")
        with patch("agent.cloud_http.post", side_effect=ack_post):
            self.assertTrue(a._report_failure("ORD-R2", 0, "jam", attempt_id="ATT-REAL1"))

    def test_bind_still_precedes_complete_even_with_progress_in_between(self):
        a = self.make_agent()
        with patch("agent.cloud_http.post", side_effect=ConnectionError("down")), self._down_patch():
            a._bind_attempt("ORD-B", "ATT-1", "kyocera_pa3500x", "Q-1")
            a._report_progress("ORD-B", 1, "Q-1", attempt_id="ATT-1", printer="kyocera_pa3500x")
            ok = a._report_complete("ORD-B", 4, "Q-1", attempt_id="ATT-1", printer="kyocera_pa3500x")
        self.assertFalse(ok)                                   # complete waited behind the bind
        order = []

        def good(url, data=None, headers=None, timeout=None):
            order.append(url.split("?action=")[1])
            return ack_post(url, data)

        self._make_due()
        with patch("agent.cloud_http.post", side_effect=good), \
             patch("agent.cloud_http.patch", side_effect=lambda *x, **k: order.append("progress") or ack_post(*x, **k)):
            a.flush_outbox(force=True)
        self.assertEqual(order, ["bind", "complete"])          # stale progress was superseded, never sent
        self.assertTrue(all(r["synced"] == 1 for r in self._all_rows()))

    def test_newer_progress_coalesces_older_progress(self):
        a = self.make_agent()
        with self._down_patch():
            for n in (1, 2, 3):
                a._report_progress("ORD-C", n, "Q-1", attempt_id="ATT-1", printer="kyocera_pa3500x")
        sent = []

        def good(url, data=None, headers=None, timeout=None):
            sent.append(json.loads(data)["pagesPrinted"])
            return ack_post(url, data)

        self._make_due()
        with patch("agent.cloud_http.patch", side_effect=good):
            a.flush_outbox(force=True)
            a.flush_outbox(force=True)
        self.assertEqual(sent, [3])                            # only the latest progress reached the cloud
        self.assertTrue(all(r["synced"] == 1 for r in self._all_rows()))

    def test_no_permanent_wedge_progress_never_blocks_anything(self):
        a = self.make_agent()
        with self._down_patch():
            a._report_progress("ORD-W", 1, "Q-1", attempt_id="ATT-1", printer="kyocera_pa3500x")
        first = self._all_rows()[0]["id"]
        self.assertFalse(db.has_older_blocking_outbox("ORD-W", first + 1))
        with patch("agent.cloud_http.post", side_effect=ack_post):
            self.assertTrue(a._report_processing("ORD-W"))     # non-terminal event also passes an old progress

    def test_lost_processing_report_does_not_hold_back_the_bind(self):
        a = self.make_agent()
        with patch("agent.cloud_http.post", side_effect=ConnectionError("down")):
            self.assertFalse(a._report_processing("ORD-P"))
        self._backoff_all()
        with patch("agent.cloud_http.post", side_effect=ack_post) as post:
            self.assertTrue(a._bind_attempt("ORD-P", "ATT-1", "kyocera_pa3500x", "Q-1"))
        post.assert_called_once()                              # at once, and "processing" is never sent late
        self.assertTrue(all(r["synced"] == 1 for r in self._all_rows()))

    def test_binding_again_resends_the_same_event(self):
        a = self.make_agent()
        with patch("agent.cloud_http.post", side_effect=ConnectionError("down")):
            self.assertFalse(a._bind_attempt("ORD-Q", "ATT-1", "kyocera_pa3500x", "Q-1"))
        with patch("agent.cloud_http.post", side_effect=ack_post) as post:
            self.assertTrue(a._bind_attempt("ORD-Q", "ATT-1", "kyocera_pa3500x", "Q-1"))
            self.assertTrue(a._bind_attempt("ORD-Q", "ATT-1", "kyocera_pa3500x", "Q-1"))
        post.assert_called_once()
        self.assertEqual(len(self._all_rows()), 1)

    def test_progress_parsing_is_conservative(self):
        self.assertFalse(db.outbox_payload_is_progress("not json"))
        self.assertFalse(db.outbox_payload_is_progress(json.dumps({"_method": "PATCH", "_url": "x/jobs/A?action=bind"})))
        self.assertFalse(db.outbox_payload_is_progress(json.dumps({"_method": "POST", "_url": "x/jobs/A"})))
        self.assertTrue(db.outbox_payload_is_progress(json.dumps({"_method": "PATCH", "_url": "x/jobs/A"})))

    def test_heartbeat_names_the_order_while_its_events_wait_in_the_outbox(self):
        a = self.make_agent()
        self.assertIsNone(a._liveness_order())
        with patch("agent.cloud_http.post", side_effect=ConnectionError("down")):
            a._report_complete("ORD-H", 4, "Q-1", attempt_id="ATT-1", printer="kyocera_pa3500x")
        self.assertEqual(a._liveness_order(), "ORD-H")         # no active print thread, but a complete is pending
        sent = {}

        def post(url, data=None, headers=None, timeout=None):
            sent[url.rsplit("/api/", 1)[1]] = json.loads(data.decode("utf-8"))
            return MagicMock(status_code=500, text="")

        a.last_heartbeat_time = 0.0
        with patch("agent.cloud_http.post", side_effect=post), \
             patch.object(a, "_get_printer_states", return_value={"kyocera": {}, "canon": {}}):
            a.send_heartbeat()                                 # heartbeat is independent of outbox backoff
        self.assertEqual(sent["device/heartbeat"]["activeJob"], "ORD-H")


class BackoffJitterTests(th.AgentTestCase):
    def test_backoff_grows_is_capped_and_jitter_scales_with_the_base(self):
        row = db.save_outbox_event("cloud_request", "ORD-J", {"orderId": "ORD-J"}, "K")
        seen = []
        for _ in range(12):
            db.schedule_outbox_retry(row, "HTTP 500", status_code=500)
            with db.get_connection() as c:
                r = c.execute(
                    "SELECT retry_count, CAST(strftime('%s', next_retry_at) AS INTEGER) - CAST(strftime('%s','now') AS INTEGER) AS d "
                    "FROM outbox_events WHERE id=?", (row,)).fetchone()
            seen.append((r["retry_count"], r["d"]))
        delays = [d for _, d in seen]
        self.assertTrue(delays[0] <= 10 + 5 + 3)                       # first retry ~10 s (+ small jitter)
        self.assertTrue(all(d <= int(1800 * 1.25) + 6 for d in delays))  # hard cap incl. max jitter
        self.assertGreater(max(delays), 1000)                           # reached the cap region
        # jitter at the cap is wide, not a fixed 1-5 s
        samples = set()
        for _ in range(25):
            with patch("db.random.randint", return_value=1):
                db.schedule_outbox_retry(row, "HTTP 500", status_code=500)
            with db.get_connection() as c:
                d = c.execute("SELECT CAST(strftime('%s', next_retry_at) AS INTEGER) - CAST(strftime('%s','now') AS INTEGER) AS d "
                              "FROM outbox_events WHERE id=?", (row,)).fetchone()["d"]
            samples.add(d // 20)
        self.assertGreater(len(samples), 2)


class RecoveryBindTests(th.AgentTestCase):
    def test_recovery_rebinds_before_reporting_completion(self):
        db.record_job_claimed("ORD-B1", "JR", K_Q, 4, "bw", 1, {})
        pk = db.record_print_attempt("ORD-B1", 1, K_Q, attempt_id="ATT-REAL-B1", doc_id="D1")
        db.update_print_attempt(pk, cups_job_id="PRINTBAR_KYOCERA-31")   # crashed before the bind event existed
        db.update_job_progress("ORD-B1", 0, status="printing")
        order = []
        with patch.object(agent_mod.PrintBarAgent, "_bind_attempt", side_effect=lambda *a, **k: order.append(("bind", a)) or True), \
             patch.object(agent_mod.PrintBarAgent, "_report_complete", side_effect=lambda *a, **k: order.append(("complete", a)) or True), \
             patch.object(th.CupsManager, "get_job_progress", return_value={
                 "state": "completed", "verified": True, "impressions_completed": 4, "sheets_completed": 4}):
            self.make_agent()
        self.assertEqual([o[0] for o in order], ["bind", "complete"])
        self.assertEqual(order[0][1][1:4], ("ATT-REAL-B1", K_Q, "PRINTBAR_KYOCERA-31"))

    def test_recovery_does_not_bind_local_only_attempt_ids(self):
        db.record_job_claimed("ORD-B2", "JR", K_Q, 4, "bw", 1, {})
        pk = db.record_print_attempt("ORD-B2", 1, K_Q, doc_id="D1")          # ATT-LOC-...
        db.update_print_attempt(pk, cups_job_id="PRINTBAR_KYOCERA-32")
        db.update_job_progress("ORD-B2", 0, status="printing")
        with patch.object(agent_mod.PrintBarAgent, "_bind_attempt") as bind, \
             patch.object(agent_mod.PrintBarAgent, "_report_failure"), \
             patch.object(th.CupsManager, "get_job_progress", return_value={"state": "processing"}), \
             patch.object(th.CupsManager, "cancel_job", return_value=True):
            self.make_agent()
        bind.assert_not_called()

    def test_uncertain_output_after_restart_goes_to_manual_review_never_auto_complete(self):
        db.record_job_claimed("ORD-B3", "JR", K_Q, 4, "bw", 1, {})
        pk = db.record_print_attempt("ORD-B3", 1, K_Q, attempt_id="ATT-REAL-B3", doc_id="D1")
        db.update_print_attempt(pk, cups_job_id="PRINTBAR_KYOCERA-33")
        db.update_job_progress("ORD-B3", 1, status="printing")
        with patch.object(agent_mod.PrintBarAgent, "_bind_attempt", return_value=True), \
             patch.object(agent_mod.PrintBarAgent, "_report_complete") as complete, \
             patch.object(agent_mod.PrintBarAgent, "_report_failure") as fail, \
             patch.object(th.CupsManager, "get_job_progress", return_value={"state": "processing"}), \
             patch.object(th.CupsManager, "cancel_job", return_value=True), \
             patch.object(th.CupsManager, "print_file") as pf:
            self.make_agent()
        complete.assert_not_called()
        pf.assert_not_called()                                  # never a blind reprint
        fail.assert_called_once()
        self.assertEqual(self.job_status("ORD-B3"), "manual_review")


if __name__ == "__main__":
    unittest.main()
