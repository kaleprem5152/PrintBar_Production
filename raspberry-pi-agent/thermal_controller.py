"""
Thermal controller: decides when the cabinet fans (one relay, two AC fans) run.

Policy (fail-safe towards ventilation):
  ON   when a print job is active  OR  CPU temp >= FAN_ON_TEMP_C (65 C)
  ON   when the temperature cannot be read (fault 'temp_read_failed' is recorded)
  OFF  only when NO job is active AND temp < FAN_OFF_TEMP_C (55 C) AND the cooldown
       (FAN_COOLDOWN_SECONDS, default 120 s) has elapsed since the last moment any ON-demand existed.
  Between 55 and 65 C the previous state is kept (hysteresis).

Manual override: time limited, in memory only (an agent restart returns to automatic), capped by
FAN_OVERRIDE_MAX_SECONDS. An override to OFF is cancelled immediately when a job is active, when the
temperature is >= the ON threshold, or when the temperature cannot be read. There is no permanent
fan-disable anywhere.

Failure handling: tick() NEVER raises. A GPIO/relay problem becomes a fault string that the agent
reports in telemetry; the print path is not touched. Startup drives the fan ON (known, safe state) and
starts the cooldown timer, so a restart does not flap the fan. Shutdown drives the fan ON before the
line is released.

The class is pure with respect to time and hardware: clock, wall clock, temperature reader and relay
driver are injected, so tests need no sleeps and no GPIO.
"""
from __future__ import annotations

import json
import logging
import math
import threading
import time
from datetime import datetime, timezone
from typing import Any, Callable, Dict, List, Optional

from fan_config import FanConfig
from gpio_manager import GpioError, GpioVerifyError, RelayDriver, create_backend

logger = logging.getLogger("printbar.thermal")

TEMP_PLAUSIBLE_MIN_C = -20.0
TEMP_PLAUSIBLE_MAX_C = 125.0
GPIO_REOPEN_INTERVAL_S = 30.0
STALL_MIN_S = 30.0


def read_cpu_temp_c(path: str) -> float:
    """Read a sysfs thermal zone (millidegrees C). Raises on any problem or implausible value."""
    with open(path, "r", encoding="ascii") as fh:
        raw = fh.read().strip()
    value = float(raw) / 1000.0
    if math.isnan(value) or value < TEMP_PLAUSIBLE_MIN_C or value > TEMP_PLAUSIBLE_MAX_C:
        raise ValueError(f"implausible CPU temperature {value}")
    return value


def _iso(dt: Optional[datetime]) -> Optional[str]:
    if dt is None:
        return None
    return dt.astimezone(timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.") + f"{dt.microsecond // 1000:03d}Z"


def _utcnow() -> datetime:
    return datetime.now(timezone.utc)


class ThermalController:
    def __init__(
        self,
        config: FanConfig,
        driver: Optional[RelayDriver] = None,
        temp_reader: Optional[Callable[[], float]] = None,
        clock: Callable[[], float] = time.monotonic,
        wall_clock: Callable[[], datetime] = _utcnow,
    ):
        self.cfg = config
        self._driver = driver
        self._temp_reader = temp_reader or (lambda: read_cpu_temp_c(config.sensor_path))
        self._clock = clock
        self._wall = wall_clock
        self._lock = threading.RLock()

        self._started = False
        self._start_mono = clock()
        self._last_block_mono = clock()
        self._last_tick_mono: Optional[float] = None
        self._telemetry_wall: Optional[datetime] = None
        self._last_temp: Optional[float] = None
        self._last_job_active = False
        self._temp_fault = False
        self._gpio_fault: Optional[str] = None       # 'gpio_unavailable' | 'gpio_write_failed'
        self._config_fault: Optional[str] = None     # 'fake_backend_in_production'
        self._next_reopen_mono = 0.0
        self._override: Optional[Dict[str, Any]] = None   # {state, expires_mono, set_wall}
        self._last_transition_wall: Optional[datetime] = None
        self._last_transition_reason: Optional[str] = None
        self._last_logged_fault: Optional[str] = None
        self._confirmed: Optional[bool] = None       # last confirmed relay state (True = fan on)
        self._stopped = False

    # ------------------------------------------------------------------ logging
    def _log(self, event: str, level: int = logging.INFO, **fields: Any) -> None:
        rec = {"event": event, "at": _iso(self._wall())}
        rec.update(fields)
        logger.log(level, "fan %s", json.dumps(rec, sort_keys=True, default=str))

    # ------------------------------------------------------------------ lifecycle
    def start(self) -> None:
        """Safe startup: line claimed already driving the fan ON; cooldown timer starts now."""
        with self._lock:
            self._started = True
            self._stopped = False
            self._start_mono = self._clock()
            self._last_block_mono = self._start_mono
            for w in self.cfg.warnings:
                self._log("config_warning", logging.WARNING, detail=w)
            if not self.cfg.enabled:
                self._log("disabled", logging.WARNING,
                          detail="FAN_CONTROL_ENABLED is false: relay is NOT driven, temperature is still reported")
                return
            if self.cfg.backend == "fake" and self.cfg.production and self._driver is None:
                self._config_fault = "fake_backend_in_production"
                self._log("config_fault", logging.CRITICAL, detail="fake GPIO backend refused in PRODUCTION_MODE")
                return
            if self._driver is None:
                backend = create_backend(self.cfg.backend, self.cfg.gpio_chip)
                self._driver = RelayDriver(backend, self.cfg.gpio_pin, self.cfg.active_low, self.cfg.wiring)
            self._try_open("startup_safe_default")

    def _try_open(self, reason: str) -> bool:
        assert self._driver is not None
        try:
            self._driver.open(initial_fan_on=True)
        except GpioError as exc:
            # A read-back mismatch is "the relay does not follow the drive", not "the line is missing".
            self._gpio_fault = "gpio_write_failed" if isinstance(exc, GpioVerifyError) else "gpio_unavailable"
            self._next_reopen_mono = self._clock() + GPIO_REOPEN_INTERVAL_S
            self._log("gpio_open_failed", logging.ERROR, error=str(exc), retry_in_s=GPIO_REOPEN_INTERVAL_S)
            return False
        self._gpio_fault = None
        self._record_transition(True, reason)
        return True

    def shutdown(self) -> None:
        """Safe shutdown: fan ON, then release the line. Idempotent, never raises."""
        with self._lock:
            if self._stopped:
                return
            self._stopped = True
            self._override = None
            if self._driver is not None and self.cfg.enabled:
                written, err = self._driver.close(final_fan_on=True)
                if written:
                    self._record_transition(True, "shutdown_safe_on")
                else:
                    self._log("shutdown_write_failed", logging.ERROR, error=err)
                self._confirmed = None
                self._log("released", detail="line released; pin state after release is hardware-defined")

    # ------------------------------------------------------------------ override
    def set_override(self, state: str, duration_s: float) -> Dict[str, Any]:
        """Time-limited manual override. Returns {ok, ...}. Never permanent."""
        with self._lock:
            if state not in ("on", "off"):
                return {"ok": False, "error": "state must be 'on' or 'off'"}
            try:
                dur = float(duration_s)
            except (TypeError, ValueError):
                return {"ok": False, "error": "duration must be a number of seconds"}
            if math.isnan(dur) or dur <= 0:
                return {"ok": False, "error": "duration must be > 0 seconds"}
            if not self.cfg.enabled:
                return {"ok": False, "error": "fan control is disabled (FAN_CONTROL_ENABLED=false)"}
            clamped = min(dur, float(self.cfg.override_max_s))
            now = self._clock()
            self._override = {"state": state, "expires_mono": now + clamped, "set_wall": self._wall()}
            self._log("override_set", state=state, seconds=round(clamped, 1), clamped=clamped < dur)
            return {"ok": True, "state": state, "seconds": round(clamped, 1), "clamped": clamped < dur}

    def clear_override(self) -> bool:
        with self._lock:
            had = self._override is not None
            if had:
                self._log("override_cleared", reason="operator")
            self._override = None
            return had

    def _override_active(self, now: float) -> bool:
        return self._override is not None and now < self._override["expires_mono"]

    # ------------------------------------------------------------------ decision
    def _read_temp(self) -> Optional[float]:
        try:
            value = float(self._temp_reader())
            if math.isnan(value) or value < TEMP_PLAUSIBLE_MIN_C or value > TEMP_PLAUSIBLE_MAX_C:
                raise ValueError(f"implausible temperature {value}")
            self._temp_fault = False
            return value
        except Exception as exc:
            if not self._temp_fault:
                self._log("temp_read_failed", logging.ERROR, error=str(exc))
            self._temp_fault = True
            return None

    def _current_on(self) -> Optional[bool]:
        if self._driver is not None and self._driver.is_open:
            return self._driver.fan_on
        return None

    def _decide(self, job_active: bool, temp: Optional[float], now: float) -> "tuple[bool, str]":
        cfg = self.cfg
        blocked = job_active or temp is None or temp >= cfg.off_temp_c
        if blocked:
            self._last_block_mono = now

        # --- override handling (with safety pre-emption of an OFF override) ---
        if self._override is not None:
            if now >= self._override["expires_mono"]:
                self._log("override_expired", state=self._override["state"])
                self._override = None
            elif self._override["state"] == "on":
                return True, "override_on"
            else:
                why = None
                if job_active:
                    why = "print_job_active"
                elif temp is None:
                    why = "temp_read_failed"
                elif temp >= cfg.on_temp_c:
                    why = "temp_high"
                if why:
                    self._log("override_cancelled", logging.WARNING, state="off", reason=why)
                    self._override = None
                else:
                    return False, "override_off"

        # --- automatic policy ---
        if job_active:
            return True, "print_job_active"
        if temp is None:
            return True, "temp_read_failed"
        if temp >= cfg.on_temp_c:
            return True, "temp_high"
        current = self._current_on()
        if temp >= cfg.off_temp_c:
            return (current is not False), "hysteresis_band"
        # temp < off threshold, no job
        if current is False:
            return False, "idle_and_cool"
        if now - self._last_block_mono >= cfg.cooldown_s:
            return False, "idle_and_cool"
        return True, "cooldown_hold"

    def tick(self, job_active: bool, now: Optional[float] = None) -> None:
        """One control step. Never raises."""
        try:
            with self._lock:
                self._tick_locked(bool(job_active), self._clock() if now is None else now)
        except Exception as exc:  # last resort: a controller bug must not reach the print path
            logger.error("fan controller tick crashed: %s", exc, exc_info=True)
            try:
                self._gpio_fault = self._gpio_fault or "controller_error"
            except Exception:
                pass

    def _tick_locked(self, job_active: bool, now: float) -> None:
        self._last_tick_mono = now
        self._telemetry_wall = self._wall()
        self._last_job_active = job_active
        temp = self._read_temp()
        self._last_temp = temp

        if self._stopped or not self.cfg.enabled or self._config_fault or self._driver is None:
            # Temperature is still reported; no relay is driven.
            self._log_fault_change()
            return

        want_on, reason = self._decide(job_active, temp, now)

        if not self._driver.is_open:
            if now >= self._next_reopen_mono:
                if not self._try_open("gpio_recovered"):
                    self._log_fault_change()
                    return
            else:
                self._log_fault_change()
                return

        try:
            self._driver.set_fan(want_on)      # idempotent re-assert every tick
            self._gpio_fault = None
        except GpioError as exc:
            if self._gpio_fault != "gpio_write_failed":
                self._log("gpio_write_failed", logging.ERROR, error=str(exc), wanted_on=want_on)
            self._gpio_fault = "gpio_write_failed"
            self._confirmed = None
            self._log_fault_change()
            return

        if self._confirmed is not want_on:
            self._record_transition(want_on, reason, temp=temp, job_active=job_active)
        self._log_fault_change()

    def _record_transition(self, fan_on: bool, reason: str, **ctx: Any) -> None:
        prev = self._confirmed
        self._confirmed = fan_on
        self._last_transition_wall = self._wall()
        self._last_transition_reason = reason
        self._log(
            "transition",
            **{"from": "unknown" if prev is None else ("on" if prev else "off"),
               "to": "on" if fan_on else "off", "reason": reason,
               "mode": "override" if self._override is not None else "auto", **ctx},
        )

    def _log_fault_change(self) -> None:
        fault = self._fault_string(self._clock(), include_stall=False)
        if fault != self._last_logged_fault:
            self._last_logged_fault = fault
            if fault:
                self._log("fault", logging.ERROR, fault=fault)
            else:
                self._log("fault_cleared")

    # ------------------------------------------------------------------ telemetry
    def _fault_string(self, now: float, include_stall: bool = True) -> Optional[str]:
        faults: List[str] = []
        if not self.cfg.enabled:
            faults.append("fan_control_disabled")
        if self._config_fault:
            faults.append(self._config_fault)
        if self._gpio_fault:
            faults.append(self._gpio_fault)
        if self._temp_fault:
            faults.append("temp_read_failed")
        if include_stall and self._started and self.cfg.enabled and not self._stopped:
            ref = self._last_tick_mono if self._last_tick_mono is not None else self._start_mono
            if now - ref > max(STALL_MIN_S, 6 * self.cfg.interval_s):
                faults.append("controller_stalled")
        return ",".join(faults) if faults else None

    def snapshot(self) -> Dict[str, Any]:
        """The `thermal` object sent in the heartbeat (see README for the contract)."""
        with self._lock:
            now = self._clock()
            drv_state = self._current_on() if (self.cfg.enabled and not self._stopped) else None
            fan_state = "unknown" if drv_state is None else ("on" if drv_state else "off")
            return {
                "cpuTempC": None if self._last_temp is None else round(self._last_temp, 1),
                "fanState": fan_state,
                "controlMode": "override" if self._override_active(now) else "auto",
                "lastTransitionAt": _iso(self._last_transition_wall),
                "lastTransitionReason": self._last_transition_reason,
                "activeJob": bool(self._last_job_active),
                "fault": self._fault_string(now),
                "telemetryAt": _iso(self._telemetry_wall or self._wall()),
            }

    # ------------------------------------------------------------------ thread helper
    def run_loop(self, stop_event: threading.Event, job_active_fn: Callable[[], bool]) -> None:
        """Blocking loop for a daemon thread inside the agent process (no second service)."""
        while not stop_event.is_set():
            try:
                active = bool(job_active_fn())
            except Exception:
                active = True  # cannot tell -> keep the fan on
            self.tick(active)
            stop_event.wait(self.cfg.interval_s)
