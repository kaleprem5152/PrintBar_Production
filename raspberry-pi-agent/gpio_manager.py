"""
GPIO abstraction for the fan relay.

Layers:
  * Backend  : raw "set this line HIGH/LOW" (LgpioBackend for the Pi 5, FakeBackend for tests/dev).
  * RelayDriver : turns a LOGICAL request ("fan on/off") into the right electrical level, honouring
                  relay polarity (active-high/low) and contact wiring (NC = fail-safe, NO).

Raspberry Pi 5 note: the legacy RPi.GPIO library does not work on the Pi 5 (GPIO is behind the RP1
chip). lgpio (Debian package python3-lgpio) is the supported route. It is NOT in requirements.txt
because it is installed from apt, not PyPI. The lgpio backend here is UNVERIFIED on real hardware.

Everything raises GpioError (never anything else) so the caller can turn it into a fault instead of
crashing the print path.
"""
from __future__ import annotations

import logging
import os
import tempfile
import threading
from typing import List, Optional, Tuple

logger = logging.getLogger("printbar.gpio")


class GpioError(RuntimeError):
    """The GPIO line could not be opened, written or verified."""


class GpioVerifyError(GpioError):
    """The line opened but the read-back did not match what was written (relay not following the drive)."""


class RelayBackend:
    """Minimal line interface. Levels are 0/1 (electrical)."""

    name = "abstract"

    def open(self, pin: int, initial_level: int) -> None:  # pragma: no cover - interface
        raise NotImplementedError

    def write(self, level: int) -> None:  # pragma: no cover - interface
        raise NotImplementedError

    def read(self) -> Optional[int]:
        """Read back the driven level, or None when the backend cannot."""
        return None

    def close(self) -> None:  # pragma: no cover - interface
        raise NotImplementedError


class FakeBackend(RelayBackend):
    """In-memory backend for tests and development machines. Never touches hardware."""

    name = "fake"

    def __init__(self, fail_open: bool = False, fail_write: bool = False, stuck_level: Optional[int] = None):
        self.fail_open = fail_open
        self.fail_write = fail_write
        self.stuck_level = stuck_level          # simulates a relay line that ignores writes
        self.level: Optional[int] = None
        self.pin: Optional[int] = None
        self.is_open = False
        self.writes: List[int] = []
        self.open_calls = 0
        self.close_calls = 0

    def open(self, pin: int, initial_level: int) -> None:
        self.open_calls += 1
        if self.fail_open:
            raise GpioError("fake backend: open failed (simulated)")
        self.pin = pin
        self.level = initial_level
        self.is_open = True
        self.writes.append(initial_level)

    def write(self, level: int) -> None:
        if not self.is_open:
            raise GpioError("fake backend: not open")
        if self.fail_write:
            raise GpioError("fake backend: write failed (simulated)")
        self.writes.append(level)
        if self.stuck_level is None:
            self.level = level

    def read(self) -> Optional[int]:
        if self.stuck_level is not None:
            return self.stuck_level
        return self.level

    def close(self) -> None:
        self.close_calls += 1
        self.is_open = False


class LgpioBackend(RelayBackend):
    """
    lgpio-based backend (Raspberry Pi 5 / RP1). UNVERIFIED on real hardware in this repository.

    lgpio drops a small notification file into its working directory. The agent unit uses
    ProtectSystem=strict, so LG_WD is pointed at the systemd RuntimeDirectory (/run/printbar) or the
    temp dir before the library is imported.
    """

    name = "lgpio"

    def __init__(self, chip: int = 0):
        self.chip = chip
        self._lg = None
        self._handle: Optional[int] = None
        self._pin: Optional[int] = None

    def open(self, pin: int, initial_level: int) -> None:
        if os.environ.get("LG_WD") is None:
            os.environ["LG_WD"] = os.environ.get("RUNTIME_DIRECTORY", "").split(":")[0] or tempfile.gettempdir()
        try:
            import lgpio  # type: ignore[import-not-found]  # apt: python3-lgpio
        except ImportError as exc:
            raise GpioError("lgpio is not installed (sudo apt install python3-lgpio)") from exc
        try:
            handle = lgpio.gpiochip_open(self.chip)
        except Exception as exc:
            raise GpioError(f"cannot open gpiochip{self.chip}: {exc} (user in the 'gpio' group? right chip number?)") from exc
        try:
            # Claiming the line WITH its initial level avoids a glitch to the opposite state.
            lgpio.gpio_claim_output(handle, pin, initial_level)
        except Exception as exc:
            try:
                lgpio.gpiochip_close(handle)
            except Exception:
                pass
            raise GpioError(f"cannot claim GPIO{pin} on gpiochip{self.chip} as output: {exc}") from exc
        self._lg, self._handle, self._pin = lgpio, handle, pin

    def write(self, level: int) -> None:
        if self._lg is None or self._handle is None or self._pin is None:
            raise GpioError("lgpio: line not open")
        try:
            self._lg.gpio_write(self._handle, self._pin, level)
        except Exception as exc:
            raise GpioError(f"lgpio write failed: {exc}") from exc

    def read(self) -> Optional[int]:
        if self._lg is None or self._handle is None or self._pin is None:
            return None
        try:
            return int(self._lg.gpio_read(self._handle, self._pin))
        except Exception:
            return None

    def close(self) -> None:
        lg, handle, pin = self._lg, self._handle, self._pin
        self._lg = self._handle = self._pin = None
        if lg is None or handle is None:
            return
        try:
            if pin is not None:
                lg.gpio_free(handle, pin)
        except Exception:
            pass
        try:
            lg.gpiochip_close(handle)
        except Exception:
            pass


def create_backend(name: str, chip: int = 0) -> RelayBackend:
    if name == "fake":
        return FakeBackend()
    if name == "lgpio":
        return LgpioBackend(chip=chip)
    raise GpioError(f"unknown GPIO backend {name!r}")


class RelayDriver:
    """
    Logical fan on/off -> electrical level.

        relay_energised = fan_on        (wiring 'no': fan on the NORMALLY-OPEN contact)
        relay_energised = not fan_on    (wiring 'nc': fan on the NORMALLY-CLOSED contact, fail-safe:
                                         any loss of drive de-energises the relay and the fan RUNS)

    The coil is driven HIGH when energised (active-high board) or LOW when energised (active_low board).
    """

    def __init__(self, backend: RelayBackend, pin: int, active_low: bool = False, wiring: str = "nc"):
        if wiring not in ("nc", "no"):
            raise ValueError("wiring must be 'nc' or 'no'")
        self.backend = backend
        self.pin = pin
        self.active_low = active_low
        self.wiring = wiring
        self._lock = threading.Lock()
        self._open = False
        self.fan_on: Optional[bool] = None   # last state confirmed written; None = unknown

    # -- pure mapping (unit-tested) --
    def level_for_fan(self, fan_on: bool) -> int:
        energised = (not fan_on) if self.wiring == "nc" else fan_on
        if self.active_low:
            return 0 if energised else 1
        return 1 if energised else 0

    @property
    def is_open(self) -> bool:
        return self._open

    def open(self, initial_fan_on: bool = True) -> None:
        """Claim the line already driving `initial_fan_on` (default: fan ON = safe)."""
        with self._lock:
            level = self.level_for_fan(initial_fan_on)
            self.fan_on = None
            try:
                self.backend.open(self.pin, level)
            except GpioError:
                self._open = False
                raise
            except Exception as exc:  # backend bug: still never leak a foreign exception type
                self._open = False
                raise GpioError(f"backend open failed: {exc}") from exc
            self._open = True
            self.fan_on = initial_fan_on
            try:
                self._verify(level)
            except GpioError:
                # Claimed but not trustworthy: release the line and report NOT open, so the caller's
                # fault string and the driver state agree (and the reopen timer retries it).
                self._open = False
                self.fan_on = None
                try:
                    self.backend.close()
                except Exception:
                    pass
                raise GpioVerifyError(f"relay read-back mismatch after open (expected level {level})") from None

    def set_fan(self, fan_on: bool) -> None:
        with self._lock:
            if not self._open:
                raise GpioError("relay line is not open")
            level = self.level_for_fan(fan_on)
            try:
                self.backend.write(level)
            except GpioError:
                self.fan_on = None
                raise
            except Exception as exc:
                self.fan_on = None
                raise GpioError(f"backend write failed: {exc}") from exc
            self.fan_on = fan_on
            self._verify(level)

    def _verify(self, expected: int) -> None:
        actual = self.backend.read()
        if actual is not None and actual != expected:
            self.fan_on = None
            raise GpioError(f"relay read-back mismatch: wrote {expected}, read {actual}")

    def close(self, final_fan_on: bool = True) -> Tuple[bool, Optional[str]]:
        """
        Best effort: drive the fan ON (safe), then release the line. Returns (final_state_written, error).
        What the pin does after release is hardware-defined (see docs/FAN_CONTROL.md): NC wiring makes
        'released / unpowered' mean 'fan runs'.
        """
        err: Optional[str] = None
        written = False
        with self._lock:
            if self._open:
                try:
                    self.backend.write(self.level_for_fan(final_fan_on))
                    written = True
                    self.fan_on = final_fan_on
                except Exception as exc:
                    err = str(exc)
                try:
                    self.backend.close()
                except Exception as exc:
                    err = err or str(exc)
            self._open = False
        return written, err
