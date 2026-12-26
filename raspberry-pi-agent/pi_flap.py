"""
Paper flap moved by the Pi itself: one 180-degree servo on GPIO12 (physical pin 32), powered by its own 5 V supply
whose GND is joined to the Pi's. Used while there is no control board; with BOARD_ENABLED=true the board moves the flap.

A print job opens the flap. FLAP_CLOSE_SECONDS (6) after the print has ended it closes, unless another job has come.
There is no paper sensor here, so the flap also closes on paper that is still in the tray.

The signal is the Pi 5's hardware PWM, through /sys/class/pwm. Before the agent starts, systemd runs
`pi_flap.py prepare USER` as root: it loads the PWM overlay and hands the channel to the agent's user, so nothing has
to be added to config.txt and a reboot needs no extra step.

Rule of this module, as in board_link.py: a flap that does not work never stops a print.
"""
from __future__ import annotations

import glob
import logging
import math
import os
import shutil
import subprocess
import sys
import threading
import time
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Callable, Dict, List, Mapping, Optional

from board_link import read_request
from fan_config import _bool, _num

logger = logging.getLogger("printbar.flap")

GPIO = 12
PWM_CLASS = "/sys/class/pwm"
PWM_DEVICE = "1f00098000"            # RP1 PWM0, whose channel 0 is GPIO12
PERIOD_NS = 20_000_000
NS_PER_DEG = 11_111
PULSE_MIN_NS, PULSE_MAX_NS = 500_000, 2_500_000
MIN_TRAVEL_NS = 10 * NS_PER_DEG
STEP_S = 0.02
STEPS_PER_DEG = 1.5                  # 70 degrees in about 2 s
SETTLE_S = 1.0                       # the servo reaches the closed position before its signal ends
POLL_S = 1.0
RETRY_S = 3.0
WAIT_READY_S = 5.0


@dataclass(frozen=True)
class FlapConfig:
    enabled: bool = False
    closed_ns: int = 0
    open_ns: int = 0
    close_s: float = 6.0
    warnings: List[str] = field(default_factory=list, compare=False)


def load_flap_config(env: Optional[Mapping[str, str]] = None) -> FlapConfig:
    """Never raises: without two usable positions the flap stays off, and the reason is reported."""
    e: Mapping[str, str] = os.environ if env is None else env
    w: List[str] = []
    enabled = _bool(e, "FLAP_ENABLED", False, w)
    closed = _num(e, "FLAP_CLOSED_NS", None, PULSE_MIN_NS, PULSE_MAX_NS, w, True)
    opened = _num(e, "FLAP_OPEN_NS", None, PULSE_MIN_NS, PULSE_MAX_NS, w, True)
    if enabled and (closed is None or opened is None or abs(opened - closed) < MIN_TRAVEL_NS):
        w.append("the flap is off: its closed and open positions are not set. Run: sudo printbar flap on")
        enabled = False
    return FlapConfig(enabled, closed or 0, opened or 0, _num(e, "FLAP_CLOSE_SECONDS", 6.0, 0, 600, w, False), w)


class FlapError(Exception):
    pass


def find_chip() -> Optional[Path]:
    for chip in glob.glob(f"{PWM_CLASS}/pwmchip*"):
        if PWM_DEVICE in os.path.realpath(chip):
            return Path(chip)
    return None


class Servo:
    """The PWM channel. Its duty cycle is also the memory of where the flap is."""

    def _channel(self) -> Path:
        chip = find_chip()
        if chip is None or not (chip / "pwm0").exists():
            raise FlapError("the servo output (hardware PWM on GPIO12) is not ready: run sudo printbar restart agent")
        return chip / "pwm0"

    def position(self) -> int:
        return int((self._channel() / "duty_cycle").read_text())

    def drive(self, ns: int) -> None:
        ch = self._channel()
        (ch / "period").write_text(str(PERIOD_NS))
        (ch / "duty_cycle").write_text(str(ns))
        (ch / "enable").write_text("1")

    def move(self, ns: int) -> None:
        (self._channel() / "duty_cycle").write_text(str(ns))

    def release(self) -> None:
        (self._channel() / "enable").write_text("0")


class PiFlap:
    """Same print-job interface as BoardLink. The public methods are quick and never raise."""

    def __init__(self, config: FlapConfig, request_file: Optional[Path] = None, servo: Optional[Any] = None,
                 clock: Callable[[], float] = time.monotonic):
        self.cfg = config
        self._request_file = request_file
        self._servo = servo or Servo()
        self._clock = clock
        self._cond = threading.Condition()
        self._wake = threading.Event()
        self._stop = threading.Event()
        self._thread: Optional[threading.Thread] = None
        self._state = "unknown"                                  # opening | open | closing | closed
        self._error: Optional[str] = None
        self._logged_error: Optional[str] = None
        self._printer: Optional[str] = None                      # printer of the running job
        self._timed_until: Optional[float] = None                # test page
        self._last_active = self._clock()                        # when a print was last going on

    # ---------------------------------------------------------------- lifecycle
    def start(self) -> None:
        if not self.cfg.enabled or self._thread is not None:
            return
        self._last_active = self._clock()    # a flap left open by a restart closes unless its print is still going
        self._thread = threading.Thread(target=self._loop, name="flap", daemon=True)
        self._thread.start()

    def stop(self) -> None:
        """Closes the flap first, unless a print is still unfinished: then it stays open for the next start."""
        self._stop.set()
        self._wake.set()
        if self._thread is not None:
            self._thread.join(timeout=self.cfg.close_s + 10)

    # ---------------------------------------------------------------- print jobs
    def begin(self, printer: str, for_s: Optional[float] = None) -> None:
        """A print starts: open the flap. With for_s it ends by itself."""
        with self._cond:
            if for_s is None:
                self._printer = printer
            else:
                self._timed_until = self._clock() + for_s
            self._error = None               # wait_ready() waits for a new attempt
        self._wake.set()

    def end(self) -> None:
        with self._cond:
            if self._printer is None:
                return
            self._printer = None
            self._last_active = self._clock()
        self._wake.set()

    def wait_ready(self, timeout: float = WAIT_READY_S) -> bool:
        """Waits until the flap is open. False: not open in time (printing goes on regardless)."""
        with self._cond:
            self._cond.wait_for(lambda: self._state == "open" or self._error, timeout)
            if self._state == "open":
                return True
            logger.warning("Flap not open (%s). Printing anyway.", self._error or "timeout")
            return False

    def status(self) -> Dict[str, Any]:
        with self._cond:
            return {"state": self._state, "error": self._error}

    def snapshot(self) -> None:
        """The heartbeat's `thermal.board` part describes the control board, which this is not."""
        return None

    # ---------------------------------------------------------------- internals
    def _active(self) -> bool:
        with self._cond:
            if self._printer is not None:
                return True
            if self._timed_until is not None:
                if self._clock() < self._timed_until:
                    return True
                self._timed_until = None
        return read_request(self._request_file) is not None

    def _set_state(self, state: str) -> None:
        with self._cond:
            self._state, self._error = state, None
            self._cond.notify_all()
        logger.info("Flap %s.", state)
        if state in ("open", "closed"):
            self._logged_error = None

    def _go(self, target: int, give_up: Callable[[], bool] = lambda: False) -> bool:
        """Moves smoothly from where the flap is. False: given up on the way."""
        start = self._servo.position()
        if not PULSE_MIN_NS <= start <= PULSE_MAX_NS:
            start = self.cfg.closed_ns       # no signal since the Pi started
        self._servo.drive(start)
        steps = max(1, round(abs(target - start) / NS_PER_DEG * STEPS_PER_DEG))
        for i in range(1, steps + 1):
            if give_up():
                return False
            self._servo.move(int(start + (target - start) * (1 - math.cos(math.pi * i / steps)) / 2))
            time.sleep(STEP_S)
        return True

    def _step(self) -> Optional[float]:
        """Does what is due now. Returns how long nothing else is due, None when the agent may stop."""
        now = self._clock()
        if self._active():
            with self._cond:
                self._last_active = max(self._last_active, now)
            if self._state != "open":
                self._set_state("opening")
                self._go(self.cfg.open_ns)
                self._set_state("open")
            return None if self._stop.is_set() else POLL_S
        if self._state == "closed":
            return None if self._stop.is_set() else POLL_S
        with self._cond:
            left = self._last_active + self.cfg.close_s - now
        if left > 0:
            return min(left, POLL_S)
        self._set_state("closing")
        if self._go(self.cfg.closed_ns, give_up=self._active):
            time.sleep(SETTLE_S)
            self._servo.release()            # no humming or heat between prints
            self._set_state("closed")
        return 0

    def _loop(self) -> None:
        while True:
            self._wake.clear()
            try:
                pause = self._step()
            except Exception as exc:
                with self._cond:
                    self._state, self._error = "unknown", str(exc)
                    self._cond.notify_all()
                if self._error != self._logged_error:
                    logger.error("Flap: %s. Trying again every %.0f s.", exc, RETRY_S)
                    self._logged_error = str(exc)
                pause = None if self._stop.is_set() else RETRY_S
            if pause is None:
                return
            self._wake.wait(pause)


def prepare(user: str) -> None:
    """As root, before the agent starts: make the PWM channel exist and let `user` write to it."""
    def until(ready: Callable[[], Any], what: str) -> Any:
        for _ in range(30):
            got = ready()
            if got:
                return got
            time.sleep(0.1)
        raise FlapError(f"{what} did not appear")

    if find_chip() is None:
        subprocess.run(["dtoverlay", "pwm", f"pin={GPIO}", "func=4"], check=True)
    chip = until(find_chip, "the hardware PWM")
    subprocess.run(["pinctrl", "set", str(GPIO), "a0"], check=True)
    channel = chip / "pwm0"
    if not channel.exists():
        (chip / "export").write_text("0")
    until((channel / "enable").exists, "the PWM channel")
    for name in ("period", "duty_cycle", "enable"):
        shutil.chown(channel / name, user=user)


def main(argv: List[str]) -> int:
    if len(argv) != 2 or argv[0] != "prepare":
        print("usage: pi_flap.py prepare USER", file=sys.stderr)
        return 2
    cfg = load_flap_config()
    if not cfg.enabled:
        return 0
    try:
        prepare(argv[1])
    except (FlapError, OSError, LookupError, subprocess.SubprocessError) as exc:
        print(f"flap servo output not ready: {exc}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
