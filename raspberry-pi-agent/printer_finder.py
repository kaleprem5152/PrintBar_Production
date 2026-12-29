"""
Finds a network printer again after its address changed (router restart, new DHCP lease, other Wi-Fi/cable)
and points its CUPS queue at the new address.

The queue stores a fixed IP, so a printer that comes back on another IP stays "offline" for ever. When the
saved address has stopped working, this module lists the printers on the network (ippfind, i.e. mDNS, then
every address of the kiosk's own network, for printers that do not announce themselves), asks each one who it
is, and moves the queue only to the SAME machine: same printer-uuid or serial number as last
seen. Until an identity was stored, the only printer of the expected model is accepted. Customer documents
must never go to somebody else's printer, so anything ambiguous is logged and left alone.

Only the queue's address changes (`lpadmin -p QUEUE -v URI`): options, PPD and other queues are untouched and
CUPS is not restarted. A queue with a job is moved only while that job never reached the printer: CUPS restarts
the job when the address changes, which could otherwise print pages twice.

When the queue uses plain IPP and the printer accepts secure IPP only, the queue was made for something else: it
is then set up again completely, as configure-printers.sh does.

CUPS also remembers the certificate it saw at each address and pauses the queue ("cups-pki-invalid") when another
one appears there. When our own printer answers at the address, the queue is opened again: restarting CUPS clears
the remembered certificates (packaging/cups-printbar.conf).

As a command, for configure-printers.sh:  printer_finder.py MODEL_REGEX IP [IP...]
prints the address of the only printer of that model: one of the given addresses, else found on the network.
"""
import ipaddress
import json
import logging
import os
import re
import socket
import subprocess
import sys
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from typing import Any, Callable, Dict, List, Optional, Set
from urllib.parse import urlparse

import ipp_query
from printer_monitor import PRINTABLE_STATES, STATE_OFFLINE, STATE_ONLINE, STATE_UNKNOWN

logger = logging.getLogger("printbar.finder")

FAILED_CHECKS_BEFORE_SEARCH = 2      # one missed check is not a moved printer
SEARCH_INTERVALS = (30, 60, 120, 300)  # seconds between searches while it stays away; the last one repeats
IDENTITY_REFRESH_SECONDS = 24 * 3600
REOPEN_INTERVAL = 600                # seconds between attempts to reopen a queue paused over a certificate
PPD_DIR = Path("/etc/cups/ppd")

# What the CUPS ipp backend says between the start of a job and its first connection to the printer. Not
# "not responding": that also comes after the connection, when pages may be out already.
NEVER_CONNECTED = re.compile(r"connecting to printer|may not exist or is unavailable|unreachable at this time", re.I)

_IDENTITY_TEST = """{
  NAME "printbar identity"
  OPERATION Get-Printer-Attributes
  GROUP operation-attributes-tag
  ATTR charset attributes-charset utf-8
  ATTR language attributes-natural-language en
  ATTR uri printer-uri $uri
  ATTR name requesting-user-name printbar
  ATTR keyword requested-attributes printer-uuid,printer-device-id,printer-make-and-model
}
"""


def read_identity(uri: str) -> Optional[Dict[str, str]]:
    """Who answers at this address: {"uuid", "serial", "model"} (empty when not reported), None if nobody."""
    text = ipp_query.run_ipptool_text(uri, _IDENTITY_TEST, 8.0)
    attrs = ipp_query.parse_ipptool_output(text or "")
    raw = {k: str(v.get("raw", "")) for k, v in attrs.items()}
    serial = re.search(r"(?:^|;)\s*(?:SN|SERN|SERIALNUMBER):([^;]+)", raw.get("printer-device-id", ""), re.I)
    found = {
        "uuid": raw.get("printer-uuid", "").strip().lower(),
        "serial": serial.group(1).strip() if serial else "",
        "model": raw.get("printer-make-and-model", "").strip(),
    }
    return found if any(found.values()) else None


def discover_addresses(*schemes: str) -> List[str]:
    """IPv4 addresses of the IPP printers that announce themselves on the network."""
    cmd = ["ippfind", "-T", "6", *(f"_{s}._tcp" for s in schemes), "--exec", "printf", "%s\\n", "{service_hostname}", ";"]
    try:
        res = subprocess.run(cmd, capture_output=True, text=True, timeout=15)
    except (OSError, subprocess.SubprocessError) as exc:
        logger.warning("Printer search failed: %s", exc)
        return []
    found: List[str] = []
    for host in dict.fromkeys(h.strip() for h in (res.stdout or "").splitlines() if h.strip()):
        try:
            infos = socket.getaddrinfo(host, None, socket.AF_INET, socket.SOCK_STREAM)
        except OSError as exc:
            logger.warning("Printer %s is announced on the network, but its address is unknown: %s", host, exc)
            continue
        found += [i[4][0] for i in infos if i[4][0] not in found]
    return found


def sweep_addresses(old_host: str, port: int) -> List[str]:
    """Addresses with this port open in the network (/24) through which the Pi reached the old address."""
    try:
        with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as s:
            s.connect((old_host, port))     # sends nothing: only asks for the route
            own = s.getsockname()[0]
        net = ipaddress.ip_network(f"{own}/24", strict=False)
    except (OSError, ValueError):
        return []
    if not net.is_private:
        return []

    def is_open(ip: str) -> bool:
        try:
            with socket.create_connection((ip, port), timeout=1.0):
                return True
        except OSError:
            return False

    ips = [str(ip) for ip in net.hosts() if str(ip) != own]
    with ThreadPoolExecutor(max_workers=64) as pool:
        return [ip for ip, ok in zip(ips, pool.map(is_open, ips)) if ok]


def model_at(ip: str) -> str:
    """Model of the printer at this address, asked over plain and secure IPP; empty when nobody tells."""
    for port, uri in ((631, f"ipp://{ip}:631/ipp/print"), (443, f"ipps://{ip}:443/ipp/print")):
        try:
            socket.create_connection((ip, port), timeout=2.0).close()
        except OSError:
            continue
        who = read_identity(uri)
        if who and who["model"]:
            return who["model"]
    return ""


def locate(model_pattern: str, known_ips: List[str]) -> str:
    """See the module text. Empty when not found, or when several printers of the model answer."""
    model = re.compile(model_pattern, re.I)
    for ip in known_ips:
        if model.search(model_at(ip)):
            return ip
    asked = set(known_ips)
    for find in (lambda: discover_addresses("ipp", "ipps"),
                 lambda: sweep_addresses(known_ips[0], 631) + sweep_addresses(known_ips[0], 443)):
        ips = [ip for ip in dict.fromkeys(find()) if ip not in asked]
        asked.update(ips)
        with ThreadPoolExecutor(max_workers=4) as pool:
            found = [ip for ip, name in zip(ips, pool.map(model_at, ips)) if model.search(name)]
        if found:
            return found[0] if len(found) == 1 else ""
    return ""


class PrinterFinder:
    """Watches the status of one printer; see the module text. Never raises."""

    def __init__(self, printer_id: str, model_pattern: str, state_file: Path,
                 restart_cups: Optional[Callable[[], Any]] = None):
        self.restart_cups = restart_cups     # () -> (ok, message)
        self._next_reopen = 0.0
        self.printer_id = printer_id
        self.model = re.compile(model_pattern, re.I)
        self.state_file = Path(state_file)
        self._failed = 0
        self._searches = 0
        self._next_search = 0.0
        self._identity_read_at = 0.0
        self._identity_uri = ""

    def observe(self, status: Dict[str, Any], job_active: bool) -> bool:
        """Call after every status check. True when the queue was moved to a new address."""
        try:
            return self._observe(status, job_active)
        except Exception as exc:
            logger.error("Printer finder (%s) failed: %s", self.printer_id, exc, exc_info=True)
            return False

    def _observe(self, status: Dict[str, Any], job_active: bool) -> bool:
        uri = status.get("device_uri") or ""
        if not uri.startswith(("ipp://", "ipps://")):
            return False   # USB or not set up
        state = status.get("state")
        if status.get("cups_state") == "disabled" and "cups-pki-" in str(status.get("reason")):
            return not job_active and self._reopen(uri, str(status.get("queue") or ""))
        if state in PRINTABLE_STATES:
            if job_active or self._remember(uri):
                self._failed = self._searches = 0
                self._next_search = 0.0
                return False
            # A different printer took over the old address: look for ours, as if this one were silent.
        elif state in (STATE_OFFLINE, STATE_ONLINE, STATE_UNKNOWN):
            self._identity_uri = ""   # whoever answers here next has to show its identity again
        else:
            self._failed = 0   # paper, jam, door: the printer itself answered
            return False
        self._failed += 1
        now = time.monotonic()
        if self._failed < FAILED_CHECKS_BEFORE_SEARCH or now < self._next_search:
            return False
        # A job that is still trying to connect printed nothing yet, and moving the queue is what gets it printed.
        unsent = status.get("cups_state") == "processing" and bool(NEVER_CONNECTED.search(status.get("cups_message", "")))
        if not unsent and (job_active or status.get("cups_state") != "idle"):
            return False
        moved = self._search(uri, str(status.get("queue") or ""))
        self._next_search = time.monotonic() + SEARCH_INTERVALS[min(self._searches, len(SEARCH_INTERVALS) - 1)]
        self._searches += 1
        return moved

    # --- identity ---------------------------------------------------------------------------------

    def _load(self) -> Dict[str, str]:
        try:
            data = json.loads(self.state_file.read_text(encoding="utf-8")).get(self.printer_id)
            return data if isinstance(data, dict) else {}
        except (OSError, ValueError, AttributeError):
            return {}

    def _save(self, identity: Dict[str, str]) -> None:
        try:
            data = json.loads(self.state_file.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            data = {}
        if not isinstance(data, dict):
            data = {}
        data[self.printer_id] = identity
        tmp = Path(str(self.state_file) + ".tmp")
        tmp.write_text(json.dumps(data), encoding="utf-8")
        os.replace(tmp, self.state_file)

    def _remember(self, uri: str) -> bool:
        """
        A printer answers at the queue's address: store who it is, so it can be recognised elsewhere.
        False when it is certainly not ours: another model, with another identity than the stored one (if any).
        A different unit of the same model is a replacement that staff set up, and is accepted.
        """
        now = time.monotonic()
        if uri == self._identity_uri and now - self._identity_read_at < IDENTITY_REFRESH_SECONDS:
            return True
        who = read_identity(uri)
        known = self._load()
        if who and who["model"] and not self._is_same(who, known) and not self.model.search(who["model"]):
            logger.warning("%s: the printer at %s is another one (%s)", self.printer_id, uri, who["model"])
            return False
        self._identity_uri, self._identity_read_at = uri, now
        if who and (who["uuid"] or who["serial"]) and self.model.search(who["model"]) and who != known:
            self._save(who)
            logger.info("%s identity stored: %s at %s", self.printer_id, who["model"], uri)
        return True

    def _is_same(self, who: Dict[str, str], known: Dict[str, str]) -> bool:
        return any(known.get(k) and known.get(k) == who.get(k) for k in ("uuid", "serial"))

    # --- search -----------------------------------------------------------------------------------

    def _search(self, uri: str, queue: str) -> bool:
        parsed = urlparse(uri)
        known = self._load()
        logger.warning("%s does not answer at %s: searching the network for it", self.printer_id, parsed.hostname)
        matches: Dict[str, Dict[str, str]] = {}
        others: Set[str] = set()
        old = str(parsed.hostname)
        port = parsed.port or (443 if parsed.scheme == "ipps" else 631)

        def same_kind(ip: str) -> str:
            return parsed._replace(netloc=f"{ip}:{parsed.port}" if parsed.port else ip).geturl()

        def secure(ip: str) -> str:
            return f"ipps://{ip}:443/ipp/print"

        rounds: List[Any] = [
            (lambda: discover_addresses(parsed.scheme), same_kind),
            (lambda: sweep_addresses(old, port), same_kind),
        ]
        if parsed.scheme == "ipp":
            rounds.append((lambda: [old] + sweep_addresses(old, 443), secure))
        asked: Set[str] = {uri}
        for find, address in rounds:
            uris = [u for u in dict.fromkeys(address(ip) for ip in find()) if u not in asked]
            asked.update(uris)
            with ThreadPoolExecutor(max_workers=4) as pool:   # a device that is no printer can take seconds
                answers = list(pool.map(read_identity, uris))
            for candidate, who in zip(uris, answers):
                if not who:
                    continue
                if self._is_same(who, known) if known else self.model.search(who["model"]):
                    matches[candidate] = who
                else:
                    others.add(f"{who['model'] or 'unknown model'} at {urlparse(candidate).hostname}")
            if matches:
                break
        # The same printer can answer twice (Wi-Fi and cable); two different ones are a guess.
        if len(matches) > 1 and len({w["uuid"] or w["serial"] or c for c, w in matches.items()}) > 1:
            logger.warning("%s: several possible printers (%s), none chosen", self.printer_id, ", ".join(matches))
            return False
        if not matches:
            logger.warning("%s not found on the network (switched off, asleep or on another network?)%s",
                           self.printer_id, f". Other printers: {', '.join(sorted(others))}" if others else "")
            return False
        new_uri, who = next(iter(matches.items()))
        rebuild = urlparse(new_uri).scheme != parsed.scheme
        setup = ["-m", "everywhere", "-o", "printer-error-policy=abort-job"] if rebuild else []
        error = self._run("lpadmin", "-p", queue, "-v", new_uri, *setup)
        if error:
            logger.error("%s found at %s, but its queue could not be changed: %s", self.printer_id, new_uri, error)
            if rebuild:   # not half: the new address with the options of another printer
                self._run("lpadmin", "-p", queue, "-v", uri)
            return False
        if rebuild:
            self._use_main_tray(queue)
        logger.warning("%s moved from %s to %s: queue %s updated", self.printer_id, uri, new_uri, queue)
        self._failed = self._searches = 0
        return True

    @staticmethod
    def _run(*cmd: str) -> str:
        """Error text, empty on success."""
        try:
            res = subprocess.run(list(cmd), capture_output=True, text=True, timeout=90, stdin=subprocess.DEVNULL)
        except (OSError, subprocess.SubprocessError) as exc:
            return str(exc)
        return "" if res.returncode == 0 else (res.stderr or res.stdout or f"exit {res.returncode}").strip()[:300]

    def _use_main_tray(self, queue: str) -> None:
        """Kyocera: paper from the cassette, not the multipurpose tray (prefer_main_tray in configure-printers.sh)."""
        if self.printer_id != "kyocera":
            return
        try:
            slot = re.search(r"^\*InputSlot (Tray1|Main)[/:]", (PPD_DIR / f"{queue}.ppd").read_text(errors="replace"), re.M)
        except OSError:
            slot = None
        error = self._run("lpadmin", "-p", queue, "-o", f"InputSlot-default={slot.group(1)}") if slot else "tray not found"
        if error:
            logger.warning("%s: main tray not set: %s", self.printer_id, error)

    def _reopen(self, uri: str, queue: str) -> bool:
        """CUPS paused the queue because the certificate at this address changed. True when it is open again."""
        now = time.monotonic()
        if self.restart_cups is None or now < self._next_reopen:
            return False
        self._next_reopen = now + REOPEN_INTERVAL
        who, known = read_identity(uri), self._load()
        if not who or not (self._is_same(who, known) if known else self.model.search(who["model"])):
            logger.warning("%s: queue paused, and the printer at %s is not the known one. Run: sudo printbar repair",
                           self.printer_id, uri)
            return False
        ok, message = self.restart_cups()
        error = "" if ok else str(message)
        for _ in range(10):
            if not ok:
                break
            error = self._run("cupsenable", queue)
            if not error:
                break
            time.sleep(1)
        if error:
            logger.error("%s: queue paused over a new certificate, not reopened: %s", self.printer_id, error)
            return False
        logger.warning("%s: queue reopened after the printer changed its certificate", self.printer_id)
        return True


if __name__ == "__main__":
    print(locate(sys.argv[1], sys.argv[2:]) if len(sys.argv) > 2 else "")
