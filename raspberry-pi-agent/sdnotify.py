"""
Minimal systemd sd_notify implementation (no third-party dependency).

Works with filesystem sockets and Linux abstract sockets (NOTIFY_SOCKET starting
with "@"). Every function is a safe no-op when not running under systemd
(NOTIFY_SOCKET unset), so the agent runs identically in development and tests.
"""
import os
import socket
import logging

logger = logging.getLogger("printbar.sdnotify")


def notify(message: str) -> bool:
    """Send one datagram to systemd. Returns True if it was sent."""
    addr = os.environ.get("NOTIFY_SOCKET")
    if not addr:
        return False
    if addr.startswith("@"):
        addr = "\0" + addr[1:]
    sock = None
    try:
        sock = socket.socket(socket.AF_UNIX, socket.SOCK_DGRAM | getattr(socket, "SOCK_CLOEXEC", 0))
        sock.settimeout(1.0)
        sock.connect(addr)
        sock.sendall(message.encode("utf-8"))
        return True
    except OSError as exc:
        logger.debug("sd_notify failed: %s", exc)
        return False
    finally:
        if sock is not None:
            try:
                sock.close()
            except OSError:
                pass


def ready(status: str = "") -> bool:
    return notify("READY=1" + (f"\nSTATUS={status}" if status else ""))


def watchdog() -> bool:
    return notify("WATCHDOG=1")


def stopping(status: str = "") -> bool:
    return notify("STOPPING=1" + (f"\nSTATUS={status}" if status else ""))


def status(text: str) -> bool:
    return notify(f"STATUS={text}")


def watchdog_interval_seconds() -> float:
    """Half of WATCHDOG_USEC (the systemd-recommended ping period), or 0 if disabled."""
    try:
        usec = int(os.environ.get("WATCHDOG_USEC", "0"))
    except ValueError:
        return 0.0
    return (usec / 1_000_000.0) / 2.0 if usec > 0 else 0.0
