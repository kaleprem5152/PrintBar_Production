"""
The control-board link, its fan driver and the guided test. The board itself is the REAL firmware logic, compiled for
this computer (control-board-firmware/core/examples/sim.rs). Those tests are skipped where Rust is not installed.
"""
import shutil
import subprocess
import threading
import time
from pathlib import Path

import pytest

import board_tool
from board_link import (BoardConfig, BoardError, BoardFanDriver, BoardLink, BoardPort, deg_to_us, find_port,
                        load_board_config)
from fan_config import load_fan_config
from gpio_manager import GpioError
from temp_sensors import SensorError
from thermal_controller import ThermalController

FIRMWARE = Path(__file__).resolve().parents[2] / "control-board-firmware"
SPEED = 5
CFG = BoardConfig(enabled=True, flap_enabled=True, flap_open_deg=30, flap_closed_deg=120, roller_enabled=True)


@pytest.fixture(scope="session")
def sim_binary():
    if not shutil.which("cargo") or not FIRMWARE.exists():
        pytest.skip("Rust is not installed")
    r = subprocess.run(["cargo", "build", "--locked", "-q", "-p", "board-core", "--example", "sim"], cwd=FIRMWARE,
                       capture_output=True, text=True)
    if r.returncode:
        pytest.fail(r.stderr[-2000:])
    return FIRMWARE / "target/debug/examples/sim"


class SimSerial:
    """Looks like a pyserial port; behind it is the firmware logic."""

    def __init__(self, binary):
        self.p = subprocess.Popen([binary, str(SPEED)], stdin=subprocess.PIPE, stdout=subprocess.PIPE)
        self.unplugged = False

    def write(self, data):
        if self.unplugged:
            raise OSError("device disconnected")
        self.p.stdin.write(data)
        self.p.stdin.flush()

    def world(self, line):
        self.p.stdin.write(f"!{line}\n".encode())
        self.p.stdin.flush()

    def readline(self):
        return self.p.stdout.readline()

    def reset_input_buffer(self):
        pass

    def close(self):
        pass


@pytest.fixture
def board(sim_binary):
    s = SimSerial(sim_binary)
    yield s
    s.p.kill()
    s.p.wait()


def make_link(board, cfg=CFG, **kw):
    def open_port():
        if board.unplugged:
            raise BoardError("control board not found on USB")
        return BoardPort("sim", opener=lambda _p: board)
    return BoardLink(cfg, open_port=open_port, **kw)


def until(fn, seconds=5.0):
    end = time.monotonic() + seconds
    while time.monotonic() < end:
        if fn():
            return True
        time.sleep(0.02)
    return False


def flap(link):
    return (link.status() or {}).get("flap")


# ---------------------------------------------------------------------------- settings
def test_default_is_off_and_harmless():
    link = BoardLink(load_board_config({}))
    link.start()
    link.begin("kyocera")
    assert link.wait_ready() is True and link.snapshot() is None and link._thread is None
    link.end()
    link.stop()


def test_config_values_and_warnings():
    c = load_board_config({"BOARD_ENABLED": "true", "BOARD_FLAP_ENABLED": "true"})
    assert not c.flap_enabled and "setup" in c.warnings[0]
    assert c.command().startswith("cfg flap=0 roller=0 switch=0 roller_pct=100")
    c = load_board_config({"BOARD_FLAP_ENABLED": "true", "BOARD_FLAP_OPEN_DEG": "0", "BOARD_FLAP_CLOSED_DEG": "90",
                           "BOARD_FLAP_PRINTERS": "Kyocera", "BOARD_ROLLER_PRINTERS": "epson"})
    assert "open=500 shut=1500" in c.command()
    assert c.flap_printers == {"kyocera"} and c.roller_printers == {"kyocera"} and len(c.warnings) == 1
    assert deg_to_us(180) == 2500


def test_missing_board_never_holds_up_a_print():
    link = BoardLink(CFG, open_port=lambda: BoardPort(find_port("/dev/does-not-exist")))
    link.start()
    try:
        link.begin("kyocera")
        t = time.monotonic()
        assert link.wait_ready() is False
        assert time.monotonic() - t < 1
        snap = link.snapshot()
        assert snap["connected"] is False and snap["fault"] == "control_board_offline"
        with pytest.raises(SensorError) as e:
            link.read_temp("air")
        assert e.value.code == "control_board_offline"
        with pytest.raises(GpioError):
            BoardFanDriver(link).set_fan(False)
    finally:
        link.stop()


# ---------------------------------------------------------------------------- with the real firmware logic
def test_kyocera_job_opens_flap_runs_roller_and_closes_after_pickup(board):
    link = make_link(board)
    link.start()
    try:
        assert until(lambda: flap(link) == "closed")
        link.begin("kyocera")
        assert link.wait_ready() is True
        assert flap(link) == "open"
        assert until(lambda: link.status()["roller"] == 100, 2)
        board.world("paper 1")
        assert until(lambda: link.snapshot()["paper"], 2)
        link.end()
        assert until(lambda: flap(link) == "waiting")
        assert link.status()["roller"] == 0
        time.sleep(1.5)
        assert flap(link) == "waiting"
        board.world("paper 0")
        assert until(lambda: flap(link) == "closed")
        assert link.snapshot() == {"connected": True, "firmware": "1.0.0", "printerTempC": 31.0, "airTempC": 27.0,
                                   "airHumidityPct": 50, "flap": "closed", "paper": False, "rollerOn": False, "fault": None}
    finally:
        link.stop()


def test_canon_job_opens_flap_without_roller(board):
    link = make_link(board)
    link.start()
    try:
        assert until(lambda: link.status())
        link.begin("canon", for_s=1.5)
        assert link.wait_ready() is True
        time.sleep(1)
        assert link.status()["roller"] == 0
        assert until(lambda: flap(link) != "open", 4)       # the timed print has ended by itself
    finally:
        link.stop()


def test_flap_that_does_not_open_is_reported_and_printing_goes_on(board):
    link = make_link(board, BoardConfig(**{**CFG.__dict__, "flap_switch": True}))
    link.start()
    try:
        assert until(lambda: link.status())
        link.begin("kyocera")
        assert link.wait_ready(1.5) is False
        assert link.snapshot()["fault"] == "flap_not_open"
        board.world("switch 1")
        assert until(lambda: link.snapshot()["fault"] is None, 2)
    finally:
        link.stop()


def test_unplugged_and_restarted_board_comes_back_with_its_settings(board, monkeypatch):
    monkeypatch.setattr("board_link.RECONNECT_S", 0.1)
    link = make_link(board)
    link.start()
    try:
        assert until(lambda: flap(link) == "closed")
        board.unplugged = True
        assert until(lambda: link._error is not None, 3)
        board.world("reset")
        board.unplugged = False
        assert until(lambda: link._error is None and flap(link) in ("closing", "closed"), 3)
    finally:
        link.stop()


def test_request_file_from_the_command_line(board, tmp_path):
    f = tmp_path / "board.request"
    link = make_link(board, request_file=f)
    link.start()
    try:
        assert until(lambda: link.status())
        f.write_text(f"kyocera {time.time() + 60:.0f}")
        assert until(lambda: flap(link) == "open", 4)
        f.unlink()
        assert until(lambda: flap(link) in ("run_on", "waiting"), 3)
        for bad in ("epson 9999999999", "kyocera 9999999999", "kyocera", "kyocera 5", ""):
            f.write_text(bad)
            assert link._requested() is None
    finally:
        link.stop()


def test_fan_controller_on_the_board(board):
    link = make_link(board)
    link.start()
    cfg = load_fan_config({"BOARD_ENABLED": "true", "FAN_CONTROL_ENABLED": "true", "FAN_GPIO_BACKEND": "board",
                           "FAN_TEMP_SOURCE": "board"})
    assert cfg.warnings == [] and (cfg.on_temp_c, cfg.off_temp_c) == (35.0, 30.0)
    now = [0.0]
    ctl = ThermalController(cfg, driver=BoardFanDriver(link), temp_reader=lambda: link.read_temp("air"),
                            printer_reader=lambda: link.read_temp("printer"), cpu_reader=lambda: 50.0, clock=lambda: now[0])
    try:
        assert until(lambda: (link.status() or {}).get("air_c") is not None)
        ctl.start()
        ctl.tick(False)
        assert ctl.snapshot()["fanState"] == "on"
        now[0] = 121
        ctl.tick(False)
        assert until(lambda: ctl.snapshot()["fanState"] == "off", 2)
        snap = ctl.snapshot()
        assert (snap["tempSource"], snap["cabinetTempC"], snap["fault"]) == ("control_board", 27.0, None)
        board.world("air none")
        assert until(lambda: link.status()["air_c"] is None, 9)       # held for 30 s of board time
        now[0] = 122
        ctl.tick(False)
        assert until(lambda: ctl.snapshot()["fanState"] == "on", 2)
        assert "air_sensor_" in ctl.snapshot()["fault"]
    finally:
        link.stop()


def test_guided_test_passes_on_a_good_board(board):
    lines = []
    bench = board_tool.Bench(BoardPort("sim", opener=lambda _p: board), ask=lambda _q: "y", say=lines.append,
                             sleep=lambda s: time.sleep(s / SPEED))
    threading.Timer(1.5, lambda: board.world("paper 1")).start()
    assert bench.run() is True, "\n".join(lines)
    assert [r[1] for r in bench.results] == [True] * 5


def test_flap_setup_returns_the_saved_angles(board):
    keys = iter(["--", "--", "+", "o", "d", "++", "++", "++", None, "c", "d"])
    said = []
    bench = board_tool.Bench(BoardPort("sim", opener=lambda _p: board), ask=lambda q: "n" if "switch" in q else "y",
                             say=said.append, sleep=lambda s: None)
    assert bench.flap(lambda _t: next(keys)) == {
        "BOARD_FLAP_OPEN_DEG": "72", "BOARD_FLAP_CLOSED_DEG": "102", "BOARD_FLAP_SWITCH": "false"}
    assert any("both positions" in s for s in said)


# ---------------------------------------------------------------------------- the printer-contact sensor
@pytest.mark.parametrize("printer,job,expected", [
    (30.0, False, (False, "idle_and_cool")),
    (42.0, False, (True, "hysteresis_band")),
    (45.0, False, (True, "printer_temp_high")),
    (None, False, (True, "printer_temp_read_failed")),
])
def test_printer_sensor_turns_the_fans_on(printer, job, expected):
    cfg = load_fan_config({"BOARD_ENABLED": "true", "FAN_CONTROL_ENABLED": "true", "FAN_TEMP_SOURCE": "board"})
    ctl = ThermalController(cfg, driver=None, temp_reader=lambda: 25.0, printer_reader=lambda: printer, clock=lambda: 0.0)
    assert ctl._decide(job, 25.0, 500.0, 40.0, printer) == expected


def test_board_backend_without_a_board_is_a_fault_not_a_crash():
    cfg = load_fan_config({"FAN_CONTROL_ENABLED": "true", "FAN_GPIO_BACKEND": "board", "FAN_TEMP_SOURCE": "board"})
    assert any("BOARD_ENABLED" in w for w in cfg.warnings)
    ctl = ThermalController(cfg)
    ctl.start()
    ctl.tick(False)
    assert "control_board_not_enabled" in ctl.snapshot()["fault"]
