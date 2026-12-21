"""
Fan-control configuration (environment driven, validated, safe defaults).

Hardware context: two AC fans (Ceyone FM12038A2HSL) switched TOGETHER by ONE isolated relay that is
driven from ONE Raspberry Pi 5 GPIO pin. Mains never touches the GPIO (see docs/FAN_CONTROL.md).

Rules of this module:
  * Never raises and never exits: an invalid value falls back to its safe default and a warning is
    recorded (and logged by the caller). A bad env file must not stop the print agent.
  * There is deliberately NO setting that holds the fan OFF permanently. Every "off" path in the
    controller is bounded by a temperature ceiling, a print-job interlock and an expiring override.
  * Values are read inside load_fan_config() (not at import time) so tests can vary the environment.
"""
from __future__ import annotations

import os
from dataclasses import dataclass, field
from typing import List, Mapping, Optional

# ---- defaults (also documented in .env.example and README) ---------------------------------------
DEFAULT_ENABLED = False                 # off until the relay is commissioned (docs/HARDWARE_COMMISSIONING.md)
DEFAULT_BACKEND = "lgpio"               # lgpio | fake
DEFAULT_GPIO_CHIP = 0                   # UNVERIFIED: some Pi 5 kernels expose the 40-pin header as gpiochip4
DEFAULT_GPIO_PIN = 17                   # BCM numbering (physical pin 11)
DEFAULT_ACTIVE_LOW = False              # True: GPIO LOW energises the relay coil (many opto relay boards)
DEFAULT_WIRING = "nc"                   # nc: fan ON when relay de-energised (fail-safe); no: fan ON when energised
DEFAULT_ON_TEMP_C = 65.0
DEFAULT_OFF_TEMP_C = 55.0
DEFAULT_COOLDOWN_S = 120
DEFAULT_INTERVAL_S = 5
DEFAULT_OVERRIDE_MAX_S = 1800
DEFAULT_SENSOR_PATH = "/sys/class/thermal/thermal_zone0/temp"

# ---- hard bounds ---------------------------------------------------------------------------------
TEMP_MIN_C, TEMP_MAX_C = 30.0, 85.0     # thresholds outside this window are refused
MIN_HYSTERESIS_C = 2.0                  # ON threshold must exceed OFF threshold by at least this
COOLDOWN_MAX_S = 3600
INTERVAL_MIN_S, INTERVAL_MAX_S = 1, 60
OVERRIDE_MAX_CAP_S = 3600               # an override can never be configured longer than 1 hour
OVERRIDE_MIN_S = 30
GPIO_PIN_MIN, GPIO_PIN_MAX = 2, 27      # usable BCM GPIOs on the 40-pin header (0/1 are the ID EEPROM)
VALID_BACKENDS = ("lgpio", "fake")
VALID_WIRING = ("nc", "no")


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
    sensor_path: str = DEFAULT_SENSOR_PATH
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

    on_t = _num(e, "FAN_ON_TEMP_C", DEFAULT_ON_TEMP_C, TEMP_MIN_C, TEMP_MAX_C, w, False)
    off_t = _num(e, "FAN_OFF_TEMP_C", DEFAULT_OFF_TEMP_C, TEMP_MIN_C, TEMP_MAX_C, w, False)
    if on_t - off_t < MIN_HYSTERESIS_C:
        w.append(
            f"FAN_ON_TEMP_C={on_t} must exceed FAN_OFF_TEMP_C={off_t} by at least {MIN_HYSTERESIS_C}; "
            f"using defaults {DEFAULT_ON_TEMP_C}/{DEFAULT_OFF_TEMP_C}"
        )
        on_t, off_t = DEFAULT_ON_TEMP_C, DEFAULT_OFF_TEMP_C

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
        production=production,
        warnings=w,
    )
