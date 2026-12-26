"""
Link to the PrintBar control board (RP2040-Zero on USB): two temperature sensors, the fan relay, the flap servo,
the Kyocera roller and the paper sensor. Firmware and protocol: control-board-firmware/ in the repository.

The board runs the flap and the roller by itself. The agent only tells it, about once a second, whether a print
is running and whether the fans may stop. If these messages end, the board turns the fans on, finishes the
roller run and closes the flap only after the paper has been taken.

Rule of this module: a missing, broken or unplugged board never stops or delays a print beyond the short,
bounded wait in wait_ready(). Nothing here raises into the print path.
"""
from __future__ import annotations

import glob
import json
import logging
import os
import threading
import time
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Callable, Dict, FrozenSet, List, Mapping, Optional, Tuple

from fan_config import _bool, _num
from gpio_manager import GpioError
from temp_sensors import SensorError

logger = logging.getLogger("printbar.board")

PORT_GLOB = "/dev/serial/by-id/usb-PrintBar_Control_Board*"
POLL_S = 1.0
FRESH_S = 5.0            # an older status is not trusted
RECONNECT_S = 3.0
WAIT_READY_S = 4.0       # the flap needs under 2 s
SERVO_MIN_DEG, SERVO_MAX_DEG = 0.0, 180.0
PRINTERS = ("kyocera", "canon")
# Reported in admin as a fault. "paper_left" is not one: it only means that the customer is slow.
MECHANICAL_FAULTS = ("flap_not_open", "flap_blocked", "no_paper_seen", "paper_sensor_stuck")


def deg_to_us(deg: float) -> int:
    """DS3218, 180 degree version: 500-2500 us."""
    return int(round(500 + deg * 2000 / 180))


@dataclass(frozen=True)
class BoardConfig:
    enabled: bool = False
    port: str = ""
    flap_enabled: bool = False
    flap_open_deg: Optional[float] = None
    flap_closed_deg: Optional[float] = None
    flap_switch: bool = False
    flap_printers: FrozenSet[str] = frozenset(PRINTERS)
    roller_enabled: bool = False
    roller_printers: FrozenSet[str] = frozenset(("kyocera",))
    roller_percent: int = 100
    roller_runon_s: float = 8.0
    flap_close_s: float = 5.0
    flap_unseen_s: float = 180.0
    warnings: List[str] = field(default_factory=list, compare=False)

    def command(self) -> str:
        flap = self.flap_enabled and self.flap_open_deg is not None and self.flap_closed_deg is not None
        parts = [f"cfg flap={int(flap)} roller={int(self.roller_enabled)} switch={int(self.flap_switch)}"]
        if flap:
            parts.append(f"open={deg_to_us(self.flap_open_deg)} shut={deg_to_us(self.flap_closed_deg)}")
        parts.append(f"roller_pct={self.roller_percent} runon={int(self.roller_runon_s * 1000)} "
                     f"clear={int(self.flap_close_s * 1000)} unseen={int(self.flap_unseen_s * 1000)}")
        return " ".join(parts)


def _printers(env: Mapping[str, str], key: str, default: Tuple[str, ...], w: List[str]) -> FrozenSet[str]:
    raw = env.get(key)
    if raw is None or not raw.strip():
        return frozenset(default)
    names = {n.strip().lower() for n in raw.split(",") if n.strip()}
    if names == {"none"}:
        return frozenset()
    if not names <= set(PRINTERS):
        w.append(f"{key}={raw!r}: use kyocera, canon or none; using {','.join(default)}")
        return frozenset(default)
    return frozenset(names)


def load_board_config(env: Optional[Mapping[str, str]] = None) -> BoardConfig:
    """Never raises: a bad value falls back to its default and is reported."""
    e: Mapping[str, str] = os.environ if env is None else env
    w: List[str] = []
    flap = _bool(e, "BOARD_FLAP_ENABLED", False, w)
    open_deg = _num(e, "BOARD_FLAP_OPEN_DEG", None, SERVO_MIN_DEG, SERVO_MAX_DEG, w, False)
    closed_deg = _num(e, "BOARD_FLAP_CLOSED_DEG", None, SERVO_MIN_DEG, SERVO_MAX_DEG, w, False)
    if flap and (open_deg is None or closed_deg is None or abs(open_deg - closed_deg) < 10):
        w.append("the flap is off: its open and closed angles are not set. Run: sudo printbar board setup")
        flap = False
    return BoardConfig(
        enabled=_bool(e, "BOARD_ENABLED", False, w),
        port=(e.get("BOARD_PORT") or "").strip(),
        flap_enabled=flap,
        flap_open_deg=open_deg,
        flap_closed_deg=closed_deg,
        flap_switch=_bool(e, "BOARD_FLAP_SWITCH", False, w),
        flap_printers=_printers(e, "BOARD_FLAP_PRINTERS", PRINTERS, w),
        roller_enabled=_bool(e, "BOARD_ROLLER_ENABLED", False, w),
        roller_printers=_printers(e, "BOARD_ROLLER_PRINTERS", ("kyocera",), w),
        roller_percent=_num(e, "BOARD_ROLLER_PERCENT", 100, 20, 100, w, True),
        roller_runon_s=_num(e, "BOARD_ROLLER_RUNON_SECONDS", 8.0, 0, 60, w, False),
        flap_close_s=_num(e, "BOARD_FLAP_CLOSE_SECONDS", 5.0, 0.5, 120, w, False),
        flap_unseen_s=_num(e, "BOARD_FLAP_UNSEEN_SECONDS", 180.0, 10, 3600, w, False),
        warnings=w,
    )


class BoardError(Exception):
    pass


def find_port(configured: str = "") -> str:
    if configured:
        return configured
    found = sorted(glob.glob(PORT_GLOB))
    if not found:
        raise BoardError("control board not found on USB")
    if len(found) > 1:
        raise BoardError(f"{len(found)} control boards found; set BOARD_PORT")
    return found[0]


class BoardPort:
    """One open connection: ask() sends a line and returns the board's JSON answer."""

    def __init__(self, path: str, opener: Optional[Callable[[str], Any]] = None):
        if opener is None:
            try:
                import serial  # pyserial
            except ImportError as exc:
                raise BoardError("pyserial is not installed: run sudo printbar repair") from exc
            opener = lambda p: serial.Serial(p, 115200, timeout=1.0, write_timeout=1.0, exclusive=True)  # noqa: E731
        try:
            self._io = opener(path)
        except Exception as exc:
            raise BoardError(f"cannot open {path}: {exc}") from exc

    def ask(self, line: str) -> Dict[str, Any]:
        try:
            self._io.reset_input_buffer()
            self._io.write((line + "\n").encode("ascii"))
            raw = self._io.readline()
        except Exception as exc:
            raise BoardError(f"USB error: {exc}") from exc
        if not raw.endswith(b"\n"):
            raise BoardError("the board did not answer")
        try:
            reply = json.loads(raw)
        except ValueError as exc:
            raise BoardError(f"unreadable answer {raw[:60]!r}") from exc
        if not isinstance(reply, dict):
            raise BoardError("unreadable answer")
        return reply

    def close(self) -> None:
        try:
            self._io.close()
        except Exception:
            pass


def read_request(path: Optional[Path]) -> Optional[str]:
    """`printbar test-print`, `board cycle` and `flap test` run outside the agent and ask through a file:
    "<printer> <unix time when it ends>". Returns the printer while the request lasts."""
    if path is None:
        return None
    try:
        printer, until = path.read_text(encoding="ascii").split()
        left = float(until) - time.time()
    except (OSError, ValueError):
        return None
    return printer if printer in PRINTERS and 0 < left <= 600 else None


class BoardLink:
    """Keeps the board informed from its own thread. All public methods are quick and never raise."""

    def __init__(self, config: BoardConfig, request_file: Optional[Path] = None,
                 open_port: Optional[Callable[[], BoardPort]] = None, clock: Callable[[], float] = time.monotonic):
        self.cfg = config
        self._request_file = request_file
        self._open_port = open_port or (lambda: BoardPort(find_port(config.port)))
        self._clock = clock
        self._cond = threading.Condition()
        self._stop = threading.Event()
        self._wake = threading.Event()
        self._thread: Optional[threading.Thread] = None
        self._port: Optional[BoardPort] = None
        self._status: Optional[Dict[str, Any]] = None
        self._status_at = float("-inf")
        self._error: Optional[str] = "starting"
        self._logged_error: Optional[str] = None
        self._logged_faults: List[str] = []
        self._printer: Optional[str] = None                      # printer of the running job
        self._timed: Optional[Tuple[str, float]] = None          # (printer, until): test page
        self._fan_on = True

    # ---------------------------------------------------------------- lifecycle
    def start(self) -> None:
        for w in self.cfg.warnings:
            logger.warning("Control board config: %s", w)
        if not self.cfg.enabled or self._thread is not None:
            return
        self._thread = threading.Thread(target=self._loop, name="board", daemon=True)
        self._thread.start()

    def stop(self) -> None:
        """Ends the messages. The board then turns the fans on and lets the flap finish by itself."""
        self._stop.set()
        self._wake.set()
        if self._thread is not None:
            self._thread.join(timeout=5)
        if self._port is not None:
            self._port.close()
            self._port = None

    # ---------------------------------------------------------------- print jobs
    def begin(self, printer: str, for_s: Optional[float] = None) -> None:
        """A print on `printer` starts: open the flap, run the roller. With for_s it ends by itself."""
        if not self.cfg.enabled:
            return
        with self._cond:
            if for_s is None:
                self._printer = printer
            else:
                self._timed = (printer, self._clock() + for_s)
        self._wake.set()

    def end(self) -> None:
        with self._cond:
            if self._printer is None:
                return
            self._printer = None
        self._wake.set()

    def wait_ready(self, timeout: float = WAIT_READY_S) -> bool:
        """Waits until the flap is open. False: not confirmed in time (printing goes on regardless)."""
        if not self.cfg.enabled:
            return True
        deadline = self._clock() + timeout
        with self._cond:
            while True:
                printer = self._active_printer()
                if printer is None or printer not in self.cfg.flap_printers or not self.cfg.flap_enabled:
                    return True
                s = self._fresh()
                if s is not None and s.get("job") and s.get("ready"):
                    return True
                left = deadline - self._clock()
                if left <= 0 or self._error:
                    logger.warning("Flap not confirmed open (%s). Printing anyway.",
                                   self._error or ", ".join((s or {}).get("faults", [])) or "timeout")
                    return False
                self._cond.wait(min(left, 0.2))

    # ---------------------------------------------------------------- fans and sensors
    def set_fan(self, on: bool) -> None:
        if on != self._fan_on:
            self._fan_on = on
            self._wake.set()

    def status(self) -> Optional[Dict[str, Any]]:
        with self._cond:
            return self._fresh()

    def read_temp(self, which: str) -> float:
        """'air' or 'printer', in Celsius. Raises SensorError like the other sensor readers."""
        s = self.status()
        if s is None:
            raise SensorError("control_board_offline", self._error or "no answer")
        value = s.get(f"{which}_c")
        if not isinstance(value, (int, float)):
            raise SensorError(f"{which}_sensor_{s.get(f'{which}_c_err') or 'missing'}")
        return float(value)

    def snapshot(self) -> Optional[Dict[str, Any]]:
        """The `thermal.board` part of the heartbeat; None when no board is set up."""
        if not self.cfg.enabled:
            return None
        s = self.status()
        if s is None:
            return {"connected": False, "firmware": None, "printerTempC": None, "airTempC": None, "airHumidityPct": None,
                    "flap": None, "paper": None, "rollerOn": None, "fault": "control_board_offline"}
        faults = [f for f in s.get("faults", []) if f in MECHANICAL_FAULTS]
        return {
            "connected": True, "firmware": s.get("fw"),
            "printerTempC": s.get("printer_c"), "airTempC": s.get("air_c"), "airHumidityPct": s.get("air_rh"),
            "flap": s.get("flap"), "paper": bool(s.get("paper")), "rollerOn": bool(s.get("roller")),
            "fault": ",".join(faults) or None,
        }

    # ---------------------------------------------------------------- internals
    def _fresh(self) -> Optional[Dict[str, Any]]:
        return self._status if self._clock() - self._status_at < FRESH_S else None

    def _requested(self) -> Optional[str]:
        return read_request(self._request_file)

    def _active_printer(self) -> Optional[str]:
        if self._printer is not None:
            return self._printer
        if self._timed is not None:
            if self._clock() < self._timed[1]:
                return self._timed[0]
            self._timed = None
        return self._requested()

    def _run_line(self) -> str:
        with self._cond:
            p = self._active_printer()
        flap = p in self.cfg.flap_printers
        roller = p in self.cfg.roller_printers
        return f"run job={int(flap or roller)} roller={int(roller)} fan={int(self._fan_on)}"

    def exchange(self) -> None:
        """One round trip. Raises BoardError."""
        if self._port is None:
            self._port = self._open_port()
        s = self._port.ask(self._run_line())
        if s.get("board") != "printbar-control":
            raise BoardError(f"not a PrintBar board: {str(s)[:80]}")
        if not s.get("cfg"):
            reply = self._port.ask(self.cfg.command())      # first contact, or the board has restarted
            if reply.get("err"):
                raise BoardError(f"the board refused its settings: {reply['err']}")
            logger.info("Control board ready: firmware %s, last reset: %s", s.get("fw"), s.get("reset"))
            s = self._port.ask(self._run_line())
        with self._cond:
            self._status, self._status_at, self._error = s, self._clock(), None
            self._cond.notify_all()
        faults = [f for f in s.get("faults", [])]
        if faults != self._logged_faults:
            self._logged_faults = faults
            logger.warning("Control board faults: %s", ", ".join(faults) or "cleared")

    def _loop(self) -> None:
        while not self._stop.is_set():
            self._wake.clear()
            pause = POLL_S
            try:
                self.exchange()
                if self._logged_error:
                    logger.info("Control board is back.")
                    self._logged_error = None
                s = self._status or {}
                if s.get("job") and not s.get("ready"):
                    pause = 0.1                             # the print waits for the flap
            except Exception as exc:
                if self._port is not None:
                    self._port.close()
                    self._port = None
                with self._cond:
                    self._error = str(exc)
                    self._cond.notify_all()
                if self._error != self._logged_error:
                    logger.error("Control board: %s. Trying again every %.0f s.", exc, RECONNECT_S)
                    self._logged_error = self._error
                self._stop.wait(RECONNECT_S)
                continue
            self._wake.wait(pause)


class BoardFanDriver:
    """The part of RelayDriver that ThermalController uses, for the relay on the control board."""

    def __init__(self, link: BoardLink):
        self._link = link
        self.is_open = False

    @property
    def fan_on(self) -> Optional[bool]:
        """What the board says it is doing now, not what was asked."""
        s = self._link.status()
        return None if s is None else bool(s.get("fan"))

    def open(self, initial_fan_on: bool = True) -> None:
        self._link.set_fan(initial_fan_on)
        self.is_open = True

    def set_fan(self, fan_on: bool) -> None:
        self._link.set_fan(fan_on)
        if self._link.status() is None:
            raise GpioError("control board offline; its fans run by themselves")

    def close(self, final_fan_on: bool = True) -> Tuple[bool, Optional[str]]:
        self._link.set_fan(final_fan_on)
        self.is_open = False
        return True, None
