"""
Fan-control configuration (environment driven, validated, safe defaults).

Hardware context: two AC fans (Ceyone FM12038A2HSL) switched TOGETHER by ONE isolated relay that is
driven from ONE Raspberry Pi 5 GPIO pin. Mains never touches the GPIO (see docs/FAN_CONTROL.md).
The control temperature is CABINET AIR from one DS18B20 probe on GPIO4 (FAN_TEMP_SOURCE=ds18b20, default).
FAN_TEMP_SOURCE=dht11 reads the same cabinet air from a DHT11 on the same GPIO4 wiring instead.
FAN_TEMP_SOURCE=cpu keeps the older behaviour (Pi CPU thermal zone as the control input).

Rules of this module:
  * Never raises and never exits: an invalid value falls back to its safe default and a warning is
    recorded (and logged by the caller). A bad env file must not stop the print agent.
  * There is deliberately NO setting that holds the fan OFF permanently. Every "off" path in the
    controller is bounded by a temperature ceiling, a print-job interlock and an expiring override.
  * Values are read inside load_fan_config() (not at import time) so tests can vary the environment.
"""
from __future__ import annotations

import os
import re
from dataclasses import dataclass, field
from typing import List, Mapping, Optional

# ---- defaults (also documented in .env.example and README) ---------------------------------------
DEFAULT_ENABLED = False                 # off until the relay is commissioned (docs/HARDWARE_COMMISSIONING.md)
DEFAULT_BACKEND = "lgpio"               # lgpio | fake
DEFAULT_GPIO_CHIP = 0                   # UNVERIFIED: some Pi 5 kernels expose the 40-pin header as gpiochip4
DEFAULT_GPIO_PIN = 17                   # BCM numbering (physical pin 11)
# True: GPIO LOW energises the relay coil. The kiosk's chosen board (generic 4-channel 5V module with Songle
# SRD-05VDC-SL-C relays, header Vcc/In1-In4/Gnd) is a low-level-trigger type, so True is the default.
# UNVERIFIED on the actual board: commissioning measures it (docs/FAN_CONTROL.md section 3a).
DEFAULT_ACTIVE_LOW = True
DEFAULT_WIRING = "nc"                   # nc: fan ON when relay de-energised (fail-safe); no: fan ON when energised
DEFAULT_TEMP_SOURCE = "ds18b20"        # ds18b20 | dht11 (cabinet air) | cpu (Pi CPU thermal zone)
# PROVISIONAL cabinet-air thresholds: conservative because the printers' own ambient limits are low (check each
# printer's manual). They are NOT validated limits: tune them after the sustained-printing heat test.
DEFAULT_CABINET_ON_TEMP_C = 35.0
DEFAULT_CABINET_OFF_TEMP_C = 30.0
# DHT11: accuracy is about +/-2 C, so both thresholds sit 2 C lower to still switch on by a true 35 C.
DEFAULT_DHT11_ON_TEMP_C = 33.0
DEFAULT_DHT11_OFF_TEMP_C = 28.0
# Inherited CPU-thermal-zone thresholds (used only with FAN_TEMP_SOURCE=cpu).
DEFAULT_ON_TEMP_C = 65.0
DEFAULT_OFF_TEMP_C = 55.0
# With the cabinet probe as control input the CPU is still watched: at/above this the fans run anyway.
DEFAULT_CPU_ON_TEMP_C = 70.0
# Control board only: the probe touching the printer's case. PROVISIONAL, like the cabinet values above.
DEFAULT_PRINTER_ON_TEMP_C = 45.0
DEFAULT_PRINTER_OFF_TEMP_C = 40.0
DEFAULT_W1_DEVICES_DIR = "/sys/bus/w1/devices"
DEFAULT_IIO_DEVICES_DIR = "/sys/bus/iio/devices"
DEFAULT_COOLDOWN_S = 120
DEFAULT_INTERVAL_S = 5
DEFAULT_OVERRIDE_MAX_S = 1800
DEFAULT_SENSOR_PATH = "/sys/class/thermal/thermal_zone0/temp"

# ---- hard bounds ---------------------------------------------------------------------------------
TEMP_MIN_C, TEMP_MAX_C = 20.0, 85.0     # thresholds outside this window are refused
CPU_ON_MIN_C, CPU_ON_MAX_C = 50.0, 85.0
MIN_HYSTERESIS_C = 2.0                  # ON threshold must exceed OFF threshold by at least this
COOLDOWN_MAX_S = 3600
INTERVAL_MIN_S, INTERVAL_MAX_S = 1, 60
OVERRIDE_MAX_CAP_S = 3600               # an override can never be configured longer than 1 hour
OVERRIDE_MIN_S = 30
GPIO_PIN_MIN, GPIO_PIN_MAX = 2, 27      # usable BCM GPIOs on the 40-pin header (0/1 are the ID EEPROM)
VALID_BACKENDS = ("lgpio", "fake", "board")   # board: the relay on the control board (board_link.py)
VALID_WIRING = ("nc", "no")
CABINET_TEMP_SOURCES = ("ds18b20", "dht11", "board")
VALID_TEMP_SOURCES = CABINET_TEMP_SOURCES + ("cpu",)   # board: kiosk air AND the probe touching the printer
DS18B20_ID_RE = re.compile(r"^28-[0-9a-f]{12}$")


@dataclass(frozen=True)
class FanConfig:
    enabled: bool = DEFAULT_ENABLED
    backend: str = DEFAULT_BACKEND
    gpio_chip: int = DEFAULT_GPIO_CHIP
    gpio_pin: int = DEFAULT_GPIO_PIN
    active_low: bool = DEFAULT_ACTIVE_LOW
    wiring: str = DEFAULT_WIRING
    on_temp_c: float = DEFAULT_ON_TEMP_C
    off_temp_c: float = DEFAULT_OFF_TEMP_C
    cooldown_s: int = DEFAULT_COOLDOWN_S
    interval_s: int = DEFAULT_INTERVAL_S
    override_max_s: int = DEFAULT_OVERRIDE_MAX_S
    sensor_path: str = DEFAULT_SENSOR_PATH     # CPU thermal zone (FAN_TEMP_SENSOR_PATH)
    # The bare dataclass defaults to the CPU source so its 65/55 defaults stay coherent (tests build it
    # directly). load_fan_config(), i.e. the real agent, defaults to "ds18b20".
    temp_source: str = "cpu"
    ds18b20_id: Optional[str] = None
    w1_devices_dir: str = DEFAULT_W1_DEVICES_DIR
    iio_devices_dir: str = DEFAULT_IIO_DEVICES_DIR
    cpu_on_temp_c: float = DEFAULT_CPU_ON_TEMP_C
    printer_on_temp_c: float = DEFAULT_PRINTER_ON_TEMP_C
    printer_off_temp_c: float = DEFAULT_PRINTER_OFF_TEMP_C
    production: bool = False
    warnings: List[str] = field(default_factory=list, compare=False)


def _bool(env: Mapping[str, str], key: str, default: bool, warnings: List[str]) -> bool:
    raw = env.get(key)
    if raw is None or raw.strip() == "":
        return default
    v = raw.strip().lower()
    if v in ("1", "true", "yes", "on"):
        return True
    if v in ("0", "false", "no", "off"):
        return False
    warnings.append(f"{key}={raw!r} is not a boolean; using default {default}")
    return default


def _num(env: Mapping[str, str], key: str, default, lo, hi, warnings: List[str], as_int: bool):
    raw = env.get(key)
    if raw is None or raw.strip() == "":
        return default
    try:
        val = int(raw.strip()) if as_int else float(raw.strip())
    except ValueError:
        warnings.append(f"{key}={raw!r} is not a number; using default {default}")
        return default
    if val != val or val in (float("inf"), float("-inf")):  # NaN / inf
        warnings.append(f"{key}={raw!r} is not finite; using default {default}")
        return default
    if val < lo or val > hi:
        warnings.append(f"{key}={val} is outside [{lo}, {hi}]; using default {default}")
        return default
    return val


def _choice(env: Mapping[str, str], key: str, default: str, allowed, warnings: List[str]) -> str:
    raw = env.get(key)
    if raw is None or raw.strip() == "":
        return default
    v = raw.strip().lower()
    if v in allowed:
        return v
    warnings.append(f"{key}={raw!r} must be one of {list(allowed)}; using default {default!r}")
    return default


def load_fan_config(env: Optional[Mapping[str, str]] = None) -> FanConfig:
    """Build a validated FanConfig. Never raises."""
    e: Mapping[str, str] = os.environ if env is None else env
    w: List[str] = []

    enabled = _bool(e, "FAN_CONTROL_ENABLED", DEFAULT_ENABLED, w)
    backend = _choice(e, "FAN_GPIO_BACKEND", DEFAULT_BACKEND, VALID_BACKENDS, w)
    gpio_chip = _num(e, "FAN_GPIO_CHIP", DEFAULT_GPIO_CHIP, 0, 15, w, True)
    gpio_pin = _num(e, "FAN_GPIO_PIN", DEFAULT_GPIO_PIN, GPIO_PIN_MIN, GPIO_PIN_MAX, w, True)
    active_low = _bool(e, "FAN_RELAY_ACTIVE_LOW", DEFAULT_ACTIVE_LOW, w)
    wiring = _choice(e, "FAN_RELAY_WIRING", DEFAULT_WIRING, VALID_WIRING, w)

    source = _choice(e, "FAN_TEMP_SOURCE", DEFAULT_TEMP_SOURCE, VALID_TEMP_SOURCES, w)
    if source in ("ds18b20", "board"):
        d_on, d_off = DEFAULT_CABINET_ON_TEMP_C, DEFAULT_CABINET_OFF_TEMP_C
    elif source == "dht11":
        d_on, d_off = DEFAULT_DHT11_ON_TEMP_C, DEFAULT_DHT11_OFF_TEMP_C
    else:
        d_on, d_off = DEFAULT_ON_TEMP_C, DEFAULT_OFF_TEMP_C

    on_t = _num(e, "FAN_ON_TEMP_C", d_on, TEMP_MIN_C, TEMP_MAX_C, w, False)
    off_t = _num(e, "FAN_OFF_TEMP_C", d_off, TEMP_MIN_C, TEMP_MAX_C, w, False)
    if on_t - off_t < MIN_HYSTERESIS_C:
        w.append(
            f"FAN_ON_TEMP_C={on_t} must exceed FAN_OFF_TEMP_C={off_t} by at least {MIN_HYSTERESIS_C}; "
            f"using defaults {d_on}/{d_off}"
        )
        on_t, off_t = d_on, d_off
    p_on = _num(e, "FAN_PRINTER_ON_TEMP_C", DEFAULT_PRINTER_ON_TEMP_C, TEMP_MIN_C, TEMP_MAX_C, w, False)
    p_off = _num(e, "FAN_PRINTER_OFF_TEMP_C", DEFAULT_PRINTER_OFF_TEMP_C, TEMP_MIN_C, TEMP_MAX_C, w, False)
    if p_on - p_off < MIN_HYSTERESIS_C:
        w.append(f"FAN_PRINTER_ON_TEMP_C={p_on} must exceed FAN_PRINTER_OFF_TEMP_C={p_off} by at least "
                 f"{MIN_HYSTERESIS_C}; using defaults {DEFAULT_PRINTER_ON_TEMP_C}/{DEFAULT_PRINTER_OFF_TEMP_C}")
        p_on, p_off = DEFAULT_PRINTER_ON_TEMP_C, DEFAULT_PRINTER_OFF_TEMP_C
    if (source == "board" or backend == "board") and not _bool(e, "BOARD_ENABLED", False, []):
        w.append("FAN_TEMP_SOURCE / FAN_GPIO_BACKEND is 'board' but BOARD_ENABLED is false: run sudo printbar board setup")
    cpu_on = _num(e, "FAN_CPU_ON_TEMP_C", DEFAULT_CPU_ON_TEMP_C, CPU_ON_MIN_C, CPU_ON_MAX_C, w, False)

    ds_id_raw = (e.get("FAN_DS18B20_ID") or "").strip().lower()
    ds_id: Optional[str] = None
    if ds_id_raw:
        if DS18B20_ID_RE.match(ds_id_raw):
            ds_id = ds_id_raw
        else:
            w.append(f"FAN_DS18B20_ID={ds_id_raw!r} is not a DS18B20 id (28-xxxxxxxxxxxx); auto-detecting instead")
    w1_dir = (e.get("FAN_W1_DEVICES_DIR") or "").strip() or DEFAULT_W1_DEVICES_DIR
    iio_dir = (e.get("FAN_IIO_DEVICES_DIR") or "").strip() or DEFAULT_IIO_DEVICES_DIR

    cooldown = _num(e, "FAN_COOLDOWN_SECONDS", DEFAULT_COOLDOWN_S, 0, COOLDOWN_MAX_S, w, True)
    interval = _num(e, "FAN_CONTROL_INTERVAL_SECONDS", DEFAULT_INTERVAL_S, INTERVAL_MIN_S, INTERVAL_MAX_S, w, True)
    ov_max = _num(e, "FAN_OVERRIDE_MAX_SECONDS", DEFAULT_OVERRIDE_MAX_S, OVERRIDE_MIN_S, OVERRIDE_MAX_CAP_S, w, True)

    sensor = (e.get("FAN_TEMP_SENSOR_PATH") or "").strip() or DEFAULT_SENSOR_PATH
    production = _bool(e, "PRODUCTION_MODE", False, [])

    return FanConfig(
        enabled=enabled,
        backend=backend,
        gpio_chip=gpio_chip,
        gpio_pin=gpio_pin,
        active_low=active_low,
        wiring=wiring,
        on_temp_c=float(on_t),
        off_temp_c=float(off_t),
        cooldown_s=int(cooldown),
        interval_s=int(interval),
        override_max_s=int(ov_max),
        sensor_path=sensor,
        temp_source=source,
        ds18b20_id=ds_id,
        w1_devices_dir=w1_dir,
        iio_devices_dir=iio_dir,
        cpu_on_temp_c=float(cpu_on),
        printer_on_temp_c=float(p_on),
        printer_off_temp_c=float(p_off),
        production=production,
        warnings=w,
    )
