"""
Fan automation tests (unittest style; no pytest, no GPIO, no sleeping).

Run:  cd raspberry-pi-agent/tests && python -m unittest test_thermal_controller

All hardware is simulated (FakeBackend + injected clock/temperature). Nothing here proves the real
relay, wiring, lgpio calls or fan behaviour: see docs/HARDWARE_COMMISSIONING.md.
"""
import json
import os
import re
import sys
import tempfile
import unittest
from datetime import datetime, timedelta, timezone

AGENT_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
if AGENT_DIR not in sys.path:
    sys.path.insert(0, AGENT_DIR)

from fan_config import FanConfig, load_fan_config  # noqa: E402
from gpio_manager import FakeBackend, GpioError, RelayDriver, LgpioBackend, create_backend  # noqa: E402
from thermal_controller import ThermalController, read_cpu_temp_c  # noqa: E402


class FakeTime:
    def __init__(self):
        self.t = 1000.0
        self.base = datetime(2026, 1, 1, tzinfo=timezone.utc)

    def mono(self):
        return self.t

    def wall(self):
        return self.base + timedelta(seconds=self.t - 1000.0)

    def advance(self, s):
        self.t += s


class Rig:
    """Controller + fake relay + fake time + scripted temperature."""

    def __init__(self, active_low=False, wiring="no", enabled=True, **cfg_kw):
        self.time = FakeTime()
        self.backend = FakeBackend()
        self.temp = 40.0
        self.cfg = FanConfig(enabled=enabled, active_low=active_low, wiring=wiring, **cfg_kw)
        self.driver = RelayDriver(self.backend, self.cfg.gpio_pin, active_low, wiring)
        self.ctl = ThermalController(
            self.cfg, driver=self.driver, temp_reader=self._read,
            clock=self.time.mono, wall_clock=self.time.wall,
        )
        self.job = False

    def _read(self):
        if isinstance(self.temp, Exception):
            raise self.temp
        return self.temp

    def start(self):
        self.ctl.start()
        return self

    def step(self, seconds=5, temp=None, job=None):
        if temp is not None:
            self.temp = temp
        if job is not None:
            self.job = job
        self.time.advance(seconds)
        self.ctl.tick(self.job)

    @property
    def fan(self):
        return self.ctl.snapshot()["fanState"]


class ConfigTests(unittest.TestCase):
    def test_defaults(self):
        c = load_fan_config({})
        self.assertFalse(c.enabled)
        # The agent's default control input is the DS18B20 cabinet probe with provisional cabinet thresholds.
        self.assertEqual(c.temp_source, "ds18b20")
        self.assertEqual((c.on_temp_c, c.off_temp_c, c.cooldown_s), (35.0, 30.0, 120))
        self.assertEqual(c.cpu_on_temp_c, 70.0)
        self.assertIsNone(c.ds18b20_id)
        self.assertEqual(c.w1_devices_dir, "/sys/bus/w1/devices")
        self.assertEqual(c.sensor_path, "/sys/class/thermal/thermal_zone0/temp")
        self.assertEqual(c.wiring, "nc")
        self.assertTrue(c.active_low, "the chosen 4-channel Songle board is low-level trigger")
        self.assertEqual(c.warnings, [])

    def test_valid_values_are_applied(self):
        c = load_fan_config({
            "FAN_CONTROL_ENABLED": "true", "FAN_GPIO_PIN": "22", "FAN_RELAY_ACTIVE_LOW": "yes",
            "FAN_RELAY_WIRING": "NO", "FAN_ON_TEMP_C": "70", "FAN_OFF_TEMP_C": "60",
            "FAN_COOLDOWN_SECONDS": "30", "FAN_GPIO_BACKEND": "fake", "PRODUCTION_MODE": "true",
        })
        self.assertTrue(c.enabled and c.active_low and c.production)
        self.assertEqual((c.gpio_pin, c.wiring, c.on_temp_c, c.off_temp_c, c.cooldown_s), (22, "no", 70.0, 60.0, 30))

    def test_invalid_values_fall_back_with_warnings_and_never_raise(self):
        c = load_fan_config({
            "FAN_GPIO_PIN": "99", "FAN_ON_TEMP_C": "abc", "FAN_COOLDOWN_SECONDS": "-5",
            "FAN_RELAY_WIRING": "sideways", "FAN_CONTROL_ENABLED": "maybe", "FAN_GPIO_BACKEND": "serial",
            "FAN_OVERRIDE_MAX_SECONDS": "999999", "FAN_CONTROL_INTERVAL_SECONDS": "0",
            "FAN_ON_TEMP_C_": "1",
        })
        self.assertEqual(c.gpio_pin, 17)
        self.assertEqual(c.on_temp_c, 35.0)
        self.assertEqual(c.cooldown_s, 120)
        self.assertEqual(c.wiring, "nc")
        self.assertFalse(c.enabled)
        self.assertEqual(c.backend, "lgpio")
        self.assertEqual(c.override_max_s, 1800)   # above the 1 h cap -> default
        self.assertEqual(c.interval_s, 5)
        self.assertGreaterEqual(len(c.warnings), 7)

    def test_threshold_inversion_or_no_hysteresis_resets_both(self):
        for on, off in (("50", "60"), ("60", "59"), ("60", "60")):
            c = load_fan_config({"FAN_ON_TEMP_C": on, "FAN_OFF_TEMP_C": off})
            self.assertEqual((c.on_temp_c, c.off_temp_c), (35.0, 30.0), (on, off))
            c = load_fan_config({"FAN_TEMP_SOURCE": "cpu", "FAN_ON_TEMP_C": on, "FAN_OFF_TEMP_C": off})
            self.assertEqual((c.on_temp_c, c.off_temp_c), (65.0, 55.0), (on, off))
            self.assertTrue(any("must exceed" in w for w in c.warnings))

    def test_non_finite_numbers_rejected(self):
        c = load_fan_config({"FAN_ON_TEMP_C": "nan", "FAN_OFF_TEMP_C": "inf"})
        self.assertEqual((c.on_temp_c, c.off_temp_c), (35.0, 30.0))
        c = load_fan_config({"FAN_TEMP_SOURCE": "cpu", "FAN_ON_TEMP_C": "nan", "FAN_OFF_TEMP_C": "inf"})
        self.assertEqual((c.on_temp_c, c.off_temp_c), (65.0, 55.0))

    def test_there_is_no_setting_that_forces_the_fan_off(self):
        src = open(os.path.join(AGENT_DIR, "fan_config.py"), encoding="utf-8").read()
        self.assertNotRegex(src, r"FAN_(FORCE|FIXED|ALWAYS)_?OFF|FAN_DISABLE")


class RelayMappingTests(unittest.TestCase):
    def test_level_matrix(self):
        cases = {
            # (active_low, wiring, fan_on): level
            (False, "no", True): 1, (False, "no", False): 0,
            (True, "no", True): 0, (True, "no", False): 1,
            (False, "nc", True): 0, (False, "nc", False): 1,   # NC: fan ON = coil de-energised
            (True, "nc", True): 1, (True, "nc", False): 0,
        }
        for (low, wiring, fan_on), level in cases.items():
            d = RelayDriver(FakeBackend(), 17, active_low=low, wiring=wiring)
            self.assertEqual(d.level_for_fan(fan_on), level, (low, wiring, fan_on))

    def test_open_claims_line_already_driving_fan_on(self):
        for low in (False, True):
            for wiring in ("no", "nc"):
                b = FakeBackend()
                d = RelayDriver(b, 17, low, wiring)
                d.open()
                self.assertEqual(b.writes[0], d.level_for_fan(True))
                self.assertIs(d.fan_on, True)

    def test_backend_errors_are_always_gpio_error(self):
        class Boom(FakeBackend):
            def open(self, pin, level):
                raise OSError("device busy")

        with self.assertRaises(GpioError):
            RelayDriver(Boom(), 17).open()

    def test_unknown_backend_name_and_missing_lgpio(self):
        with self.assertRaises(GpioError):
            create_backend("rpi-gpio")
        try:
            import lgpio  # noqa: F401
            self.skipTest("lgpio present on this machine")
        except ImportError:
            pass
        with self.assertRaises(GpioError):
            LgpioBackend(0).open(17, 1)


class PolicyTests(unittest.TestCase):
    def test_startup_drives_fan_on_and_reports_it(self):
        r = Rig().start()
        self.assertEqual(r.fan, "on")
        self.assertEqual(r.backend.writes[0], r.driver.level_for_fan(True))
        self.assertEqual(r.ctl.snapshot()["lastTransitionReason"], "startup_safe_default")

    def test_off_only_after_cooldown_when_cool_and_idle(self):
        r = Rig().start()
        r.step(60, temp=40)             # 60 s after start: still inside the 120 s cooldown
        self.assertEqual(r.fan, "on")
        r.step(59, temp=40)             # 119 s
        self.assertEqual(r.fan, "on")
        r.step(2, temp=40)              # 121 s
        self.assertEqual(r.fan, "off")
        self.assertEqual(r.ctl.snapshot()["lastTransitionReason"], "idle_and_cool")

    def test_active_job_forces_on_even_when_cold(self):
        r = Rig().start()
        r.step(200, temp=30)
        self.assertEqual(r.fan, "off")
        r.step(5, temp=30, job=True)
        self.assertEqual(r.fan, "on")
        self.assertTrue(r.ctl.snapshot()["activeJob"])
        self.assertEqual(r.ctl.snapshot()["lastTransitionReason"], "print_job_active")

    def test_cooldown_restarts_when_job_ends(self):
        r = Rig().start()
        r.step(200, temp=30)
        r.step(5, temp=30, job=True)
        r.step(300, temp=30, job=True)          # long job
        r.step(5, temp=30, job=False)           # job just ended
        self.assertEqual(r.fan, "on")
        r.step(100, temp=30)
        self.assertEqual(r.fan, "on")           # < 120 s since the job was last seen
        r.step(25, temp=30)
        self.assertEqual(r.fan, "off")

    def test_hot_cpu_forces_on_and_hysteresis_holds_until_below_off_threshold(self):
        r = Rig().start()
        r.step(200, temp=40)
        self.assertEqual(r.fan, "off")
        r.step(5, temp=64.9)
        self.assertEqual(r.fan, "off")          # below ON threshold: stays off
        r.step(5, temp=65.0)
        self.assertEqual(r.fan, "on")           # >= 65 -> on
        self.assertEqual(r.ctl.snapshot()["lastTransitionReason"], "temp_high")
        r.step(500, temp=60.0)
        self.assertEqual(r.fan, "on")           # band 55..65: keep on
        r.step(500, temp=55.0)
        self.assertEqual(r.fan, "on")           # exactly 55 is NOT < 55
        r.step(5, temp=54.9)
        self.assertEqual(r.fan, "on")           # cooldown since the last >=55 reading not elapsed
        r.step(100, temp=54.9)
        self.assertEqual(r.fan, "on")
        r.step(25, temp=54.9)
        self.assertEqual(r.fan, "off")

    def test_no_chatter_when_off_and_temperature_wobbles_around_55(self):
        r = Rig().start()
        r.step(200, temp=40)
        self.assertEqual(r.fan, "off")
        n = len(r.backend.writes)
        for t in (56, 54, 57, 53, 58, 54):
            r.step(5, temp=t)
            self.assertEqual(r.fan, "off", t)
        # writes are idempotent re-asserts of OFF; the level never flips
        self.assertEqual(set(r.backend.writes[n:]), {r.driver.level_for_fan(False)})

    def test_temperature_read_failure_turns_fan_on_and_records_fault(self):
        r = Rig().start()
        r.step(200, temp=40)
        self.assertEqual(r.fan, "off")
        r.step(5, temp=OSError("sensor gone"))
        snap = r.ctl.snapshot()
        self.assertEqual(snap["fanState"], "on")
        self.assertEqual(snap["fault"], "temp_read_failed")
        self.assertIsNone(snap["cpuTempC"])
        self.assertEqual(snap["lastTransitionReason"], "temp_read_failed")
        r.step(5, temp=40.0)                     # sensor back
        snap = r.ctl.snapshot()
        self.assertIsNone(snap["fault"])
        self.assertEqual(snap["fanState"], "on")  # cooldown applies after the failure ends
        r.step(130, temp=40.0)
        self.assertEqual(r.fan, "off")

    def test_implausible_temperature_counts_as_read_failure(self):
        r = Rig().start()
        r.step(200, temp=40)
        r.step(5, temp=999.0)
        self.assertEqual(r.ctl.snapshot()["fault"], "temp_read_failed")
        self.assertEqual(r.fan, "on")

    def test_restart_does_not_leave_fan_off_or_flap(self):
        first = Rig().start()
        first.step(200, temp=40)
        self.assertEqual(first.fan, "off")
        second = Rig().start()                   # new process: startup state is ON again
        self.assertEqual(second.fan, "on")
        second.step(10, temp=40)
        self.assertEqual(second.fan, "on")

    def test_polarity_and_wiring_reach_the_backend(self):
        r = Rig(active_low=True, wiring="nc").start()
        self.assertEqual(r.backend.level, 1)     # fan on: NC de-energised, active-low line idles HIGH
        r.step(200, temp=40)
        self.assertEqual(r.fan, "off")
        self.assertEqual(r.backend.level, 0)     # fan off: coil energised -> line LOW


class FaultTests(unittest.TestCase):
    def test_gpio_open_failure_is_a_fault_not_an_exception(self):
        r = Rig()
        r.backend.fail_open = True
        r.start()
        r.step(5, temp=40)
        snap = r.ctl.snapshot()
        self.assertEqual(snap["fault"], "gpio_unavailable")
        self.assertEqual(snap["fanState"], "unknown")
        self.assertEqual(snap["cpuTempC"], 40.0)          # temperature still reported

    def test_gpio_recovers_and_fan_follows_policy(self):
        r = Rig()
        r.backend.fail_open = True
        r.start()
        r.step(10, temp=80)
        calls = r.backend.open_calls
        r.step(5, temp=80)
        self.assertEqual(r.backend.open_calls, calls)      # reopen is rate limited (30 s)
        r.backend.fail_open = False
        r.step(30, temp=80)
        snap = r.ctl.snapshot()
        self.assertIsNone(snap["fault"])
        self.assertEqual(snap["fanState"], "on")

    def test_write_failure_sets_fault_and_unknown_state_then_recovers(self):
        r = Rig().start()
        r.step(200, temp=40)
        r.backend.fail_write = True
        r.step(5, temp=70)                                 # wants ON, write fails
        snap = r.ctl.snapshot()
        self.assertEqual(snap["fault"], "gpio_write_failed")
        self.assertEqual(snap["fanState"], "unknown")
        r.backend.fail_write = False
        r.step(5, temp=70)
        snap = r.ctl.snapshot()
        self.assertIsNone(snap["fault"])
        self.assertEqual(snap["fanState"], "on")

    def test_readback_mismatch_is_a_fault(self):
        r = Rig().start()
        r.backend.stuck_level = r.driver.level_for_fan(True)   # line ignores writes
        r.step(200, temp=40)                                    # wants OFF, line stays ON
        snap = r.ctl.snapshot()
        self.assertEqual(snap["fault"], "gpio_write_failed")
        self.assertEqual(snap["fanState"], "unknown")

    def test_open_readback_mismatch_leaves_driver_closed_and_reports_write_fault(self):
        # R26: the line is claimed, the verify fails: driver state and fault string must agree.
        r = Rig()
        r.backend.stuck_level = 1 - r.driver.level_for_fan(True)      # line stuck at the wrong level
        r.start()
        self.assertFalse(r.driver.is_open)                             # not left "open" after raising
        self.assertIsNone(r.driver.fan_on)
        self.assertEqual(r.backend.close_calls, 1)                     # line released
        snap = r.ctl.snapshot()
        self.assertEqual(snap["fault"], "gpio_write_failed")           # a mismatch, not "gpio_unavailable"
        self.assertEqual(snap["fanState"], "unknown")
        with self.assertRaises(GpioError):
            r.driver.set_fan(True)                                     # honestly closed
        # relay recovers: reopen after the rate-limit interval clears the fault
        r.backend.stuck_level = None
        r.step(40, temp=80)
        snap = r.ctl.snapshot()
        self.assertIsNone(snap["fault"])
        self.assertEqual(snap["fanState"], "on")

    def test_plain_open_failure_is_still_gpio_unavailable(self):
        r = Rig()
        r.backend.fail_open = True
        r.start()
        self.assertEqual(r.ctl.snapshot()["fault"], "gpio_unavailable")

    def test_tick_never_raises_even_if_reader_and_backend_misbehave(self):
        r = Rig().start()
        r.temp = ValueError("x")
        r.backend.fail_write = True
        for _ in range(3):
            r.step(5)          # would raise if anything escaped

    def test_job_check_failure_in_loop_helper_keeps_fan_on(self):
        import threading
        r = Rig().start()
        r.step(200, temp=30)
        self.assertEqual(r.fan, "off")
        stop = threading.Event()

        def boom():
            stop.set()                       # run exactly one iteration
            raise RuntimeError("job state unreadable")

        r.ctl.run_loop(stop, boom)
        self.assertEqual(r.fan, "on")

    def test_fake_backend_refused_in_production(self):
        cfg = FanConfig(enabled=True, backend="fake", production=True)
        ctl = ThermalController(cfg, temp_reader=lambda: 40.0)
        ctl.start()
        ctl.tick(False)
        snap = ctl.snapshot()
        self.assertEqual(snap["fault"], "fake_backend_in_production")
        self.assertEqual(snap["fanState"], "unknown")

    def test_disabled_reports_temperature_but_never_touches_relay(self):
        r = Rig(enabled=False).start()
        r.step(500, temp=70)
        snap = r.ctl.snapshot()
        self.assertEqual(snap["fault"], "fan_control_disabled")
        self.assertEqual(snap["fanState"], "unknown")
        self.assertEqual(snap["cpuTempC"], 70.0)
        self.assertEqual(r.backend.open_calls, 0)
        self.assertEqual(r.backend.writes, [])

    def test_stalled_controller_is_reported(self):
        r = Rig().start()
        r.step(5, temp=40)
        r.time.advance(100)                  # no ticks for 100 s
        self.assertIn("controller_stalled", r.ctl.snapshot()["fault"])


class OverrideTests(unittest.TestCase):
    def test_override_on_expires_automatically(self):
        r = Rig().start()
        r.step(200, temp=40)
        self.assertEqual(r.fan, "off")
        self.assertTrue(r.ctl.set_override("on", 60)["ok"])
        r.step(5, temp=40)
        snap = r.ctl.snapshot()
        self.assertEqual((snap["controlMode"], snap["fanState"]), ("override", "on"))
        r.step(60, temp=40)                  # past expiry
        snap = r.ctl.snapshot()
        self.assertEqual(snap["controlMode"], "auto")
        # expiry marks "blocked"? no: temp is cool, idle; cooldown is measured from the last block (>200 s ago)
        self.assertEqual(snap["fanState"], "off")

    def test_override_off_expires_and_policy_resumes(self):
        r = Rig().start()
        r.step(5, temp=40)                   # inside startup cooldown: fan still on
        self.assertEqual(r.fan, "on")
        self.assertTrue(r.ctl.set_override("off", 60)["ok"])
        r.step(5, temp=40)
        self.assertEqual(r.fan, "off")
        self.assertEqual(r.ctl.snapshot()["controlMode"], "override")
        r.step(70, temp=70)                  # expired AND hot
        snap = r.ctl.snapshot()
        self.assertEqual((snap["controlMode"], snap["fanState"]), ("auto", "on"))

    def test_override_duration_is_capped_and_never_permanent(self):
        r = Rig().start()
        res = r.ctl.set_override("off", 10 ** 9)
        self.assertTrue(res["ok"] and res["clamped"])
        self.assertEqual(res["seconds"], r.cfg.override_max_s)
        r.step(r.cfg.override_max_s + 1, temp=40)
        self.assertEqual(r.ctl.snapshot()["controlMode"], "auto")

    def test_invalid_override_requests_are_refused(self):
        r = Rig().start()
        for state, dur in (("maybe", 60), ("off", 0), ("off", -5), ("on", "x"), ("on", float("nan"))):
            self.assertFalse(r.ctl.set_override(state, dur)["ok"], (state, dur))
        self.assertEqual(r.ctl.snapshot()["controlMode"], "auto")

    def test_override_refused_when_fan_control_disabled(self):
        r = Rig(enabled=False).start()
        self.assertFalse(r.ctl.set_override("off", 60)["ok"])

    def test_override_off_is_preempted_by_job_heat_and_sensor_failure(self):
        for kind in ("job", "heat", "sensor"):
            r = Rig().start()
            r.step(200, temp=40)
            r.ctl.set_override("off", 600)
            r.step(5, temp=40)
            self.assertEqual(r.fan, "off")
            if kind == "job":
                r.step(5, job=True)
            elif kind == "heat":
                r.step(5, temp=65)
            else:
                r.step(5, temp=OSError("gone"))
            snap = r.ctl.snapshot()
            self.assertEqual(snap["fanState"], "on", kind)
            self.assertEqual(snap["controlMode"], "auto", kind)

    def test_clear_override(self):
        r = Rig().start()
        r.ctl.set_override("on", 60)
        self.assertTrue(r.ctl.clear_override())
        self.assertEqual(r.ctl.snapshot()["controlMode"], "auto")
        self.assertFalse(r.ctl.clear_override())


class TelemetryContractTests(unittest.TestCase):
    KEYS = {"cpuTempC", "cabinetTempC", "tempSource", "fanState", "controlMode", "lastTransitionAt", "lastTransitionReason",
            "activeJob", "fault", "telemetryAt"}
    ISO = re.compile(r"^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$")

    def test_snapshot_shape_and_types(self):
        r = Rig().start()
        r.step(5, temp=48.26)
        s = r.ctl.snapshot()
        self.assertEqual(set(s), self.KEYS)
        self.assertEqual(s["cpuTempC"], 48.3)
        self.assertIn(s["fanState"], ("on", "off", "unknown"))
        self.assertIn(s["controlMode"], ("auto", "override"))
        self.assertIsInstance(s["activeJob"], bool)
        self.assertRegex(s["telemetryAt"], self.ISO)
        self.assertRegex(s["lastTransitionAt"], self.ISO)
        json.dumps(s)  # must be JSON serialisable

    def test_snapshot_before_any_tick(self):
        s = Rig().ctl.snapshot()
        self.assertEqual(set(s), self.KEYS)
        self.assertIsNone(s["lastTransitionAt"])
        self.assertIsNone(s["lastTransitionReason"])
        self.assertEqual(s["fanState"], "unknown")
        self.assertRegex(s["telemetryAt"], self.ISO)

    def test_transitions_are_logged_as_structured_json(self):
        r = Rig().start()
        with self.assertLogs("printbar.thermal", level="INFO") as cm:
            r.step(200, temp=40)
        lines = [m for m in cm.output if '"event": "transition"' in m]
        self.assertEqual(len(lines), 1)
        payload = json.loads(lines[0].split("fan ", 1)[1])
        self.assertEqual(payload["event"], "transition")
        self.assertEqual((payload["from"], payload["to"], payload["reason"]), ("on", "off", "idle_and_cool"))


class ShutdownTests(unittest.TestCase):
    def test_shutdown_drives_fan_on_then_releases_line(self):
        r = Rig().start()
        r.step(200, temp=40)
        self.assertEqual(r.fan, "off")
        r.ctl.shutdown()
        self.assertEqual(r.backend.writes[-1], r.driver.level_for_fan(True))
        self.assertFalse(r.backend.is_open)
        self.assertEqual(r.backend.close_calls, 1)
        r.ctl.shutdown()                      # idempotent
        self.assertEqual(r.backend.close_calls, 1)
        r.ctl.tick(False)                     # a late tick after shutdown must not raise or reopen
        self.assertEqual(r.backend.open_calls, 1)

    def test_shutdown_with_broken_relay_does_not_raise(self):
        r = Rig().start()
        r.backend.fail_write = True
        r.ctl.shutdown()


class SensorReaderTests(unittest.TestCase):
    def _file(self, text):
        fd, path = tempfile.mkstemp()
        os.close(fd)
        with open(path, "w") as fh:
            fh.write(text)
        self.addCleanup(os.remove, path)
        return path

    def test_reads_millidegrees(self):
        self.assertAlmostEqual(read_cpu_temp_c(self._file("48312\n")), 48.312)

    def test_garbage_and_missing_file_raise(self):
        with self.assertRaises(ValueError):
            read_cpu_temp_c(self._file("hot"))
        with self.assertRaises(ValueError):
            read_cpu_temp_c(self._file("900000"))
        with self.assertRaises(OSError):
            read_cpu_temp_c(os.path.join(tempfile.gettempdir(), "definitely-missing-thermal-file"))


if __name__ == "__main__":
    unittest.main()
