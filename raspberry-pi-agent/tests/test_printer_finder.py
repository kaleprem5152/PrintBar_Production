"""printer_finder.py: a queue follows its printer to a new address, and only that printer."""
import socket
from unittest.mock import MagicMock

import pytest

import printer_finder as pf

OLD, NEW = "ipp://192.168.1.100:631/ipp/print", "ipp://192.168.1.103:631/ipp/print"
CANON = {"uuid": "urn:uuid:c1", "serial": "AB123", "model": "Canon GX6100 series"}
OTHER_CANON = {"uuid": "urn:uuid:c2", "serial": "ZZ999", "model": "Canon GX6100 series"}
KYOCERA = {"uuid": "urn:uuid:k1", "serial": "K1", "model": "Kyocera ECOSYS PA3500x"}


@pytest.fixture
def net(monkeypatch, tmp_path):
    """net.at = {uri: identity}; net.moves = lpadmin calls."""
    n = MagicMock(at={}, silent={}, moves=[], searches=0, rc=0)

    def discover(scheme):
        n.searches += 1
        return [u.split("/")[2].split(":")[0] for u in n.at]

    def run(cmd, **_):
        n.moves.append(cmd)
        return MagicMock(returncode=n.rc, stdout="", stderr="Forbidden")

    n.now = 1000.0
    monkeypatch.setattr(pf, "discover_addresses", discover)
    monkeypatch.setattr(pf, "sweep_addresses", lambda host, port: [u.split("/")[2].split(":")[0] for u in n.silent if f":{port}/" in u])
    monkeypatch.setattr(pf, "read_identity", lambda uri: n.at.get(uri) or n.silent.get(uri))
    monkeypatch.setattr(pf.subprocess, "run", run)
    monkeypatch.setattr(pf.time, "monotonic", lambda: n.now)
    n.new = lambda: pf.PrinterFinder("canon", r"GX6\d{3}", tmp_path / "id.json")
    n.finder = n.new()
    return n


def st(state="offline", uri=OLD, cups="idle", message=""):
    return {"state": state, "device_uri": uri, "cups_state": cups, "queue": "PRINTBAR_CANON", "cups_message": message}


def check(net, *statuses, job=False):
    return [net.finder.observe(s, job) for s in statuses]


def learn(net):
    net.at = {OLD: CANON}
    check(net, st("ready"))


def test_queue_follows_the_printer_to_its_new_address(net):
    learn(net)
    net.at = {NEW: CANON}
    assert check(net, st(), st()) == [False, True]     # one missed check is not enough
    assert net.moves == [["lpadmin", "-p", "PRINTBAR_CANON", "-v", NEW]]


def test_address_taken_by_a_device_that_is_no_printer(net):
    learn(net)
    net.at = {NEW: CANON}
    assert check(net, st("online"), st("unknown")) == [False, True]


def test_address_taken_by_another_printer(net):
    learn(net)
    net.at = {OLD: KYOCERA, NEW: CANON}
    check(net, st())                                   # the outage while the addresses changed
    assert check(net, st("ready")) == [True]


def test_identity_survives_a_restart(net):
    learn(net)
    net.finder = net.new()
    net.at = {NEW: OTHER_CANON}
    assert check(net, st(), st()) == [False, False]
    assert net.moves == []                             # somebody else's Canon


def test_serial_number_is_enough(net):
    learn(net)
    net.at = {NEW: {**CANON, "uuid": "urn:uuid:wifi"}}
    assert check(net, st(), st())[-1]


def test_unknown_identity_accepts_only_a_single_canon(net):
    net.at = {"ipp://192.168.1.101:631/ipp/print": KYOCERA, NEW: CANON}
    assert check(net, st(), st())[-1]
    net.finder, net.moves = net.new(), []
    net.at["ipp://192.168.1.109:631/ipp/print"] = OTHER_CANON
    assert not check(net, st(), st())[-1] and net.moves == []


def test_replacement_canon_set_up_by_staff_is_learned(net):
    learn(net)
    net.at = {NEW: OTHER_CANON}
    check(net, st("ready", NEW))
    assert net.finder._load() == OTHER_CANON


@pytest.mark.parametrize("status,job", [
    (st(cups="processing"), False),                    # CUPS would restart the job: pages twice
    (st(), True),
    (st("paper-out"), False),
    (st("jam"), False),
    (st("unavailable", cups="disabled"), False),
    (st(uri="usb://Canon/GX6170"), False),
])
def test_queue_is_left_alone(net, status, job):
    learn(net)
    net.at = {NEW: CANON}
    assert not any(check(net, status, status, status, job=job))
    assert net.moves == [] and net.searches == 0


def test_searches_slow_down_while_the_printer_is_off(net):
    learn(net)
    net.at = {}
    for _ in range(240):                               # one hour, a check every 15 s
        check(net, st())
        net.now += 15
    assert 12 <= net.searches <= 16


def test_failed_queue_change_is_retried(net):
    learn(net)
    net.at, net.rc = {NEW: CANON}, 1
    assert check(net, st(), st()) == [False, False]
    net.rc, net.now = 0, net.now + 31
    assert check(net, st()) == [True]


def test_broken_identity_file_does_not_stop_the_search(net):
    net.finder.state_file.write_text("[broken")
    net.at = {NEW: CANON}
    assert check(net, st(), st())[-1]
    check(net, st("ready", NEW))
    assert net.finder._load() == CANON


def test_read_identity_parses_ipptool_output(monkeypatch):
    monkeypatch.setattr(pf.ipp_query, "run_ipptool_text", lambda *a: (
        "        printer-uuid (uri) = urn:uuid:00000000-0000-1000-8000-5003CF80B36F\n"
        "        printer-device-id (textWithoutLanguage) = MFG:Canon;CMD:URF;MDL:GX6100 series;SN:AB123;\n"
        "        printer-make-and-model (textWithoutLanguage) = Canon GX6100 series\n"))
    assert pf.read_identity(NEW) == {"uuid": "urn:uuid:00000000-0000-1000-8000-5003cf80b36f", "serial": "AB123",
                                     "model": "Canon GX6100 series"}
    monkeypatch.setattr(pf.ipp_query, "run_ipptool_text", lambda *a: None)
    assert pf.read_identity(NEW) is None


K_OLD, K_NEW = "ipps://192.168.1.101:443/ipp/print", "ipps://192.168.1.104:443/ipp/print"


@pytest.mark.parametrize("known", [True, False])
def test_kyocera_that_does_not_announce_itself_is_found(net, tmp_path, known):
    net.finder = pf.PrinterFinder("kyocera", r"PA3500", tmp_path / "id.json")
    if known:
        net.at = {K_OLD: KYOCERA}
        check(net, st("ready", K_OLD))
    net.at, net.silent = {"ipps://192.168.1.103:443/ipp/print": CANON}, {K_NEW: KYOCERA}
    assert check(net, st(uri=K_OLD), st(uri=K_OLD)) == [False, True]
    assert net.moves[0][-1] == K_NEW                   # still secure IPP on 443


def test_canon_on_the_kyoceras_old_address_is_noticed_without_a_stored_identity(net, tmp_path):
    net.finder = pf.PrinterFinder("kyocera", r"PA3500", tmp_path / "id.json")
    net.at, net.silent = {K_OLD: CANON}, {K_NEW: KYOCERA}
    assert check(net, st("ready", K_OLD), st("ready", K_OLD)) == [False, True]


def test_sweep_finds_an_open_port_in_the_own_network():
    with socket.socket() as srv:
        srv.bind(("127.0.0.77", 0))
        srv.listen(8)
        assert pf.sweep_addresses("127.0.0.1", srv.getsockname()[1]) == ["127.0.0.77"]


@pytest.fixture
def lan(monkeypatch):
    """lan = {ip: model}; mDNS shows only the Canon."""
    models = {}
    monkeypatch.setattr(pf, "model_at", lambda ip: models.get(ip, ""))
    monkeypatch.setattr(pf, "discover_addresses", lambda *s: [i for i, m in models.items() if "Canon" in m])
    monkeypatch.setattr(pf, "sweep_addresses", lambda host, port: list(models))
    return models


def test_locate_does_not_trust_an_address_that_changed_hands(lan):
    lan.update({"192.168.1.101": CANON["model"], "192.168.1.104": KYOCERA["model"]})
    assert pf.locate("Kyocera|ECOSYS", ["192.168.1.101"]) == "192.168.1.104"
    assert pf.locate("Canon", ["192.168.1.103", "192.168.1.101"]) == "192.168.1.101"
    lan["192.168.1.105"] = KYOCERA["model"]
    assert pf.locate("Kyocera|ECOSYS", ["192.168.1.101"]) == ""      # two of them: no guess
    assert pf.locate("Epson", ["192.168.1.101"]) == ""


@pytest.mark.parametrize("message,moves", [
    ("The printer is unreachable at this time.", True),
    ("The printer may not exist or is unavailable at this time.", True),
    ("The printer is not responding.", False),         # possibly after the connection: pages may be out
    ("Waiting for job to complete.", False),
    ("", False),
])
@pytest.mark.parametrize("job", [True, False])
def test_only_a_job_that_never_reached_the_printer_lets_the_queue_move(net, job, message, moves):
    # 2026-12-26: a test page sent to the old address kept the Kyocera offline for over an hour.
    learn(net)
    net.at = {NEW: CANON}
    stuck = st(cups="processing", message=message)
    assert check(net, stuck, stuck, job=job) == [False, moves]


def test_plain_queue_finds_a_printer_that_accepts_secure_ipp_only(net, tmp_path, monkeypatch):
    # Setup ran while the Kyocera was away and left its queue on plain IPP, made for the Canon.
    monkeypatch.setattr(pf, "PPD_DIR", tmp_path)
    (tmp_path / "PRINTBAR_KYOCERA.ppd").write_text('*InputSlot ByPassTray/MP: ""\n*InputSlot Tray1/Tray 1: ""\n')
    net.finder = pf.PrinterFinder("kyocera", r"PA3500", tmp_path / "id.json")
    net.at, net.silent = {"ipp://192.168.1.100:631/ipp/print": CANON}, {K_NEW: KYOCERA}
    lost = {**st(uri="ipp://192.168.1.101:631/ipp/print"), "queue": "PRINTBAR_KYOCERA"}
    assert check(net, lost, lost) == [False, True]
    assert net.moves[0][:7] == ["lpadmin", "-p", "PRINTBAR_KYOCERA", "-v", K_NEW, "-m", "everywhere"]
    assert net.moves[1][-1] == "InputSlot-default=Tray1"
    net.moves, net.rc = [], 1                          # setup fails: back to the old address, never half
    net.finder = pf.PrinterFinder("kyocera", r"PA3500", tmp_path / "id.json")
    assert check(net, lost, lost) == [False, False] and net.moves[-1][-1] == lost["device_uri"]


def paused(reason="cups-pki-invalid, paused"):
    return {**st("unavailable", K_OLD, "disabled"), "queue": "PRINTBAR_KYOCERA", "reason": reason}


@pytest.mark.parametrize("who,status,job,opened", [
    (KYOCERA, paused(), False, True),
    (KYOCERA, paused(), True, False),                  # restarting CUPS would hit the running print
    (CANON, paused(), False, False),
    (None, paused(), False, False),
    (KYOCERA, paused("paused"), False, False),         # paused by staff
])
def test_queue_paused_over_a_certificate_is_reopened_for_our_own_printer(net, tmp_path, who, status, job, opened):
    restarts = []
    net.finder = pf.PrinterFinder("kyocera", r"PA3500", tmp_path / "id.json", lambda: (restarts.append(1) or True, ""))
    net.at = {K_OLD: who} if who else {}
    assert check(net, status, job=job) == [opened]
    assert len(restarts) == opened and net.moves == ([["cupsenable", "PRINTBAR_KYOCERA"]] if opened else [])
    assert check(net, status, job=job) == [False]      # not again within ten minutes
