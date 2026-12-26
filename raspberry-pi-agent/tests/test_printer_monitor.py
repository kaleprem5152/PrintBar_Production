"""
Tests for printer_monitor.py — state classification, IPP parsing, reachability.
"""
import sys
import os
from unittest.mock import MagicMock, patch
import pytest

AGENT_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
if AGENT_DIR not in sys.path:
    sys.path.insert(0, AGENT_DIR)

from printer_monitor import (
    PrinterMonitor,
    STATE_READY,
    STATE_PRINTING,
    STATE_PAPER_OUT,
    STATE_PAPER_JAM,
    STATE_OFFLINE,
    STATE_DISABLED,
    STATE_ERROR,
    STATE_UNAVAILABLE,
    STATE_ONLINE,
)


@pytest.fixture
def monitor():
    return PrinterMonitor(
        kyocera_ip="192.168.1.101",
        canon_ip="192.168.1.102",
        kyocera_queue="PRINTBAR_KYOCERA",
        canon_queue="PRINTBAR_CANON",
    )


def test_classify_ipp_reasons(monitor):
    # Test paper out
    assert monitor._classify_ipp({"printer_state": 3, "printer_state_reasons": "media-empty"}) == STATE_PAPER_OUT
    # Test paper jam
    assert monitor._classify_ipp({"printer_state": 5, "printer_state_reasons": "media-jam"}) == STATE_PAPER_JAM
    # Test idle code
    assert monitor._classify_ipp({"printer_state": 3, "printer_state_reasons": "none"}) == STATE_READY
    # Test processing code
    assert monitor._classify_ipp({"printer_state": 4, "printer_state_reasons": "none"}) == STATE_PRINTING


def test_get_unified_status_offline(monitor):
    with patch.object(monitor, "_check_cups_queue", return_value={"state": "idle", "reason": ""}):
        with patch.object(monitor, "_check_tcp", return_value=False):
            st = monitor.get_unified_status("kyocera", "192.168.1.101", "PRINTBAR_KYOCERA")
            assert st["state"] == STATE_OFFLINE
            assert st["reachable"] is False


def test_get_unified_status_missing_queue_never_ready(monitor):
    # Even if IPP is reachable, missing queue must report error
    with patch.object(monitor, "_check_cups_queue", return_value={"state": "missing"}):
        with patch.object(monitor, "_check_tcp", return_value=True):
            with patch.object(monitor, "_check_ipp_status", return_value={"success": True, "printer_state": 3}):
                st = monitor.get_unified_status("kyocera", "192.168.1.101", "PRINTBAR_KYOCERA")
                assert st["state"] == STATE_UNAVAILABLE
                assert "does not exist" in st["reason"]


def test_queue_exists_but_printer_status_unreadable_is_online_not_ready(monitor):
    with patch.object(monitor, "_check_cups_queue", return_value={"state": "idle", "reason": ""}):
        with patch.object(monitor, "_check_tcp", return_value=True):
            with patch.object(monitor, "_check_ipp_status", return_value={"success": False}):
                st = monitor.get_unified_status("kyocera", "192.168.1.101", "PRINTBAR_KYOCERA")
                assert st["state"] == STATE_ONLINE          # reachable, but NOT verified ready
                assert st["state"] != STATE_READY
                assert st["reachable"] is True
                assert st["methods"]["ipp"] == "failed"
        with patch.object(monitor, "get_unified_status", return_value=st):
            ready, _ = monitor.is_printer_ready("kyocera")
            assert ready is False


def test_is_printer_ready_helper(monitor):
    with patch.object(monitor, "get_unified_status", return_value={"state": STATE_READY, "cups_state": "idle", "reason": ""}):
        ready, reason = monitor.is_printer_ready("kyocera")
        assert ready is True

    with patch.object(monitor, "get_unified_status", return_value={"state": STATE_PAPER_OUT, "cups_state": "idle", "reason": "media-empty"}):
        ready, reason = monitor.is_printer_ready("kyocera")
        assert ready is False
        assert "media-empty" in reason


def test_parse_ipp_response_valid(monitor):
    import struct
    # Version 2.0 (0x0200), Status 0 (successful-ok), Request ID 1
    header = struct.pack(">HHI", 0x0200, 0x0000, 1)
    # Delimiter: operation-attributes (0x01)
    delim = b"\x01"
    # Tag 0x23 (enum), name: 'printer-state' (len 13), val_len: 4, val: 3 (idle)
    attr1 = b"\x23" + struct.pack(">H", 13) + b"printer-state" + struct.pack(">H", 4) + struct.pack(">I", 3)
    # Tag 0x44 (keyword), name: 'printer-state-reasons' (len 21), val_len: 4, val: 'none'
    attr2 = b"\x44" + struct.pack(">H", 21) + b"printer-state-reasons" + struct.pack(">H", 4) + b"none"
    # End tag 0x03
    end = b"\x03"
    body = header + delim + attr1 + attr2 + end

    parsed = monitor._parse_ipp_response(body)
    assert parsed.get("parse_error") is False
    assert parsed.get("printer_state") == 3
    assert parsed.get("printer_state_reasons") == "none"


def test_parse_ipp_response_truncated_header(monitor):
    body = b"\x02\x00\x00"  # Less than 8 bytes
    parsed = monitor._parse_ipp_response(body)
    assert parsed.get("parse_error") is True


def test_parse_ipp_response_truncated_attribute(monitor):
    import struct
    header = struct.pack(">HHI", 0x0200, 0x0000, 1)
    # Attribute says name is 50 bytes, but body ends immediately
    malformed = header + b"\x23" + struct.pack(">H", 50) + b"short"
    parsed = monitor._parse_ipp_response(malformed)
    assert parsed.get("parse_error") is True



def test_get_unified_status_on_ipp_parse_error(monitor):
    from printer_monitor import STATE_UNKNOWN
    with patch.object(monitor, "_check_cups_queue", return_value={"state": "idle", "reason": ""}):
        with patch.object(monitor, "_check_tcp", return_value=True):
            with patch.object(monitor, "_check_ipp_status", return_value={"success": False, "parse_error": True}):
                st = monitor.get_unified_status("kyocera", "192.168.1.101", "PRINTBAR_KYOCERA")
                assert st["state"] == STATE_UNKNOWN
                assert st["source"] == "ipp_parse_error"
                assert "Malformed or truncated IPP response" in st["reason"]



# --- printers that accept secure IPP only (Kyocera PA3500x) ----------------------------------------

def _http_printer(status, headers=(), body=b""):
    """A one-thread HTTP server standing in for the printer's port 631. Returns (server, port)."""
    import threading
    from http.server import BaseHTTPRequestHandler, HTTPServer

    class Handler(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def do_POST(self):
            self.rfile.read(int(self.headers.get("Content-Length", 0)))
            self.send_response(status)
            for k, v in headers:
                self.send_header(k, v)
            self.end_headers()
            self.wfile.write(body)
            self.close_connection = True

        def log_message(self, *args):
            pass

    srv = HTTPServer(("127.0.0.1", 0), Handler)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    return srv, srv.server_address[1]


def _idle_body():
    import struct
    return (struct.pack(">HHI", 0x0101, 0, 1) + b"\x04"
            + b"\x23" + struct.pack(">H", 13) + b"printer-state" + struct.pack(">HI", 4, 3) + b"\x03")


def test_redirect_to_https_is_named_and_never_ready(monitor):
    srv, port = _http_printer(307, [("Location", "https://192.168.1.101:443/ipp/print"), ("Content-Length", "0")])
    try:
        info = monitor._check_ipp_raw("127.0.0.1", port)
    finally:
        srv.shutdown()
        srv.server_close()
    assert info["success"] is False and not info.get("parse_error")
    assert "secure IPP only" in info["reason"]
    with patch.object(monitor, "_check_cups_queue", return_value={"state": "idle", "reason": ""}), \
         patch.object(monitor, "_check_tcp", return_value=True), \
         patch.object(monitor, "_check_ipp_status", return_value=info):
        st = monitor.get_unified_status("kyocera", "192.168.1.101", "PRINTBAR_KYOCERA")
    assert st["state"] == STATE_ONLINE
    assert "secure IPP only" in st["reason"]


def test_raw_ipp_reads_chunked_replies(monitor):
    body = _idle_body()
    chunked = b"%x\r\n%s\r\n0\r\n\r\n" % (len(body), body)
    srv, port = _http_printer(200, [("Content-Type", "application/ipp"), ("Transfer-Encoding", "chunked")], chunked)
    try:
        info = monitor._check_ipp_raw("127.0.0.1", port)
    finally:
        srv.shutdown()
        srv.server_close()
    assert info["success"] is True and info["printer_state"] == 3


def test_secure_queue_without_ipptool_answer_has_no_second_method(monitor):
    # CUPS would hang the same way, so nothing else may report this printer as ready.
    with patch("printer_monitor.ipp_query.printer_attributes_ipptool", return_value=None) as tool, \
         patch.object(monitor, "_check_ipp_raw") as raw:
        info = monitor._check_ipp_status("192.168.1.101", device_uri="ipps://192.168.1.101:443/ipp/print")
    assert tool.call_args[0][0] == "ipps://192.168.1.101:443/ipp/print"
    raw.assert_not_called()
    assert info["success"] is False and "secure IPP" in info["reason"]


def test_secure_only_printer_is_reachable_on_443(monitor):
    queue = {"state": "idle", "reason": "", "device_uri": "ipps://192.168.1.101:443/ipp/print"}
    with patch.object(monitor, "_check_cups_queue", return_value=queue), \
         patch.object(monitor, "_check_tcp", side_effect=lambda ip, port, timeout=3.0: port == 443), \
         patch.object(monitor, "_check_ipp_status", return_value={"success": True, "printer_state": 3}):
        assert monitor.get_unified_status("kyocera", "192.168.1.101", "PRINTBAR_KYOCERA")["state"] == STATE_READY


@pytest.mark.parametrize("state,main_sheets,expected", [
    (3, 120, STATE_READY),       # only the multipurpose tray is empty
    (4, 120, STATE_PRINTING),
    (3, 0, STATE_PAPER_OUT),     # the main tray is empty: sheets in the multipurpose tray do not help
    (3, None, STATE_PAPER_OUT),  # level not reported: take the printer's word
    (5, 120, STATE_PAPER_OUT),   # stopped: the printer is waiting for paper
])
def test_empty_multipurpose_tray_is_not_paper_out(monitor, state, main_sheets, expected):
    info = {"printer_state": state, "printer_state_reasons": "media-empty-warning",
            "input_trays": [{"name": "Tray 1", "sheets": main_sheets},
                            {"name": "Multi Purpose Tray", "sheets": 50 if main_sheets == 0 else 0}]}
    assert monitor._classify_ipp(info) == expected


@pytest.mark.parametrize("printer,model,state", [
    ("kyocera", "Canon GX6100 series", STATE_OFFLINE),
    ("canon", "Kyocera ECOSYS PA3500x", STATE_OFFLINE),
    ("kyocera", "Kyocera ECOSYS PA3500x", STATE_READY),
    ("canon", "Canon GX6100 series", STATE_READY),
    ("kyocera", None, STATE_READY),
])
def test_the_other_printer_at_the_address_is_never_ready(monitor, printer, model, state):
    uri = "ipp://192.168.1.101:631/ipp/print"
    ipp = {"success": True, "printer_state": 3, "printer_state_reasons": "none", "model": model}
    with patch.object(monitor, "_check_cups_queue", return_value={"state": "idle", "device_uri": uri}), \
         patch.object(monitor, "_check_tcp", return_value=True), \
         patch.object(monitor, "_check_ipp_status", return_value=ipp):
        assert monitor.is_printer_ready(printer)[0] == (state == STATE_READY)
        assert monitor.get_unified_status(printer, "", "Q")["state"] == state
