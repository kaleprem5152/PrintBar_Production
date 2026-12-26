"""The flap on the Pi itself: a servo on the hardware PWM. A folder with the same files stands in for /sys/class/pwm."""
import os
import subprocess
import threading
import time

import pytest

import pi_flap
from pi_flap import NS_PER_DEG, PiFlap, load_flap_config

CLOSED, OPEN = 1_300_000, 1_300_000 + 70 * NS_PER_DEG
ENV = {"FLAP_ENABLED": "true", "FLAP_CLOSED_NS": str(CLOSED), "FLAP_OPEN_NS": str(OPEN), "FLAP_CLOSE_SECONDS": "0.4"}


@pytest.fixture
def pwm(tmp_path, monkeypatch):
    chip = tmp_path / "1f00098000.pwm" / "pwmchip0"
    (chip / "pwm0").mkdir(parents=True)
    for name in ("period", "duty_cycle", "enable"):
        (chip / "pwm0" / name).write_text("0")
    cls = tmp_path / "class"
    cls.mkdir()
    (cls / "pwmchip0").symlink_to(chip)
    monkeypatch.setattr(pi_flap, "PWM_CLASS", str(cls))
    monkeypatch.setattr(pi_flap, "STEP_S", 0.002)
    monkeypatch.setattr(pi_flap, "SETTLE_S", 0.05)
    monkeypatch.setattr(pi_flap, "RETRY_S", 0.05)
    monkeypatch.setattr(pi_flap, "POLL_S", 0.05)
    return chip / "pwm0"


@pytest.fixture
def make(pwm, tmp_path):
    made = []

    def _make(**env):
        f = PiFlap(load_flap_config({**ENV, **env}), request_file=tmp_path / "board.request")
        made.append(f)
        f.start()
        return f
    yield _make
    for f in made:
        f.stop()


def duty(pwm):
    return int((pwm / "duty_cycle").read_text() or 0)


def signal_on(pwm):
    return (pwm / "enable").read_text() == "1"


def until(fn, seconds=4.0):
    end = time.monotonic() + seconds
    while time.monotonic() < end:
        if fn():
            return True
        time.sleep(0.005)
    return False


def is_closed(f):
    return lambda: f.status()["state"] == "closed"


def test_settings():
    assert load_flap_config({}).enabled is False
    c = load_flap_config({k: v for k, v in ENV.items() if k != "FLAP_CLOSE_SECONDS"})
    assert (c.enabled, c.closed_ns, c.open_ns, c.close_s, c.warnings) == (True, CLOSED, OPEN, 6.0, [])
    for bad in ({"FLAP_OPEN_NS": ""}, {"FLAP_OPEN_NS": str(CLOSED + 5)}, {"FLAP_CLOSED_NS": "9000000"}):
        c = load_flap_config({**ENV, **bad})
        assert not c.enabled and "printbar flap on" in c.warnings[-1]


def test_job_opens_the_flap_and_it_closes_after_the_print(make, pwm):
    f = make()
    assert until(is_closed(f)) and duty(pwm) == CLOSED and not signal_on(pwm)
    f.begin("kyocera")
    assert f.wait_ready() is True
    assert duty(pwm) == OPEN and signal_on(pwm) and (pwm / "period").read_text() == "20000000"
    time.sleep(0.6)                                  # longer than FLAP_CLOSE_SECONDS: a long print keeps it open
    assert duty(pwm) == OPEN and signal_on(pwm)
    f.end()
    ended = time.monotonic()
    time.sleep(0.2)
    f.end()                                          # the agent's idle loop repeats it: the time must not start again
    assert duty(pwm) == OPEN
    assert until(lambda: duty(pwm) != OPEN)
    assert 0.35 < time.monotonic() - ended < 0.55
    assert until(is_closed(f)) and duty(pwm) == CLOSED and not signal_on(pwm)


def test_next_job_keeps_it_open_or_opens_it_again_while_closing(make, pwm):
    f = make()
    assert until(is_closed(f))
    f.begin("canon")
    assert f.wait_ready()
    f.end()
    time.sleep(0.2)
    f.begin("kyocera")
    time.sleep(0.6)
    assert duty(pwm) == OPEN
    f.end()
    assert until(lambda: CLOSED < duty(pwm) < OPEN - 10 * NS_PER_DEG)
    f.begin("kyocera")
    assert f.wait_ready() and duty(pwm) == OPEN


def test_movement_is_smooth(make, pwm, monkeypatch):
    f = make()
    assert until(is_closed(f))
    seen = [CLOSED]
    real = f._servo.move
    monkeypatch.setattr(f._servo, "move", lambda ns: (seen.append(ns), real(ns)))
    f.begin("kyocera")
    assert f.wait_ready()
    assert seen[-1] == OPEN and max(b - a for a, b in zip(seen, seen[1:])) < 2 * NS_PER_DEG
    assert min(b - a for a, b in zip(seen, seen[1:])) >= 0


def test_test_page_and_request_file(make, pwm, tmp_path):
    f = make()
    assert until(is_closed(f))
    f.begin("kyocera", for_s=0.2)
    assert f.wait_ready()
    assert until(is_closed(f))
    (tmp_path / "board.request").write_text(f"kyocera {time.time() + 60:.2f}")
    assert until(lambda: duty(pwm) == OPEN)
    (tmp_path / "board.request").unlink()
    assert until(is_closed(f))


def test_restart_closes_a_flap_left_open_unless_its_print_goes_on(make, pwm):
    (pwm / "duty_cycle").write_text(str(OPEN))
    f = make()
    f.begin("kyocera")                               # the reconciler: the printer still has this job
    time.sleep(0.6)
    assert duty(pwm) == OPEN
    f.stop()
    assert duty(pwm) == OPEN and signal_on(pwm)      # held for the next start
    g = make()
    assert until(is_closed(g)) and duty(pwm) == CLOSED


def test_stop_closes_the_flap(make, pwm):
    f = make()
    f.begin("kyocera")
    assert f.wait_ready()
    f.end()
    f.stop()
    assert not f._thread.is_alive() and duty(pwm) == CLOSED and not signal_on(pwm)


def test_missing_servo_output_never_holds_up_a_print_and_recovers(make, pwm, caplog):
    away = pwm.with_name("away")
    pwm.rename(away)
    f = make()
    f.begin("kyocera")
    t = time.monotonic()
    assert f.wait_ready() is False
    assert time.monotonic() - t < 1
    assert "restart agent" in f.status()["error"]
    time.sleep(0.3)
    assert len([r for r in caplog.records if "Trying again" in r.message]) == 1
    away.rename(pwm)
    assert until(lambda: f.status() == {"state": "open", "error": None})


def test_prepare_makes_the_channel_for_the_agents_user(tmp_path, monkeypatch):
    chip = tmp_path / "1f00098000.pwm" / "pwmchip0"
    cls = tmp_path / "class"
    cls.mkdir()
    monkeypatch.setattr(pi_flap, "PWM_CLASS", str(cls))
    ran, owned = [], []

    def kernel_exports():
        while not (chip / "export").exists():
            time.sleep(0.01)
        (chip / "pwm0").mkdir()
        for name in ("period", "duty_cycle", "enable"):
            (chip / "pwm0" / name).write_text("0")

    def fake_run(cmd, check):
        ran.append(cmd[0])
        if cmd[0] == "dtoverlay":
            chip.mkdir(parents=True)
            (cls / "pwmchip0").symlink_to(chip)
            threading.Thread(target=kernel_exports, daemon=True).start()
        return subprocess.CompletedProcess(cmd, 0)

    monkeypatch.setattr(pi_flap.subprocess, "run", fake_run)
    monkeypatch.setattr(pi_flap.shutil, "chown", lambda p, user: owned.append((os.path.basename(p), user)))
    monkeypatch.setenv("FLAP_ENABLED", "false")
    assert pi_flap.main(["prepare", "printbar"]) == 0 and ran == []
    for k, v in ENV.items():
        monkeypatch.setenv(k, v)
    assert pi_flap.main(["prepare", "printbar"]) == 0
    assert ran == ["dtoverlay", "pinctrl"]
    assert owned == [(n, "printbar") for n in ("period", "duty_cycle", "enable")]
    assert pi_flap.main(["prepare", "printbar"]) == 0          # every later start: the overlay is not loaded twice
    assert ran == ["dtoverlay", "pinctrl", "pinctrl"]
