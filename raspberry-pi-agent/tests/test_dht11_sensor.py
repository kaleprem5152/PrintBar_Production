"""
DHT11 cabinet sensor + controller tests (no hardware, no real sleeping).

A temporary directory stands in for /sys/bus/iio/devices. These tests do NOT prove the sensor, the kernel
driver or the cable work on the real kiosk.
"""
import errno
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
from temp_sensors import Dht11Sensor, SensorError, discover_dht11, parse_dht11  # noqa: E402
from thermal_controller import ThermalController  # noqa: E402
from test_thermal_controller import FakeTime  # noqa: E402


def iio_tree(test, devices):
    root = tempfile.mkdtemp()
    test.addCleanup(shutil.rmtree, root, True)
    for dev, name in devices.items():
        os.makedirs(os.path.join(root, dev))
        with open(os.path.join(root, dev, "name"), "w") as fh:
            fh.write(name + "\n")
    return root


class Feed:
    """Scripted in_temp_input: a millidegree string or an exception."""

    def __init__(self, value="25000\n"):
        self.value = value
        self.paths = []

    def __call__(self, path):
        self.paths.append(path)
        if isinstance(self.value, Exception):
            raise self.value
        return self.value


EIO = OSError(errno.EIO, "Input/output error")
NO_ANSWER = OSError(errno.ETIMEDOUT, "Connection timed out")


class Dht11SensorTests(unittest.TestCase):
    def setUp(self):
        self.root = iio_tree(self, {"iio:device0": "rp1-adc", "iio:device1": "dht11@4"})
        self.now = 1000.0
        self.feed = Feed()
        self.s = Dht11Sensor(self.root, read_file=self.feed, clock=lambda: self.now)

    def code(self, fn):
        with self.assertRaises(SensorError) as cm:
            fn()
        return cm.exception.code

    def test_finds_the_dht11_and_reads_it(self):
        self.assertEqual(discover_dht11(self.root), ["iio:device1"])
        self.assertEqual(self.s.read(), 25.0)
        self.assertEqual(self.feed.paths, [os.path.join(self.root, "iio:device1", "in_temp_input")])

    def test_missing_and_ambiguous(self):
        self.assertEqual(self.code(Dht11Sensor(self.root + "/nope").read), "cabinet_sensor_missing")
        two = iio_tree(self, {"iio:device0": "dht11@4", "iio:device1": "dht11@16"})
        self.assertEqual(self.code(Dht11Sensor(two).read), "cabinet_sensor_ambiguous")

    def test_parse_rejects_bad_values(self):
        self.assertEqual(parse_dht11("31400\n"), 31.4)
        self.assertEqual(self.code(lambda: parse_dht11("")), "cabinet_sensor_malformed")
        self.assertEqual(self.code(lambda: parse_dht11("61000")), "cabinet_sensor_out_of_range")
        self.assertEqual(self.code(lambda: parse_dht11("-100")), "cabinet_sensor_out_of_range")

    def test_no_hold_before_the_first_good_read(self):
        self.feed.value = EIO
        self.assertEqual(self.code(self.s.read), "cabinet_sensor_read_error")

    def test_failed_reads_reuse_the_last_value_for_at_most_30_s(self):
        self.s.read()
        self.feed.value = NO_ANSWER
        for _ in range(5):                       # repeated held reads must not extend the hold
            self.now += 5
            self.assertEqual(self.s.read(), 25.0)
        self.now += 5
        self.assertEqual(self.code(self.s.read), "cabinet_sensor_disconnected")
        self.feed.value = "27000"
        self.assertEqual(self.s.read(), 27.0)

    def test_hung_read_times_out_without_piling_up(self):
        release, calls = threading.Event(), []

        def slow(path):
            calls.append(path)
            release.wait(5)
            return "25000"

        s = Dht11Sensor(self.root, timeout_s=0.05, read_file=slow)
        self.assertEqual(self.code(s.read), "cabinet_sensor_timeout")
        self.assertEqual(self.code(s.read), "cabinet_sensor_timeout")
        self.assertEqual(len(calls), 1)
        release.set()


class Dht11ControllerTests(unittest.TestCase):
    def setUp(self):
        self.root = iio_tree(self, {"iio:device0": "dht11@4"})
        self.time = FakeTime()
        cfg = load_fan_config({"FAN_CONTROL_ENABLED": "true", "FAN_TEMP_SOURCE": "dht11",
                               "FAN_IIO_DEVICES_DIR": self.root, "FAN_RELAY_WIRING": "no"})
        self.assertEqual((cfg.on_temp_c, cfg.off_temp_c, cfg.warnings), (33.0, 28.0, []))
        driver = RelayDriver(FakeBackend(), cfg.gpio_pin, False, "no")
        self.ctl = ThermalController(cfg, driver=driver, cpu_reader=lambda: 45.0,
                                     clock=self.time.mono, wall_clock=self.time.wall)
        self.ctl.start()

    def step(self, seconds, text=None):
        if text is not None:
            with open(os.path.join(self.root, "iio:device0", "in_temp_input"), "w") as fh:
                fh.write(text)
        self.time.advance(seconds)
        self.ctl.tick(False)
        return self.ctl.snapshot()

    def test_policy_and_telemetry(self):
        s = self.step(200, "25000")
        self.assertEqual((s["fanState"], s["cabinetTempC"], s["tempSource"], s["fault"]),
                         ("off", 25.0, "cabinet_dht11", None))
        self.assertEqual(self.step(5, "33000")["lastTransitionReason"], "temp_high")

    def test_one_bad_read_does_not_start_the_fans_but_a_dead_sensor_does(self):
        self.assertEqual(self.step(200, "25000")["fanState"], "off")
        s = self.step(5, "garbage")
        self.assertEqual((s["fanState"], s["fault"]), ("off", None))
        s = self.step(30)
        self.assertEqual((s["fanState"], s["fault"], s["cabinetTempC"]), ("on", "cabinet_sensor_malformed", None))

    def test_default_source_is_still_ds18b20(self):
        self.assertEqual(load_fan_config({}).temp_source, "ds18b20")
        self.assertEqual(FanConfig().temp_source, "cpu")


if __name__ == "__main__":
    unittest.main()
