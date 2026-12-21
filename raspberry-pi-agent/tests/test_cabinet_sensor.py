"""
DS18B20 cabinet-air sensor + controller integration tests (no hardware, no real sleeping).

Run:  cd raspberry-pi-agent && python -m pytest -q tests/test_cabinet_sensor.py

A temporary directory stands in for /sys/bus/w1/devices. These tests prove the parsing, fault and policy
logic only; they do NOT prove the probe, the 1-Wire overlay, the relay or the fans work on the real kiosk.
"""
import os
import shutil
import sys
import tempfile
import threading
import unittest

AGENT_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
if AGENT_DIR not in sys.path:
    sys.path.insert(0, AGENT_DIR)

from fan_config import FanConfig, load_fan_config  # noqa: E402
from gpio_manager import FakeBackend, RelayDriver  # noqa: E402
from temp_sensors import CabinetSensor, SensorError, discover_ds18b20, parse_w1_slave  # noqa: E402
from thermal_controller import ThermalController  # noqa: E402
from test_thermal_controller import FakeTime  # noqa: E402

SID = "28-0123456789ab"
SID2 = "28-0000000000ff"


def w1(milli, crc="YES", raw="72 01 4b 46 7f ff 0e 10 57"):
    return f"{raw} : crc=57 {crc}\n{raw} t={milli}\n"


class W1Dir:
    """A fake /sys/bus/w1/devices tree."""

    def __init__(self, test):
        self.root = tempfile.mkdtemp()
        test.addCleanup(shutil.rmtree, self.root, True)
        os.makedirs(os.path.join(self.root, "w1_bus_master1"))   # always present when 1-Wire is on

    def put(self, sid, text):
        d = os.path.join(self.root, sid)
        os.makedirs(d, exist_ok=True)
        with open(os.path.join(d, "w1_slave"), "w") as fh:
            fh.write(text)

    def remove(self, sid):
        shutil.rmtree(os.path.join(self.root, sid))


class ParseTests(unittest.TestCase):
    def test_valid_reading(self):
        self.assertAlmostEqual(parse_w1_slave(w1(23125)), 23.125)
        self.assertAlmostEqual(parse_w1_slave(w1(-1500)), -1.5)

    def code(self, text):
        with self.assertRaises(SensorError) as cm:
            parse_w1_slave(text)
        return cm.exception.code

    def test_crc_failure(self):
        self.assertEqual(self.code(w1(23125, crc="NO")), "cabinet_sensor_crc")

    def test_malformed(self):
        for text in ("", "garbage", "72 01 : crc=57 YES\n72 01 t=100\n", w1("x").replace("t=x", "t=")):
            self.assertEqual(self.code(text), "cabinet_sensor_malformed", text)

    def test_out_of_range(self):
        self.assertEqual(self.code(w1(81000)), "cabinet_sensor_out_of_range")
        self.assertEqual(self.code(w1(-127000)), "cabinet_sensor_out_of_range")   # classic "-127" error value

    def test_power_on_reset_value_is_not_a_temperature(self):
        self.assertEqual(self.code(w1(85000)), "cabinet_sensor_power_on_value")

    def test_all_zero_scratchpad_is_a_disconnected_wire(self):
        self.assertEqual(self.code(w1(0, raw="00 00 00 00 00 00 00 00 00")), "cabinet_sensor_disconnected")


class CabinetSensorTests(unittest.TestCase):
    def test_autodetects_single_probe(self):
        d = W1Dir(self)
        d.put(SID, w1(27500))
        s = CabinetSensor(d.root)
        self.assertEqual(s.read(), 27.5)
        self.assertEqual(s.last_id, SID)
        self.assertEqual(discover_ds18b20(d.root), [SID])

    def test_missing_sensor_and_missing_bus(self):
        d = W1Dir(self)
        with self.assertRaises(SensorError) as cm:
            CabinetSensor(d.root).read()
        self.assertEqual(cm.exception.code, "cabinet_sensor_missing")
        with self.assertRaises(SensorError) as cm:
            CabinetSensor(os.path.join(d.root, "nope")).read()
        self.assertEqual(cm.exception.code, "cabinet_sensor_missing")
        self.assertIn("1-Wire not enabled", str(cm.exception))

    def test_two_probes_without_configured_id_is_refused(self):
        d = W1Dir(self)
        d.put(SID, w1(27000))
        d.put(SID2, w1(40000))
        with self.assertRaises(SensorError) as cm:
            CabinetSensor(d.root).read()
        self.assertEqual(cm.exception.code, "cabinet_sensor_ambiguous")
        self.assertEqual(CabinetSensor(d.root, SID2).read(), 40.0)

    def test_configured_id_absent(self):
        d = W1Dir(self)
        d.put(SID, w1(27000))
        with self.assertRaises(SensorError) as cm:
            CabinetSensor(d.root, SID2).read()
        self.assertEqual(cm.exception.code, "cabinet_sensor_missing")

    def test_hung_read_times_out_and_is_not_restarted_while_blocked(self):
        d = W1Dir(self)
        d.put(SID, w1(27000))
        release = threading.Event()
        calls = []

        def slow(path):
            calls.append(path)
            release.wait(5)
            return w1(27000)

        s = CabinetSensor(d.root, timeout_s=0.05, read_file=slow)
        with self.assertRaises(SensorError) as cm:
            s.read()
        self.assertEqual(cm.exception.code, "cabinet_sensor_timeout")
        with self.assertRaises(SensorError):
            s.read()
        self.assertEqual(len(calls), 1)          # no pile-up of blocked readers
        release.set()
        for _ in range(100):
            if not s._blocked.is_set():
                break
            threading.Event().wait(0.01)
        self.assertEqual(s.read(), 27.0)         # recovers once the bus answers


class ConfigTests(unittest.TestCase):
    def test_sensor_settings(self):
        c = load_fan_config({"FAN_DS18B20_ID": SID.upper(), "FAN_CPU_ON_TEMP_C": "75",
                             "FAN_W1_DEVICES_DIR": "/tmp/w1"})
        self.assertEqual((c.ds18b20_id, c.cpu_on_temp_c, c.w1_devices_dir), (SID, 75.0, "/tmp/w1"))

    def test_bad_sensor_settings_fall_back(self):
        c = load_fan_config({"FAN_DS18B20_ID": "../../etc", "FAN_TEMP_SOURCE": "thermocouple",
                             "FAN_CPU_ON_TEMP_C": "20"})
        self.assertIsNone(c.ds18b20_id)
        self.assertEqual(c.temp_source, "ds18b20")
        self.assertEqual(c.cpu_on_temp_c, 70.0)
        self.assertEqual(len(c.warnings), 3)

    def test_cpu_source_keeps_old_defaults(self):
        c = load_fan_config({"FAN_TEMP_SOURCE": "cpu"})
        self.assertEqual((c.temp_source, c.on_temp_c, c.off_temp_c), ("cpu", 65.0, 55.0))


class CabinetRig:
    """Controller in ds18b20 mode reading a fake 1-Wire tree, fake relay, fake time, scripted CPU."""

    def __init__(self, test, **cfg_kw):
        self.w1 = W1Dir(test)
        self.time = FakeTime()
        self.backend = FakeBackend()
        self.cpu = 45.0
        kw = dict(enabled=True, wiring="no", temp_source="ds18b20", on_temp_c=35.0, off_temp_c=30.0,
                  w1_devices_dir=self.w1.root)
        kw.update(cfg_kw)
        self.cfg = FanConfig(**kw)
        self.driver = RelayDriver(self.backend, self.cfg.gpio_pin, False, "no")
        self.ctl = ThermalController(self.cfg, driver=self.driver, cpu_reader=self._cpu,
                                     clock=self.time.mono, wall_clock=self.time.wall)
        self.job = False
        self.cabinet(25.0)

    def _cpu(self):
        if isinstance(self.cpu, Exception):
            raise self.cpu
        return self.cpu

    def cabinet(self, c=None, text=None):
        self.w1.put(SID, text if text is not None else w1(int(round(c * 1000))))

    def step(self, seconds=5, cabinet=None, job=None, text=None):
        if cabinet is not None or text is not None:
            self.cabinet(cabinet, text)
        if job is not None:
            self.job = job
        self.time.advance(seconds)
        self.ctl.tick(self.job)

    @property
    def snap(self):
        return self.ctl.snapshot()

    @property
    def fan(self):
        return self.snap["fanState"]


class CabinetPolicyTests(unittest.TestCase):
    def rig(self, **kw):
        r = CabinetRig(self, **kw)
        r.ctl.start()
        return r

    def cool_off(self, r):
        r.step(200, cabinet=25.0)
        self.assertEqual(r.fan, "off")

    def test_default_controller_uses_the_cabinet_probe(self):
        r = self.rig()
        self.assertIsNotNone(r.ctl.sensor)
        r.step(5, cabinet=26.0)
        s = r.snap
        self.assertEqual((s["cabinetTempC"], s["cpuTempC"], s["tempSource"]), (26.0, 45.0, "cabinet_ds18b20"))
        self.assertIsNone(s["fault"])

    def test_above_on_threshold_turns_fans_on(self):
        r = self.rig()
        self.cool_off(r)
        r.step(5, cabinet=35.0)
        self.assertEqual(r.fan, "on")
        self.assertEqual(r.snap["lastTransitionReason"], "temp_high")

    def test_hysteresis_band_keeps_state(self):
        r = self.rig()
        self.cool_off(r)
        r.step(5, cabinet=33.0)                 # rising into the band: stays off
        self.assertEqual(r.fan, "off")
        r.step(5, cabinet=36.0)
        self.assertEqual(r.fan, "on")
        r.step(500, cabinet=31.0)               # falling into the band: stays on however long
        self.assertEqual(r.fan, "on")

    def test_below_off_threshold_turns_off_after_cooldown(self):
        r = self.rig()
        r.step(5, cabinet=36.0)
        self.assertEqual(r.fan, "on")
        r.step(5, cabinet=29.0)
        self.assertEqual(r.fan, "on")           # cooldown not elapsed
        r.step(125, cabinet=29.0)
        self.assertEqual(r.fan, "off")
        self.assertEqual(r.snap["lastTransitionReason"], "idle_and_cool")

    def test_print_starts_while_cool_then_cooldown_after_print(self):
        r = self.rig()
        self.cool_off(r)
        r.step(5, job=True)
        self.assertEqual(r.fan, "on")
        self.assertEqual(r.snap["lastTransitionReason"], "print_job_active")
        r.step(5, job=False)
        r.step(100)
        self.assertEqual(r.fan, "on")           # still inside the 120 s cooldown
        r.step(25)
        self.assertEqual(r.fan, "off")

    def test_sensor_fault_forces_fans_on_and_recovery(self):
        for text, code in ((w1(25000, crc="NO"), "cabinet_sensor_crc"),
                           ("junk", "cabinet_sensor_malformed"),
                           (w1(85000), "cabinet_sensor_power_on_value"),
                           (w1(90000), "cabinet_sensor_out_of_range")):
            r = self.rig()
            self.cool_off(r)
            r.step(5, text=text)
            self.assertEqual(r.fan, "on", code)
            self.assertEqual(r.snap["lastTransitionReason"], "temp_read_failed")
            self.assertEqual(r.snap["fault"], code)
            self.assertIsNone(r.snap["cabinetTempC"])
            r.step(5, cabinet=25.0)             # recovered: fault clears, cooldown runs, then off
            self.assertIsNone(r.snap["fault"])
            self.assertEqual(r.fan, "on")
            r.step(125, cabinet=25.0)
            self.assertEqual(r.fan, "off")

    def test_unplugged_probe_forces_fans_on(self):
        r = self.rig()
        self.cool_off(r)
        r.w1.remove(SID)
        r.step(5)
        self.assertEqual(r.fan, "on")
        self.assertEqual(r.snap["fault"], "cabinet_sensor_missing")

    def test_cpu_is_a_second_demand_but_never_relabelled_as_cabinet(self):
        r = self.rig()
        self.cool_off(r)
        r.cpu = 72.0
        r.step(5)
        self.assertEqual(r.fan, "on")
        self.assertEqual(r.snap["lastTransitionReason"], "cpu_temp_high")
        self.assertEqual((r.snap["cpuTempC"], r.snap["cabinetTempC"]), (72.0, 25.0))
        r.cpu = 67.0                             # within 5 C of the CPU limit: holds the cooldown
        r.step(300)
        self.assertEqual(r.fan, "on")
        r.cpu = 50.0
        r.step(5)
        r.step(125)
        self.assertEqual(r.fan, "off")

    def test_cpu_read_failure_is_reported_but_does_not_drive_the_fan(self):
        r = self.rig()
        self.cool_off(r)
        r.cpu = OSError("no thermal zone")
        r.step(5)
        self.assertEqual(r.fan, "off")
        self.assertEqual(r.snap["fault"], "cpu_temp_read_failed")
        self.assertIsNone(r.snap["cpuTempC"])

    def test_off_override_is_cancelled_by_sensor_fault_and_cpu_heat(self):
        r = self.rig()
        r.ctl.set_override("off", 600)
        r.step(5)
        self.assertEqual(r.fan, "off")
        r.step(5, text="junk")
        self.assertEqual(r.fan, "on")
        self.assertEqual(r.snap["controlMode"], "auto")
        r.step(5, cabinet=25.0)
        r.ctl.set_override("off", 600)
        r.step(5)
        self.assertEqual(r.fan, "off")
        r.cpu = 75.0
        r.step(5)
        self.assertEqual(r.fan, "on")
        self.assertEqual(r.snap["lastTransitionReason"], "cpu_temp_high")

    def test_gpio_failure_is_telemetry_with_sensor_values_kept(self):
        r = self.rig()
        r.step(5, cabinet=26.0)
        r.backend.fail_write = True
        r.step(5, cabinet=36.0)
        s = r.snap
        self.assertIn("gpio_write_failed", s["fault"])
        self.assertEqual(s["cabinetTempC"], 36.0)
        self.assertEqual(s["tempSource"], "cabinet_ds18b20")

    def test_disabled_still_reports_cabinet_temperature(self):
        r = CabinetRig(self, enabled=False)
        r.ctl.start()
        r.step(5, cabinet=28.5)
        s = r.snap
        self.assertEqual(s["cabinetTempC"], 28.5)
        self.assertEqual(s["fanState"], "unknown")
        self.assertEqual(s["fault"], "fan_control_disabled")
        self.assertEqual(r.backend.open_calls, 0)


if __name__ == "__main__":
    unittest.main()
