"""
Temperature inputs for the fan controller.

Three sources, never mixed up:
  * CABINET air temperature from one DS18B20 probe on the Linux 1-Wire bus (the intended control input,
    FAN_TEMP_SOURCE=ds18b20). The kernel exposes it as /sys/bus/w1/devices/28-xxxxxxxxxxxx/w1_slave once the
    `w1-gpio` overlay is enabled (install.sh adds `dtoverlay=w1-gpio,gpiopin=4` to config.txt).
  * CABINET air temperature from one DHT11 (FAN_TEMP_SOURCE=dht11), read by the kernel's dht11 driver and exposed
    as /sys/bus/iio/devices/iio:deviceN/in_temp_input once `dtoverlay=dht11,gpiopin=4` is active. The driver
    checks the DHT11 checksum. Single reads fail now and then by design of the sensor, see Dht11Sensor.
  * Raspberry Pi CPU temperature from a sysfs thermal zone (read_cpu_temp_c in thermal_controller.py).

Every cabinet-sensor problem raises SensorError with a short, stable `code` that goes into the heartbeat `fault`
string, so the dashboard says WHAT is wrong with the probe. The controller turns any SensorError into
"fans ON" (fail-safe).

w1_slave format (two lines; the first ends with the CRC verdict, the second carries millidegrees C):
    72 01 4b 46 7f ff 0e 10 57 : crc=57 YES
    72 01 4b 46 7f ff 0e 10 57 t=23125
"""
from __future__ import annotations

import errno
import os
import re
import threading
import time
from typing import Callable, List, Optional

DEFAULT_W1_DEVICES_DIR = "/sys/bus/w1/devices"
DS18B20_FAMILY_PREFIX = "28-"
DS18B20_ID_RE = re.compile(r"^28-[0-9a-f]{12}$")

# Plausible CABINET air range. Anything outside is a wiring/sensor problem, not a real cabinet reading.
CABINET_PLAUSIBLE_MIN_C = -10.0
CABINET_PLAUSIBLE_MAX_C = 80.0
# 85.000 C is the DS18B20 power-on-reset register value: it means "no conversion happened" (power dip,
# parasitic power, weak pull-up), never a real measurement here.
DS18B20_POWER_ON_RESET_MILLI_C = 85000
DEFAULT_IIO_DEVICES_DIR = "/sys/bus/iio/devices"
DHT11_NAME_PREFIX = "dht11"            # the driver names the device after its overlay node, e.g. "dht11@4"
# The DHT11 is specified for 0..50 C. A little headroom, then the reading is not trusted (fans ON).
DHT11_PLAUSIBLE_MIN_C = 0.0
DHT11_PLAUSIBLE_MAX_C = 60.0
# One failed DHT11 read is normal. The last good value is reused for at most this long, then it is a fault.
DHT11_MAX_HOLD_S = 30.0
DEFAULT_READ_TIMEOUT_S = 3.0           # a normal 12-bit conversion takes ~0.75 s

_HEX_BYTES_RE = re.compile(r"^(?:[0-9a-f]{2} ){9}")


class SensorError(Exception):
    """A temperature reading that must not be trusted. `code` is reported in telemetry."""

    def __init__(self, code: str, detail: str = ""):
        super().__init__(f"{code}: {detail}" if detail else code)
        self.code = code
        self.detail = detail


def discover_ds18b20(devices_dir: str = DEFAULT_W1_DEVICES_DIR) -> List[str]:
    """Sorted ids (28-xxxxxxxxxxxx) of DS18B20 probes the kernel currently sees. [] if 1-Wire is off."""
    try:
        names = os.listdir(devices_dir)
    except OSError:
        return []
    return sorted(n for n in names if n.startswith(DS18B20_FAMILY_PREFIX))


def parse_w1_slave(text: str) -> float:
    """Parse w1_slave content into degrees C. Raises SensorError (crc / malformed / range / reset value)."""
    lines = [ln.strip().lower() for ln in text.strip().splitlines() if ln.strip()]
    if len(lines) < 2:
        raise SensorError("cabinet_sensor_malformed", f"expected 2 lines, got {len(lines)}")
    first, second = lines[0], lines[1]
    if not first.endswith("yes"):
        if first.endswith("no"):
            raise SensorError("cabinet_sensor_crc", "CRC check failed (noise, long cable or weak pull-up)")
        raise SensorError("cabinet_sensor_malformed", "first line has no CRC verdict")
    if not _HEX_BYTES_RE.match(first + " ") or not _HEX_BYTES_RE.match(second + " "):
        raise SensorError("cabinet_sensor_malformed", "scratchpad bytes missing")
    if first.startswith("00 00 00 00 00 00 00 00 00") or first.startswith("ff ff ff ff ff ff ff ff ff"):
        # An all-zero scratchpad passes the CRC (crc=00 YES) and reads 0 C: classic broken DATA wire.
        raise SensorError("cabinet_sensor_disconnected", "scratchpad is all 00/ff (DATA line open or shorted)")
    m = re.search(r"t=(-?\d+)\s*$", second)
    if not m:
        raise SensorError("cabinet_sensor_malformed", "no t= value")
    milli = int(m.group(1))
    if milli == DS18B20_POWER_ON_RESET_MILLI_C:
        raise SensorError("cabinet_sensor_power_on_value", "85.000 C power-on-reset value (no conversion)")
    value = milli / 1000.0
    if value < CABINET_PLAUSIBLE_MIN_C or value > CABINET_PLAUSIBLE_MAX_C:
        raise SensorError(
            "cabinet_sensor_out_of_range",
            f"{value} C outside {CABINET_PLAUSIBLE_MIN_C}..{CABINET_PLAUSIBLE_MAX_C} C",
        )
    return value


def _read_text(path: str) -> str:
    with open(path, "r", encoding="ascii", errors="replace") as fh:
        return fh.read()


class CabinetSensor:
    """One DS18B20 cabinet-air probe. `read()` returns degrees C or raises SensorError.

    The device directory is resolved on every read, so a probe plugged in after boot is picked up and an
    unplugged probe is reported at once. With no configured id exactly one probe must be present: two or more
    is refused (`cabinet_sensor_ambiguous`) instead of guessing which one is the cabinet probe.

    The sysfs read blocks the caller during the conversion. It runs on a helper thread with a timeout so a
    hung bus becomes a `cabinet_sensor_timeout` fault (fans ON) instead of freezing the control loop. While a
    timed-out read is still blocked no second read is started.
    """

    def __init__(
        self,
        devices_dir: str = DEFAULT_W1_DEVICES_DIR,
        sensor_id: Optional[str] = None,
        timeout_s: float = DEFAULT_READ_TIMEOUT_S,
        read_file: Callable[[str], str] = _read_text,
    ):
        self.devices_dir = devices_dir
        self.sensor_id = sensor_id or None
        self.timeout_s = timeout_s
        self._read_file = read_file
        self._blocked = threading.Event()
        self.last_id: Optional[str] = None

    def resolve(self) -> str:
        if self.sensor_id:
            if not os.path.isdir(os.path.join(self.devices_dir, self.sensor_id)):
                found = discover_ds18b20(self.devices_dir)
                raise SensorError(
                    "cabinet_sensor_missing",
                    f"configured FAN_DS18B20_ID={self.sensor_id} not on the 1-Wire bus (found: {found or 'none'})",
                )
            return self.sensor_id
        found = discover_ds18b20(self.devices_dir)
        if not found:
            hint = "" if os.path.isdir(self.devices_dir) else f" ({self.devices_dir} absent: 1-Wire not enabled?)"
            raise SensorError("cabinet_sensor_missing", "no DS18B20 on the 1-Wire bus" + hint)
        if len(found) > 1:
            raise SensorError(
                "cabinet_sensor_ambiguous",
                f"{len(found)} DS18B20 probes found {found}: set FAN_DS18B20_ID to the cabinet probe",
            )
        return found[0]

    def read(self) -> float:
        if self._blocked.is_set():
            raise SensorError("cabinet_sensor_timeout", "previous read is still blocked on the 1-Wire bus")
        sid = self.resolve()
        self.last_id = sid
        path = os.path.join(self.devices_dir, sid, "w1_slave")
        box: dict = {}

        def work() -> None:
            try:
                box["text"] = self._read_file(path)
            except BaseException as exc:  # noqa: BLE001 - reported below
                box["error"] = exc
            finally:
                self._blocked.clear()

        self._blocked.set()
        t = threading.Thread(target=work, name="ds18b20-read", daemon=True)
        t.start()
        t.join(self.timeout_s)
        if t.is_alive():
            raise SensorError("cabinet_sensor_timeout", f"no answer within {self.timeout_s:g} s")
        if "error" in box:
            exc = box["error"]
            if isinstance(exc, FileNotFoundError):
                raise SensorError("cabinet_sensor_missing", f"{path} disappeared")
            raise SensorError("cabinet_sensor_read_error", str(exc))
        return parse_w1_slave(box.get("text", ""))


def discover_dht11(devices_dir: str = DEFAULT_IIO_DEVICES_DIR) -> List[str]:
    """Sorted IIO device names (iio:deviceN) that the kernel dht11 driver created. [] if the overlay is off."""
    found = []
    try:
        names = os.listdir(devices_dir)
    except OSError:
        return []
    for n in names:
        try:
            if _read_text(os.path.join(devices_dir, n, "name")).strip().startswith(DHT11_NAME_PREFIX):
                found.append(n)
        except OSError:
            continue
    return sorted(found)


def parse_dht11(text: str) -> float:
    """Parse in_temp_input (millidegrees C). Raises SensorError (malformed / range)."""
    try:
        milli = int(text.strip())
    except ValueError:
        raise SensorError("cabinet_sensor_malformed", f"in_temp_input is {text.strip()[:40]!r}") from None
    value = milli / 1000.0
    if value < DHT11_PLAUSIBLE_MIN_C or value > DHT11_PLAUSIBLE_MAX_C:
        raise SensorError(
            "cabinet_sensor_out_of_range",
            f"{value} C outside {DHT11_PLAUSIBLE_MIN_C}..{DHT11_PLAUSIBLE_MAX_C} C",
        )
    return value


class Dht11Sensor:
    """One DHT11 cabinet-air sensor behind the kernel driver. `read()` returns degrees C or raises SensorError.

    The kernel device exists as soon as the overlay is loaded, even with no sensor wired, so an unplugged sensor
    shows up as failed reads and not as a missing device.

    A DHT11 read is timing sensitive and fails occasionally (EIO / ETIMEDOUT) on a healthy sensor. A failed
    read therefore returns the last good value while that is younger than `max_hold_s`; after that the error is
    raised (fans ON). There is no hold before the first good read, and a held value never extends its own age.
    Like CabinetSensor, the blocking read runs on a helper thread with a timeout.
    """

    def __init__(
        self,
        devices_dir: str = DEFAULT_IIO_DEVICES_DIR,
        timeout_s: float = DEFAULT_READ_TIMEOUT_S,
        max_hold_s: float = DHT11_MAX_HOLD_S,
        read_file: Callable[[str], str] = _read_text,
        clock: Callable[[], float] = time.monotonic,
    ):
        self.devices_dir = devices_dir
        self.timeout_s = timeout_s
        self.max_hold_s = max_hold_s
        self._read_file = read_file
        self._clock = clock
        self._blocked = threading.Event()
        self._last_good: Optional[float] = None
        self._last_good_at = 0.0
        self.last_id: Optional[str] = None

    def read(self) -> float:
        try:
            value = self.read_once()
        except SensorError:
            if self._last_good is not None and self._clock() - self._last_good_at < self.max_hold_s:
                return self._last_good
            raise
        self._last_good, self._last_good_at = value, self._clock()
        return value

    def read_once(self) -> float:
        """One attempt, no reuse of older values."""
        if self._blocked.is_set():
            raise SensorError("cabinet_sensor_timeout", "previous DHT11 read is still blocked")
        found = discover_dht11(self.devices_dir)
        if not found:
            raise SensorError(
                "cabinet_sensor_missing",
                "no DHT11 device (dtoverlay=dht11,gpiopin=4 not active: re-run install.sh and reboot)",
            )
        if len(found) > 1:
            raise SensorError("cabinet_sensor_ambiguous", f"{len(found)} DHT11 devices found {found}: keep one overlay")
        self.last_id = found[0]
        path = os.path.join(self.devices_dir, found[0], "in_temp_input")
        box: dict = {}

        def work() -> None:
            try:
                box["text"] = self._read_file(path)
            except BaseException as exc:  # noqa: BLE001 - reported below
                box["error"] = exc
            finally:
                self._blocked.clear()

        self._blocked.set()
        t = threading.Thread(target=work, name="dht11-read", daemon=True)
        t.start()
        t.join(self.timeout_s)
        if t.is_alive():
            raise SensorError("cabinet_sensor_timeout", f"no answer within {self.timeout_s:g} s")
        if "error" in box:
            exc = box["error"]
            if isinstance(exc, OSError) and exc.errno == errno.ETIMEDOUT:
                raise SensorError("cabinet_sensor_disconnected", "DHT11 did not answer (check wiring and pull-up)")
            raise SensorError("cabinet_sensor_read_error", str(exc))
        return parse_dht11(box.get("text", ""))
