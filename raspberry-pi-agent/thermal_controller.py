"""
Thermal controller: decides when the cabinet fans (one relay, two AC fans) run.

Control temperature ("temp" below):
  FAN_TEMP_SOURCE=ds18b20 (default): CABINET AIR from the DS18B20 probe (temp_sensors.CabinetSensor).
      The Pi CPU temperature is still read and reported separately (cpuTempC) and is a second ON demand
      at/above FAN_CPU_ON_TEMP_C (70 C). It is never used in place of the cabinet value.
  FAN_TEMP_SOURCE=dht11: CABINET AIR from a DHT11 (temp_sensors.Dht11Sensor), otherwise identical to ds18b20.
  FAN_TEMP_SOURCE=board: kiosk air from the control board's DHT11, plus its DS18B20 touching the printer as a further
      ON demand (FAN_PRINTER_ON_TEMP_C / FAN_PRINTER_OFF_TEMP_C). Either sensor failing turns the fans on.
  FAN_TEMP_SOURCE=cpu: the Pi CPU thermal zone (older behaviour, thresholds 65/55 C).

Policy (fail-safe towards ventilation):
  ON   when a print job is active  OR  temp >= FAN_ON_TEMP_C  OR  (cabinet modes) CPU >= FAN_CPU_ON_TEMP_C
  ON   when the control temperature cannot be trusted (missing/CRC/malformed/out-of-range/timeout probe, or an
       unreadable CPU zone in cpu mode); the specific fault code is recorded
  OFF  only when NO job is active AND temp < FAN_OFF_TEMP_C AND the cooldown
       (FAN_COOLDOWN_SECONDS, default 120 s) has elapsed since the last moment any ON-demand existed.
  Between the OFF and ON thresholds the previous state is kept (hysteresis).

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
from typing import Any, Callable, Dict, List, Optional, Union

from fan_config import CABINET_TEMP_SOURCES, FanConfig
from gpio_manager import GpioError, GpioVerifyError, RelayDriver, create_backend
from temp_sensors import CabinetSensor, Dht11Sensor, SensorError

logger = logging.getLogger("printbar.thermal")

TEMP_PLAUSIBLE_MIN_C = -20.0
TEMP_PLAUSIBLE_MAX_C = 125.0
GPIO_REOPEN_INTERVAL_S = 30.0
STALL_MIN_S = 30.0
CPU_BLOCK_MARGIN_C = 5.0   # cabinet modes: CPU within this of FAN_CPU_ON_TEMP_C still holds the cooldown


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
        cpu_reader: Optional[Callable[[], float]] = None,
        printer_reader: Optional[Callable[[], float]] = None,
        clock: Callable[[], float] = time.monotonic,
        wall_clock: Callable[[], datetime] = _utcnow,
    ):
        self.cfg = config
        self._driver = driver
        self.board_mode = config.temp_source == "board"
        self.cabinet_mode = config.temp_source in CABINET_TEMP_SOURCES
        self.sensor: Optional[Union[CabinetSensor, Dht11Sensor]] = None
        if temp_reader is None:
            if self.board_mode:
                def temp_reader() -> float:
                    raise SensorError("control_board_offline", "BOARD_ENABLED is false")
            elif self.cabinet_mode:
                if config.temp_source == "dht11":
                    self.sensor = Dht11Sensor(config.iio_devices_dir, clock=clock)
                else:
                    self.sensor = CabinetSensor(config.w1_devices_dir, config.ds18b20_id)
                temp_reader = self.sensor.read
            else:
                temp_reader = lambda: read_cpu_temp_c(config.sensor_path)  # noqa: E731
        self._temp_reader = temp_reader
        # CPU is a separate, secondary input only when the cabinet probe is the control input.
        if self.cabinet_mode and cpu_reader is None:
            cpu_reader = lambda: read_cpu_temp_c(config.sensor_path)  # noqa: E731
        self._cpu_reader = cpu_reader if self.cabinet_mode else None
        self._printer_reader = printer_reader
        self._clock = clock
        self._wall = wall_clock
        self._lock = threading.RLock()
        self._read_lock = threading.Lock()

        self._started = False
        self._start_mono = clock()
        self._last_block_mono = clock()
        self._last_tick_mono: Optional[float] = None
        self._telemetry_wall: Optional[datetime] = None
        self._last_temp: Optional[float] = None
        self._last_cpu: Optional[float] = None
        self._last_printer: Optional[float] = None
        self._printer_fault: Optional[str] = None
        self._last_job_active = False
        self._temp_fault: Optional[str] = None       # fault code of the control temperature, None = good
        self._cpu_fault: Optional[str] = None        # cabinet modes only: 'cpu_temp_read_failed'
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
            if self._driver is None and self.cfg.backend == "board":
                self._config_fault = "control_board_not_enabled"
                self._log("config_fault", logging.ERROR, detail="FAN_GPIO_BACKEND=board needs BOARD_ENABLED=true")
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
            if self._temp_fault:
                self._log("temp_read_recovered", previous=self._temp_fault, temp=round(value, 2))
            self._temp_fault = None
            return value
        except Exception as exc:
            if isinstance(exc, SensorError):
                code = exc.code
            else:
                code = "cabinet_sensor_read_error" if self.cabinet_mode else "temp_read_failed"
            if self._temp_fault != code:
                self._log("temp_read_failed", logging.ERROR, fault=code, error=str(exc),
                          source=self._source_name())
            self._temp_fault = code
            return None

    def _source_name(self) -> str:
        return "control_board" if self.board_mode else f"cabinet_{self.cfg.temp_source}" if self.cabinet_mode else "cpu"

    def _read_printer(self) -> Optional[float]:
        if self._printer_reader is None:
            return None
        try:
            value = float(self._printer_reader())
            self._printer_fault = None
            return value
        except Exception as exc:
            code = exc.code if isinstance(exc, SensorError) else "printer_sensor_read_error"
            if self._printer_fault != code:
                self._log("printer_temp_read_failed", logging.ERROR, fault=code, error=str(exc))
            self._printer_fault = code
            return None

    def _read_cpu(self) -> Optional[float]:
        if self._cpu_reader is None:
            return None
        try:
            value = float(self._cpu_reader())
            if math.isnan(value) or value < TEMP_PLAUSIBLE_MIN_C or value > TEMP_PLAUSIBLE_MAX_C:
                raise ValueError(f"implausible CPU temperature {value}")
            self._cpu_fault = None
            return value
        except Exception as exc:
            if self._cpu_fault is None:
                self._log("cpu_temp_read_failed", logging.WARNING, error=str(exc))
            self._cpu_fault = "cpu_temp_read_failed"
            return None

    def _current_on(self) -> Optional[bool]:
        if self._driver is not None and self._driver.is_open:
            return self._driver.fan_on
        return None

    def _decide(self, job_active: bool, temp: Optional[float], now: float,
                cpu: Optional[float] = None, printer: Optional[float] = None) -> "tuple[bool, str]":
        cfg = self.cfg
        printer_lost = self._printer_reader is not None and printer is None
        printer_high = printer is not None and printer >= cfg.printer_on_temp_c
        printer_warm = printer is not None and printer >= cfg.printer_off_temp_c
        cpu_high = self.cabinet_mode and cpu is not None and cpu >= cfg.cpu_on_temp_c
        cpu_warm = self.cabinet_mode and cpu is not None and cpu >= cfg.cpu_on_temp_c - CPU_BLOCK_MARGIN_C
        blocked = job_active or temp is None or temp >= cfg.off_temp_c or cpu_warm or printer_lost or printer_warm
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
                elif cpu_high:
                    why = "cpu_temp_high"
                elif printer_lost:
                    why = "printer_temp_read_failed"
                elif printer_high:
                    why = "printer_temp_high"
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
        if cpu_high:
            return True, "cpu_temp_high"
        if printer_lost:
            return True, "printer_temp_read_failed"
        if printer_high:
            return True, "printer_temp_high"
        current = self._current_on()
        if temp >= cfg.off_temp_c or printer_warm:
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
            # Sensor reads happen OUTSIDE the state lock: a DS18B20 conversion takes ~0.75 s (up to the read
            # timeout on a sick bus) and must not hold up heartbeat snapshots or override commands.
            with self._read_lock:
                temp = self._read_temp()
                cpu = self._read_cpu()
                printer = self._read_printer()
            with self._lock:
                self._tick_locked(bool(job_active), self._clock() if now is None else now, temp, cpu, printer)
        except Exception as exc:  # last resort: a controller bug must not reach the print path
            logger.error("fan controller tick crashed: %s", exc, exc_info=True)
            try:
                self._gpio_fault = self._gpio_fault or "controller_error"
            except Exception:
                pass

    def _tick_locked(self, job_active: bool, now: float, temp: Optional[float], cpu: Optional[float],
                     printer: Optional[float] = None) -> None:
        self._last_tick_mono = now
        self._telemetry_wall = self._wall()
        self._last_job_active = job_active
        self._last_temp = temp
        self._last_cpu = cpu
        self._last_printer = printer

        if self._stopped or not self.cfg.enabled or self._config_fault or self._driver is None:
            # Temperature is still reported; no relay is driven.
            self._log_fault_change()
            return

        want_on, reason = self._decide(job_active, temp, now, cpu, printer)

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
            faults.append(self._temp_fault)
        if self._printer_fault and self._printer_fault not in faults:
            faults.append(self._printer_fault)
        if self._cpu_fault:
            faults.append(self._cpu_fault)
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
            def r1(v: Optional[float]) -> Optional[float]:
                return None if v is None else round(v, 1)

            return {
                # cpuTempC is ALWAYS the Pi CPU; cabinetTempC is ALWAYS cabinet air (null in cpu mode).
                "cpuTempC": r1(self._last_cpu) if self.cabinet_mode else r1(self._last_temp),
                "cabinetTempC": r1(self._last_temp) if self.cabinet_mode else None,
                "tempSource": self._source_name(),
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
