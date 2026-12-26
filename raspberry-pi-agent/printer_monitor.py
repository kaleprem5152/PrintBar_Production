"""
PrintBar Printer Monitor — multi-method printer status.

Methods (each independent; results are recorded under result["methods"]):
  1. CUPS queue: exists / enabled / accepting (lpstat or pycups). A missing queue is
     UNAVAILABLE, never ready.
  2. TCP reachability of the printer host on 631 (IPP) and 9100 (raw).
  3. IPP Get-Printer-Attributes straight from the printer: ipptool first, then a
     built-in raw IPP client. This is the only method that can prove "ready".
  4. USB presence via lsusb when the CUPS device-uri is usb://.
  5. Optional SNMP (snmpget) toner level.

States (strings are the wire values):
  ready        printer answered IPP: idle, no blocking reason, queue enabled
  printing     printer answered IPP: processing
  low-paper    printable, but the printer reports media-low
  paper-out    media-empty / media-needed
  jam          media-jam
  error        stopped / door open / toner empty / other blocking reason
  offline      host not reachable on 631 or 9100, or printer reports offline
  online       reachable (TCP or USB) but the printer's own status could not be read
               -> NOT printable: unverified
  unavailable  the CUPS queue is missing, disabled or not accepting jobs
  unknown      could not determine (no CUPS client, no address, malformed IPP reply)

STRICT RULES:
- A queue that merely exists is never "ready".
- Paper counts are reported in two separate blocks: paper["measured"] (read from the
  printer's printer-input-tray, None if not reported) and paper["estimated"] (filled in
  by the agent from the cloud counter). They are never merged.
- No fabricated toner/paper values: unknown stays None.
"""
import http.client
import socket
import subprocess
import re
import time
import logging
import struct
import importlib
from typing import Dict, Any, Optional, Tuple, List
from urllib.parse import urlparse

import ipp_query

logger = logging.getLogger("printbar.monitor")

STATE_READY       = "ready"
STATE_PRINTING    = "printing"
STATE_LOW_PAPER   = "low-paper"
STATE_PAPER_OUT   = "paper-out"
STATE_PAPER_JAM   = "jam"
STATE_ERROR       = "error"
STATE_OFFLINE     = "offline"
STATE_ONLINE      = "online"
STATE_UNAVAILABLE = "unavailable"
STATE_UNKNOWN     = "unknown"

# Legacy names kept so older imports keep working (they map onto the states above).
STATE_JAM         = STATE_PAPER_JAM
STATE_DISABLED    = STATE_UNAVAILABLE
STATE_COVER_OPEN  = STATE_ERROR
STATE_WARNING     = STATE_ERROR

# States in which a print job may be submitted.
PRINTABLE_STATES = (STATE_READY, STATE_PRINTING, STATE_LOW_PAPER)

_IPP_STATE_IDLE       = 3
_IPP_STATE_PROCESSING = 4
_IPP_STATE_STOPPED    = 5

# Ordered by severity: the first keyword found in printer-state-reasons wins.
_REASON_PRIORITY: List[Tuple[str, str]] = [
    ("media-jam",           STATE_PAPER_JAM),
    ("jammed",              STATE_PAPER_JAM),
    ("media-empty",         STATE_PAPER_OUT),
    ("media-needed",        STATE_PAPER_OUT),
    ("tray-missing",        STATE_PAPER_OUT),
    ("door-open",           STATE_ERROR),
    ("cover-open",          STATE_ERROR),
    ("output-tray-missing", STATE_ERROR),
    ("offline",             STATE_OFFLINE),
    ("shutdown",            STATE_OFFLINE),
    ("toner-empty",         STATE_ERROR),
    ("ink-empty",           STATE_ERROR),
    ("marker-supply-empty", STATE_ERROR),
    ("developer-empty",     STATE_ERROR),
    ("spool-area-full",     STATE_ERROR),
    ("output-area-full",    STATE_ERROR),
    ("paused",              STATE_UNAVAILABLE),
    ("moving-to-paused",    STATE_UNAVAILABLE),
    ("media-low",           STATE_LOW_PAPER),
]
_REASON_MAP = dict(_REASON_PRIORITY)  # backwards-compatible view

# printer-input-tray names of trays that are fed by hand, not the normal paper supply.
_SIDE_TRAY = re.compile(r"multi|by-?pass|manual|^mp|^auto$", re.I)

# Model names that prove another printer answers at this printer's address (the router gave it away).
_FOREIGN_MODEL = {"kyocera": re.compile(r"canon|maxify", re.I), "canon": re.compile(r"kyocera|ecosys", re.I)}

_USB_VENDORS = {"kyocera": ("0482", "kyocera"), "canon": ("04a9", "canon")}


def _ts(t: float) -> str:
    return time.strftime("%Y-%m-%d %H:%M:%S IST", time.localtime(t))


class PrinterMonitor:
    """Unified printer status checker for the PrintBar printers."""

    def __init__(
        self,
        kyocera_ip: str = "",
        canon_ip: str = "",
        kyocera_queue: str = "PRINTBAR_KYOCERA",
        canon_queue: str = "PRINTBAR_CANON",
    ):
        self.kyocera_ip    = kyocera_ip
        self.canon_ip      = canon_ip
        self.kyocera_queue = kyocera_queue
        self.canon_queue   = canon_queue

        self.last_check_times: Dict[str, float] = {}
        self.last_successful_times: Dict[str, float] = {}

    def get_all_printer_status(self) -> Dict[str, Dict[str, Any]]:
        return {
            "kyocera": self.get_unified_status("kyocera", self.kyocera_ip, self.kyocera_queue),
            "canon":   self.get_unified_status("canon",   self.canon_ip,   self.canon_queue),
        }

    get_all_printers_status = get_all_printer_status

    # ------------------------------------------------------------------
    # Unified status
    # ------------------------------------------------------------------

    def get_unified_status(self, printer_id: str, ip: str, queue: str) -> Dict[str, Any]:
        now = time.time()
        self.last_check_times[printer_id] = now

        result: Dict[str, Any] = {
            "printer_id":  printer_id,
            "queue":       queue,
            "ip":          ip,
            "state":       STATE_UNKNOWN,
            "reason":      "",
            "source":      "none",
            "reachable":   False,
            "cups_state":  None,
            "ipp_state":   None,
            "snmp_status": "unsupported",
            "toner_pct":   None,  # None = not reported by the printer
            "markers":     {},
            "methods":     {"cups": None, "tcp631": None, "tcp9100": None, "ipp": "skipped", "usb": None},
            "paper":       {"measured": None, "estimated": None},
            "device_uri":  None,
            "last_checked_at": _ts(now),
            "last_successful_at": None,
        }

        def _succeeded() -> None:
            self.last_successful_times[printer_id] = now
            result["last_successful_at"] = _ts(now)

        # 1. CUPS queue
        cups_info = self._check_cups_queue(queue)
        result["cups_state"] = cups_info.get("state")
        result["cups_message"] = str(cups_info.get("message") or "")
        result["methods"]["cups"] = cups_info.get("state")
        result["device_uri"] = cups_info.get("device_uri")

        if cups_info.get("state") is None:
            result.update(
                state=STATE_UNKNOWN, source="cups", reachable=False,
                reason=cups_info.get("reason") or "CUPS client not available.",
            )
            return result
        if cups_info.get("state") == "missing":
            result.update(
                state=STATE_UNAVAILABLE, source="cups", reachable=False,
                reason=cups_info.get("reason") or f"CUPS queue '{queue}' does not exist on this system.",
            )
            return result
        if cups_info.get("state") in ("disabled", "not_accepting"):
            result.update(
                state=STATE_UNAVAILABLE, source="cups", reachable=True,
                reason=cups_info.get("reason") or "Queue is disabled or not accepting jobs in CUPS.",
            )
            return result

        # 2. Where is the printer? The address the queue prints to (it can move: printer_finder.py),
        # else the configured IP.
        device_uri = cups_info.get("device_uri") or ""
        host = self._host_of_uri(device_uri) or ip
        result["ip"] = host
        is_usb = device_uri.startswith("usb:")

        reachable = False
        if host:
            r631 = self._check_tcp(host, 631)
            r9100 = self._check_tcp(host, 9100)
            result["methods"]["tcp631"], result["methods"]["tcp9100"] = r631, r9100
            reachable = r631 or r9100
            port = self._port_of_uri(device_uri)
            if not reachable and port not in (None, 631, 9100):   # e.g. secure IPP on 443
                reachable = self._check_tcp(host, port)
        if is_usb or (not host and not device_uri):
            usb = self._check_usb(printer_id, device_uri)
            result["methods"]["usb"] = usb
            if usb:
                reachable = True
        result["reachable"] = reachable

        if not host and not is_usb:
            result.update(
                state=STATE_UNKNOWN, source="cups",
                reason="No printer address: set KYOCERA_IP/CANON_IP or use a network/USB queue.",
            )
            return result

        if not reachable:
            where = f"at {host} (ports 631, 9100)" if host else "on USB (lsusb)"
            result.update(
                state=STATE_OFFLINE, source="tcp" if host else "usb",
                reason=f"Printer {where} not reachable.",
            )
            return result

        # 3. IPP attributes from the printer itself (only network printers)
        ipp_reason = ""
        if host:
            ipp_info = self._check_ipp_status(host, device_uri=device_uri)
            if ipp_info.get("parse_error"):
                result["methods"]["ipp"] = "parse_error"
                logger.warning("IPP parsing failure from %s — response malformed or truncated.", host)
                result.update(
                    state=STATE_UNKNOWN, source="ipp_parse_error",
                    reason="Malformed or truncated IPP response from printer.",
                )
                return result

            if ipp_info.get("success"):
                result["methods"]["ipp"] = ipp_info.get("method", "ok")
                model, foreign = str(ipp_info.get("model") or ""), _FOREIGN_MODEL.get(printer_id)
                if foreign and foreign.search(model):
                    # Never "ready": this queue's jobs would come out of the other printer.
                    result.update(
                        state=STATE_OFFLINE, source="ipp", reachable=False,
                        reason=f"Another printer ({model}) has the address {host}. If this stays: sudo printbar repair",
                    )
                    return result
                result["ipp_state"] = ipp_info.get("printer_state")
                result["markers"] = ipp_info.get("markers", {}) or {}
                if "toner" in ipp_info:
                    result["toner_pct"] = ipp_info["toner"]
                elif result["markers"]:
                    result["toner_pct"] = min(result["markers"].values())
                result["paper"]["measured"] = self._measured_paper(ipp_info)

                derived = self._classify_ipp(ipp_info)
                reasons = ipp_info.get("printer_state_reasons", "")
                if ipp_info.get("accepting_jobs") is False and derived in PRINTABLE_STATES:
                    derived, reasons = STATE_UNAVAILABLE, "Printer reports it is not accepting jobs."

                if derived in PRINTABLE_STATES:
                    if cups_info.get("state") in ("idle", "processing"):
                        result.update(
                            state=derived, source="ipp+cups",
                            reason=reasons if derived == STATE_LOW_PAPER else "",
                        )
                        _succeeded()
                        return result
                    result.update(
                        state=STATE_UNKNOWN, source="cups",
                        reason=cups_info.get("reason") or "CUPS queue state unknown",
                    )
                    return result
                if derived != STATE_UNKNOWN:
                    result.update(state=derived, source="ipp", reason=reasons)
                    _succeeded()
                    return result
            else:
                result["methods"]["ipp"] = "failed"
                ipp_reason = ipp_info.get("reason") or ""

        # 4. SNMP (optional)
        if host:
            snmp_info = self._check_snmp(host)
            if snmp_info.get("supported"):
                result["snmp_status"] = "active"
                if snmp_info.get("toner_pct") is not None:
                    result["toner_pct"] = snmp_info.get("toner_pct")

        # 5. Reachable but its own status could not be read: ONLINE (unverified), never READY.
        result.update(
            state=STATE_ONLINE,
            source="usb" if is_usb and not host else "tcp",
            reason=ipp_reason or "Reachable, but the printer did not return its status (IPP unavailable). Not verified ready.",
        )
        return result

    @staticmethod
    def _host_of_uri(uri: str) -> str:
        if not uri or "://" not in uri:
            return ""
        try:
            parsed = urlparse(uri)
            if parsed.scheme not in ("ipp", "ipps", "http", "https", "socket", "lpd"):
                return ""   # usb://Vendor/Model has a "hostname" that is not a host
            return parsed.hostname or ""
        except ValueError:
            return ""

    @staticmethod
    def _port_of_uri(uri: str) -> Optional[int]:
        """TCP port of an ipp(s):// queue address, None for anything else."""
        try:
            parsed = urlparse(uri or "")
            default = {"ipp": 631, "ipps": 443}.get(parsed.scheme)
            return (parsed.port or default) if default else None
        except ValueError:
            return None

    @staticmethod
    def _measured_paper(ipp_info: Dict[str, Any]) -> Optional[Dict[str, Any]]:
        """Paper actually reported by the printer (printer-input-tray). None if it reports nothing."""
        trays = ipp_info.get("input_trays") or []
        known = [t for t in trays if t.get("sheets") is not None]
        if not known:
            return None
        return {
            "sheets": sum(t["sheets"] for t in known),
            "capacity": sum(t["capacity"] for t in known if t.get("capacity")) or None,
            "trays": trays,
            "source": "ipp-input-tray",
            "measured_at": _ts(time.time()),
        }

    # ------------------------------------------------------------------
    # CUPS queue inspection
    # ------------------------------------------------------------------

    def _check_cups_queue(self, queue: str) -> Dict[str, Any]:
        info: Dict[str, Any] = {"state": None, "reason": "", "device_uri": None}

        try:
            cups = importlib.import_module("cups")
            conn = cups.Connection()
            printers = conn.getPrinters()
            if queue in printers:
                p = printers[queue]
                state_code = p.get("printer-state", 0)
                state_map = {3: "idle", 4: "processing", 5: "disabled"}
                info["state"] = state_map.get(state_code, "unknown")
                info["reason"] = p.get("printer-state-reasons", "")
                if isinstance(info["reason"], (list, tuple)):
                    info["reason"] = ", ".join(info["reason"])
                info["device_uri"] = p.get("device-uri")
                info["message"] = p.get("printer-state-message")
                if p.get("printer-is-accepting-jobs") is False and info["state"] != "disabled":
                    info["state"] = "not_accepting"
                return info
            info["state"] = "missing"
            return info
        except Exception:
            pass

        try:
            res = subprocess.run(["lpstat", "-p", queue], capture_output=True, text=True, timeout=5)
            if res.returncode == 0:
                out = res.stdout.lower()
                if "is idle" in out:
                    info["state"] = "idle"
                elif "is printing" in out or "now printing" in out:
                    info["state"] = "processing"
                    info["message"] = " ".join(line.strip() for line in res.stdout.splitlines()[1:])
                elif "is disabled" in out or "disabled since" in out:
                    info["state"] = "disabled"
                    m = re.search(r"disabled since.*?-\s*(.*)", res.stdout, re.IGNORECASE)
                    if m:
                        info["reason"] = m.group(1).strip()
                else:
                    info["state"] = "unknown"
                if info["state"] in ("idle", "processing"):
                    try:
                        acc = subprocess.run(["lpstat", "-a", queue], capture_output=True, text=True, timeout=5)
                        if acc.returncode == 0 and "not accepting" in acc.stdout.lower():
                            info["state"] = "not_accepting"
                            info["reason"] = "Queue is not accepting requests."
                    except Exception:
                        pass
                    try:
                        v = subprocess.run(["lpstat", "-v", queue], capture_output=True, text=True, timeout=5)
                        m = re.search(r"device for [^:]+:\s*(\S+)", v.stdout or "")
                        if m:
                            info["device_uri"] = m.group(1)
                    except Exception:
                        pass
            else:
                info["state"] = "missing"
        except FileNotFoundError:
            info["state"] = None
            info["reason"] = "CUPS client binary (lpstat) not installed on host"
        except Exception as exc:
            info["state"] = "unknown"
            info["reason"] = str(exc)

        return info

    # ------------------------------------------------------------------
    # USB
    # ------------------------------------------------------------------

    def _check_usb(self, printer_id: str, device_uri: str = "") -> Optional[bool]:
        """True/False if lsusb can tell whether this vendor's device is attached; None if lsusb is missing."""
        vid, name = _USB_VENDORS.get(printer_id, ("", printer_id))
        try:
            res = subprocess.run(["lsusb"], capture_output=True, text=True, timeout=5)
        except Exception:
            return None
        out = (res.stdout or "").lower()
        return bool(vid and f"id {vid}:" in out) or (name.lower() in out)

    # ------------------------------------------------------------------
    # TCP reachability
    # ------------------------------------------------------------------

    def _check_tcp(self, ip: str, port: int, timeout: float = 3.0) -> bool:
        if not ip:
            return False
        try:
            with socket.create_connection((ip, port), timeout=timeout):
                return True
        except (OSError, socket.timeout):
            return False

    # ------------------------------------------------------------------
    # IPP (RFC 8011) Query & Parsing
    # ------------------------------------------------------------------

    def _check_ipp_status(self, ip: str, port: int = 631, device_uri: str = "") -> Dict[str, Any]:
        """Ask the printer for its attributes: ipptool if installed, else the built-in raw IPP client."""
        uri = device_uri if device_uri.startswith(("ipp://", "ipps://")) else f"ipp://{ip}:{port}/ipp/print"
        via_tool = ipp_query.printer_attributes_ipptool(uri)
        if via_tool:
            return via_tool
        if uri.startswith("ipps://"):
            # CUPS prints through the same TLS code as ipptool: if ipptool gets no answer, a job would
            # hang too. So there is no second method here that could wrongly report "ready".
            return {"success": False, "markers": {},
                    "reason": "The printer did not answer over secure IPP. Run: sudo printbar repair"}
        raw = self._check_ipp_raw(ip, port)
        if raw.get("success"):
            raw["method"] = "raw-ipp"
        return raw

    def _check_ipp_raw(self, ip: str, port: int = 631) -> Dict[str, Any]:
        result: Dict[str, Any] = {"success": False, "markers": {}}
        if not ip:
            return result
        try:
            ipp_request = self._build_ipp_get_printer_attrs(ip, port)
            conn = http.client.HTTPConnection(ip, port, timeout=4)
            try:
                conn.request("POST", "/ipp/print", body=ipp_request,
                             headers={"Content-Type": "application/ipp", "Connection": "close"})
                resp = conn.getresponse()
                status, location = resp.status, resp.getheader("Location") or ""
                ipp_body = resp.read()
            finally:
                conn.close()

            if status == 426 or (300 <= status < 400 and location.lower().startswith(("https:", "ipps:"))):
                # CUPS does not follow this redirect, so a job on the plain queue could not print either.
                result["reason"] = "The printer accepts secure IPP only. Run: sudo printbar repair"
                return result
            if status != 200:
                result["reason"] = f"The printer refused the IPP status request (HTTP {status})."
                return result

            parsed = self._parse_ipp_response(ipp_body)
            result.update(parsed)
            result["success"] = not parsed.get("parse_error") and (parsed.get("printer_state") is not None)
        except Exception as exc:
            logger.debug("IPP query to %s:%d failed: %s", ip, port, exc)
            result["parse_error"] = True
        return result

    def _build_ipp_get_printer_attrs(self, ip: str, port: int) -> bytes:
        header = struct.pack(">HHI", 0x0101, 0x000B, 1)

        def tag_val(tag: int, name: bytes, value: bytes) -> bytes:
            return struct.pack(">BHH", tag, len(name), len(value)) + name + value

        attrs = b"\x01"
        attrs += tag_val(0x47, b"attributes-charset", b"utf-8")
        attrs += tag_val(0x48, b"attributes-natural-language", b"en")
        uri = f"ipp://{ip}:{port}/ipp/print".encode()
        attrs += tag_val(0x45, b"printer-uri", uri)

        for a in (
            b"printer-state",
            b"printer-state-reasons",
            b"printer-state-message",
            b"marker-levels",
            b"marker-names",
        ):
            attrs += tag_val(0x44, b"requested-attributes", a)

        attrs += b"\x03"
        return header + attrs

    def _parse_ipp_response(self, body: bytes) -> Dict[str, Any]:
        result: Dict[str, Any] = {
            "printer_state": None,
            "printer_state_reasons": "",
            "printer_state_message": "",
            "markers": {},
            "parse_error": False,
        }
        try:
            if len(body) < 8:
                result["parse_error"] = True
                return result

            # Status code validation (bytes 2-3: 0x0000 = successful-ok)
            status_code = struct.unpack(">H", body[2:4])[0]
            if status_code > 0x00FF:
                logger.debug("IPP response returned non-ok status: 0x%04x", status_code)
                result["parse_error"] = True

            pos = 8
            reasons = []
            while pos < len(body):
                tag = body[pos]
                pos += 1
                if tag <= 0x0F:
                    if tag == 0x03:
                        break
                    continue

                if pos + 2 > len(body):
                    result["parse_error"] = True
                    break
                name_len = struct.unpack(">H", body[pos : pos + 2])[0]
                pos += 2

                if pos + name_len > len(body):
                    result["parse_error"] = True
                    break
                name = body[pos : pos + name_len].decode("utf-8", errors="replace")
                pos += name_len

                if pos + 2 > len(body):
                    result["parse_error"] = True
                    break
                val_len = struct.unpack(">H", body[pos : pos + 2])[0]
                pos += 2

                if pos + val_len > len(body):
                    result["parse_error"] = True
                    break
                value = body[pos : pos + val_len]
                pos += val_len

                if name == "printer-state":
                    if len(value) == 4:
                        result["printer_state"] = struct.unpack(">I", value)[0]
                    elif len(value) == 2:
                        result["printer_state"] = struct.unpack(">H", value)[0]
                    elif len(value) == 1:
                        result["printer_state"] = value[0]
                elif name == "printer-state-reasons":
                    reasons.append(value.decode("utf-8", errors="replace"))
                elif name == "printer-state-message":
                    result["printer_state_message"] = value.decode("utf-8", errors="replace")

            result["printer_state_reasons"] = ", ".join(reasons)
        except Exception as exc:
            logger.debug("IPP parse error: %s", exc)
            result["parse_error"] = True
        return result

    def _classify_ipp(self, ipp_info: Dict[str, Any]) -> str:
        state_code = ipp_info.get("printer_state")
        reasons = [
            r.strip().lower() for r in str(ipp_info.get("printer_state_reasons", "")).split(",") if r.strip()
        ]
        reasons = [r for r in reasons if r != "none" and not r.endswith("-report")]
        # An empty multipurpose tray is not "out of paper" while a normal tray has some. A stopped
        # printer is really waiting for paper, and without tray data the printer's word is taken.
        # Paper in the multipurpose tray does not count: jobs are printed from the main tray.
        trays = [t for t in ipp_info.get("input_trays") or [] if not _SIDE_TRAY.search(t.get("name") or "")]
        if state_code != _IPP_STATE_STOPPED and any((t.get("sheets") or 0) > 0 or t.get("some_remaining") for t in trays):
            reasons = [r for r in reasons if not r.startswith("media-empty")]
        joined = ", ".join(reasons)

        for keyword, mapped_state in _REASON_PRIORITY:
            if keyword in joined:
                return mapped_state

        if state_code == _IPP_STATE_IDLE:
            return STATE_READY
        if state_code == _IPP_STATE_PROCESSING:
            return STATE_PRINTING
        if state_code == _IPP_STATE_STOPPED:
            return STATE_ERROR

        return STATE_UNKNOWN

    # ------------------------------------------------------------------
    # SNMP Monitoring (Read-only query on LAN where supported)
    # ------------------------------------------------------------------

    def _check_snmp(self, ip: str, community: str = "public") -> Dict[str, Any]:
        """
        Check printer via SNMP Printer-MIB (RFC 3805) if snmpget CLI is available.
        Never fabricates values if unavailable.
        """
        info: Dict[str, Any] = {"supported": False, "toner_pct": None}
        try:
            # Query standard Printer-MIB hrDeviceStatus (1.3.6.1.2.1.25.3.2.1.5.1)
            res = subprocess.run(
                ["snmpget", "-v2c", "-c", community, "-t", "2", "-r", "1", ip, "1.3.6.1.2.1.25.3.2.1.5.1"],
                capture_output=True,
                text=True,
                timeout=3,
            )
            if res.returncode == 0:
                info["supported"] = True
                # Query marker supply level (1.3.6.1.2.1.43.11.1.1.9.1.1) and max (1.3.6.1.2.1.43.11.1.1.8.1.1)
                res_lvl = subprocess.run(
                    ["snmpget", "-v2c", "-c", community, "-t", "2", ip, "1.3.6.1.2.1.43.11.1.1.9.1.1", "1.3.6.1.2.1.43.11.1.1.8.1.1"],
                    capture_output=True,
                    text=True,
                    timeout=3,
                )
                if res_lvl.returncode == 0:
                    nums = [int(s) for s in re.findall(r"INTEGER:\s*(-?\d+)", res_lvl.stdout)]
                    if len(nums) >= 2 and nums[1] > 0 and nums[0] >= 0:
                        info["toner_pct"] = max(0, min(100, round((nums[0] / nums[1]) * 100)))
        except (FileNotFoundError, subprocess.TimeoutExpired, Exception):
            pass
        return info

    def is_printer_ready(self, printer_id: str) -> Tuple[bool, str]:
        """
        Returns (ready: bool, reason: str). Printable ONLY IF the printer's own status was
        read (READY, PRINTING or LOW_PAPER) AND the CUPS queue is enabled and accepting.
        'online' (reachable but status unreadable) is NOT ready.
        """
        ip = self.kyocera_ip if printer_id == "kyocera" else self.canon_ip
        queue = self.kyocera_queue if printer_id == "kyocera" else self.canon_queue
        status = self.get_unified_status(printer_id, ip, queue)
        state = status.get("state", STATE_UNKNOWN)
        ready = state in PRINTABLE_STATES and status.get("cups_state") in ("idle", "processing")
        return ready, status.get("reason") or state
