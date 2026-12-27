"""
configure-printers.sh against stubbed CUPS commands: which address and TLS setting it picks, and that a
re-run (printbar repair, reinstall) keeps them. Real printer behaviour is UNVERIFIED here.
"""
import os
import shutil
import subprocess
from pathlib import Path

import pytest

AGENT_DIR = Path(__file__).resolve().parent.parent
BASH = shutil.which("bash")
pytestmark = pytest.mark.skipif(os.name == "nt" or not BASH, reason="needs a POSIX bash")

PLAIN = "ipp://10.0.0.5:631/ipp/print"
SECURE = "ipps://10.0.0.5:443/ipp/print"

# MODE: plain = answers plain IPP; secure = ipps with any TLS; tls12 = ipps, hangs unless TLS is capped; none
STUBS = {
    "ipptool": r'''
uri="$2"
capped() { grep -qs MaxTLS1.2 "$HOME/.cups/client.conf" "$PB_CUPS_DIR/client.conf"; }
case "$MODE:$uri" in
  plain:ipp://*|secure:ipps://*:443/*) ;;
  tls12:ipps://*:443/*) capped || exec sleep 60 ;;
  *) echo "status-code = server-error-service-unavailable"; exit 1 ;;
esac
echo "        printer-state (enum) = idle"
for m in $MODELS; do [[ "$uri" == *"//${m%%=*}:"* ]] && echo "        printer-make-and-model (textWithoutLanguage) = ${m#*=}"; done; true''',
    "lpadmin": r'''
echo "$*" >> "$T/lpadmin.log"
[[ "$*" == *"-v ipp"* && "$*" != *"-m "* ]] && echo "$4" > "$T/queue.$2"
[[ "$*" == *"-m everywhere"* ]] || exit 0
[[ -n "$LPADMIN_HANGS" ]] && exec sleep 60
while [[ $# -gt 0 ]]; do case "$1" in -p) q="$2"; shift;; -v) u="$2"; shift;; esac; shift; done
echo "$u" > "$T/queue.$q"
[[ -n "$LPADMIN_FAILS" ]] && { echo "lpadmin: Success" >&2; exit 1; }
printf '*InputSlot Auto/Auto: ""\n*InputSlot ByPassTray/MP: ""\n*InputSlot Tray1/Tray 1: ""\n' > "$PB_CUPS_DIR/ppd/$q.ppd"''',
    "lpstat": r'''
case "$1" in
  -r) echo "scheduler is running" ;;
  -v) [[ -f "$T/queue.$2" ]] && echo "device for $2: $(cat "$T/queue.$2")" ;;
esac''',
    "systemctl": 'echo "$*" >> "$T/systemctl.log"',
    "cupsenable": "true", "cupsaccept": "true",
    "ippfind": "true",
    # stands in for printer_finder.py MODEL_REGEX IP... (tested in test_printer_finder.py)
    "python3": 'echo "$*" >> "$T/finder.log"; echo "$LOCATED"', "lpinfo": "true",
}


@pytest.fixture
def pi(tmp_path):
    (tmp_path / "lib").mkdir()
    (tmp_path / "bin").mkdir()
    (tmp_path / "cups" / "ppd").mkdir(parents=True)
    (tmp_path / "cups" / "cupsd.conf").write_text("LogLevel warn\n")
    shutil.copy(AGENT_DIR / "lib" / "common.sh", tmp_path / "lib")
    text = (AGENT_DIR / "configure-printers.sh").read_text(encoding="utf-8")
    tcp = next(l for l in text.splitlines() if l.startswith("tcp_open()"))
    assert 'require_root "$@"' in text
    text = text.replace('require_root "$@"', "").replace(tcp, 'tcp_open() { [[ " $CLOSED " != *" $1 "* ]]; }')
    (tmp_path / "configure-printers.sh").write_text(text)
    for name, body in STUBS.items():
        p = tmp_path / "bin" / name
        p.write_text(f"#!{BASH}\n{body}\n")
        p.chmod(0o755)

    def run(mode, *args, kyocera=("--kyocera-ip", "10.0.0.5"), **env):
        e = {**os.environ, "PATH": f"{tmp_path / 'bin'}:{os.environ['PATH']}", "T": str(tmp_path), "MODE": mode, "CLOSED": "", "MODELS": "",
             "HOME": str(tmp_path), "PB_CUPS_DIR": str(tmp_path / "cups"), "PB_CUPS_TMP": str(tmp_path / "spool"), "PB_ENV_FILE": str(tmp_path / "none.env"),
             "PB_PROBE_TIMEOUT": "1", "PB_LPADMIN_TIMEOUT": "2", **env}
        e.pop("KYOCERA_IP", None)
        e.pop("CANON_IP", None)
        r = subprocess.run([BASH, str(tmp_path / "configure-printers.sh"), *kyocera, *args],
                           capture_output=True, text=True, env=e, timeout=60)
        assert r.returncode == 0, r.stderr
        return r.stdout + r.stderr

    def read(name):
        p = tmp_path / name
        return p.read_text() if p.exists() else ""

    run.read = read
    return run


def setups(pi):
    return [l for l in pi.read("lpadmin.log").splitlines() if "-m everywhere" in l]


def test_plain_ipp_printer_is_unchanged(pi):
    pi("plain")
    assert pi.read("queue.PRINTBAR_KYOCERA").strip() == PLAIN
    assert pi.read("cups/client.conf") == "" and "SSLOptions" not in pi.read("cups/cupsd.conf")
    assert "restart cups" not in pi.read("systemctl.log")


def test_secure_only_printer_without_tls_problem_gets_no_cap(pi):
    pi("secure")
    assert pi.read("queue.PRINTBAR_KYOCERA").strip() == SECURE
    assert pi.read("cups/client.conf") == ""


def test_tls12_cap_goes_into_both_files_and_cups_restarts_once(pi):
    pi("tls12")
    assert pi.read("queue.PRINTBAR_KYOCERA").strip() == SECURE
    pi("tls12")                                    # printbar repair
    assert pi.read("cups/client.conf").count("SSLOptions MaxTLS1.2") == 1
    assert pi.read("cups/cupsd.conf") == "LogLevel warn\nSSLOptions MaxTLS1.2\n"
    assert pi.read("systemctl.log").count("restart cups") == 1
    assert pi.read("queue.PRINTBAR_KYOCERA").strip() == SECURE
    assert len(setups(pi)) == 1                    # the working queue was left alone


def test_cap_set_by_hand_in_client_conf_is_completed(pi, tmp_path):
    # State of the first kiosk: client.conf was edited by hand, cupsd.conf was not.
    (tmp_path / "cups" / "client.conf").write_text("SSLOptions MaxTLS1.2\n")
    pi("tls12")
    assert "SSLOptions MaxTLS1.2" in pi.read("cups/cupsd.conf")
    assert pi.read("cups/client.conf") == "SSLOptions MaxTLS1.2\n"


def test_existing_ssl_options_are_kept(pi, tmp_path):
    (tmp_path / "cups" / "cupsd.conf").write_text("SSLOptions MinTLS1.2 MaxTLS1.3\nLogLevel warn")
    pi("tls12")
    assert pi.read("cups/cupsd.conf") == "SSLOptions MinTLS1.2 MaxTLS1.2\nLogLevel warn"


def test_half_made_queue_is_redone(pi):
    out = pi("secure", LPADMIN_FAILS="1")
    assert "lpadmin failed" in out and pi.read("queue.PRINTBAR_KYOCERA").strip() == SECURE
    assert "->" in pi("secure")                    # no --force needed
    assert len(setups(pi)) == 2


def test_hanging_lpadmin_is_stopped_and_named(pi):
    assert "took longer than 2s and was stopped" in pi("plain", LPADMIN_HANGS="1")


def test_printer_that_refuses_ipp_keeps_its_queue(pi):
    pi("plain")
    assert "refuses IPP" in pi("none")
    assert pi.read("queue.PRINTBAR_KYOCERA").strip() == PLAIN
    assert len(setups(pi)) == 1


def test_main_tray_is_sent_with_every_kyocera_job(pi):
    # Plain "-o InputSlot=" would only change the PPD; the printer never sees that.
    pi("plain", "--canon-ip", "10.0.0.5")
    trays = [l for l in pi.read("lpadmin.log").splitlines() if "InputSlot" in l]
    assert trays == ["-p PRINTBAR_KYOCERA -o InputSlot-default=Tray1"]


def canon_setup(pi, tmp_path, queue_ip, saved_ip, **env):
    (tmp_path / "queue.PRINTBAR_CANON").write_text(f"ipp://{queue_ip}:631/ipp/print\n")
    (tmp_path / "pb.env").write_text(f"CANON_IP={saved_ip}\n")
    pi("plain", PB_ENV_FILE=str(tmp_path / "pb.env"), **env)
    return pi.read("queue.PRINTBAR_CANON").strip(), pi.read("pb.env")


def test_repair_keeps_the_address_the_canon_moved_to(pi, tmp_path):
    uri, env = canon_setup(pi, tmp_path, "10.0.0.8", "10.0.0.7", LOCATED="10.0.0.8")
    assert "10.0.0.8 10.0.0.7" in pi.read("finder.log")            # the queue's own address is asked first
    assert uri == "ipp://10.0.0.8:631/ipp/print" and "CANON_IP=10.0.0.8" in env


def test_repair_uses_the_address_found_on_the_network(pi, tmp_path):
    uri, env = canon_setup(pi, tmp_path, "10.0.0.8", "10.0.0.7", LOCATED="10.0.0.9")
    assert uri == "ipp://10.0.0.9:631/ipp/print" and "CANON_IP=10.0.0.9" in env


def test_repair_keeps_the_queue_of_a_printer_that_is_off(pi, tmp_path):
    uri, env = canon_setup(pi, tmp_path, "10.0.0.8", "10.0.0.8", CLOSED="10.0.0.8")
    assert uri == "ipp://10.0.0.8:631/ipp/print" and "CANON_IP=10.0.0.8" in env


@pytest.mark.parametrize("args", [(), ("--kyocera-ip", "10.0.0.7", "--force")])
def test_kyocera_queue_is_never_set_to_the_canon(pi, tmp_path, args):
    # 2026-12-26: the router gave the Kyocera's address to the Canon, and a reinstall pointed B&W there.
    (tmp_path / "queue.PRINTBAR_KYOCERA").write_text("ipps://10.0.0.7:443/ipp/print\n")
    (tmp_path / "pb.env").write_text("KYOCERA_IP=10.0.0.5\n")
    out = pi("plain", kyocera=args, PB_ENV_FILE=str(tmp_path / "pb.env"), MODELS="10.0.0.7=Canon_GX6100")
    assert "10.0.0.7 belongs to another printer (Canon_GX6100)" in out
    assert pi.read("queue.PRINTBAR_KYOCERA").strip() == "ipps://10.0.0.7:443/ipp/print" and setups(pi) == []
    assert "KYOCERA_IP=10.0.0.5" in pi.read("pb.env")


def test_repair_keeps_the_secure_address_the_kyocera_moved_to(pi, tmp_path):
    (tmp_path / "queue.PRINTBAR_KYOCERA").write_text("ipps://10.0.0.8:443/ipp/print\n")
    (tmp_path / "cups" / "ppd" / "PRINTBAR_KYOCERA.ppd").write_text("*InputSlot Tray1/Tray 1: \"\"\n")
    (tmp_path / "pb.env").write_text("KYOCERA_IP=10.0.0.7\n")
    pi("tls12", kyocera=(), LOCATED="10.0.0.8", PB_ENV_FILE=str(tmp_path / "pb.env"))
    assert pi.read("queue.PRINTBAR_KYOCERA").strip() == "ipps://10.0.0.8:443/ipp/print"
    assert "KYOCERA_IP=10.0.0.8" in pi.read("pb.env") and setups(pi) == []


def test_failed_setup_goes_back_to_the_old_address(pi, tmp_path):
    (tmp_path / "queue.PRINTBAR_KYOCERA").write_text("ipp://10.0.0.7:631/ipp/print\n")
    (tmp_path / "cups" / "ppd" / "PRINTBAR_KYOCERA.ppd").write_text("options of the Canon\n")
    assert "lpadmin failed" in pi("secure", LPADMIN_FAILS="1")
    assert pi.read("queue.PRINTBAR_KYOCERA").strip() == "ipp://10.0.0.7:631/ipp/print"
    assert "->" in pi("secure") and pi.read("queue.PRINTBAR_KYOCERA").strip() == SECURE


def test_remembered_certificate_of_the_address_is_forgotten(pi, tmp_path):
    ssl = tmp_path / "spool" / ".cups" / "ssl"
    ssl.mkdir(parents=True)
    for ip in ("10.0.0.5", "10.0.0.6"):
        (ssl / f"{ip}.crt").write_text("x")
    pi("secure")
    assert [p.name for p in ssl.iterdir()] == ["10.0.0.6.crt"]
