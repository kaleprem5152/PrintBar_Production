"""
PrintBar Raspberry Pi Hardware Agent — Production Configuration.
All settings are driven by environment variables. No hardcoded secrets or IPs.

Validation never terminates the process. A missing/invalid configuration puts
the agent into a DEGRADED state (it stays up, reports status, claims no jobs).
This prevents systemd crash-loops on a fresh or half-configured kiosk.
"""

import os
import logging
from pathlib import Path
from typing import List, Optional

from dotenv import load_dotenv

# Explicit path: a bare load_dotenv() walks up from the caller's working directory and raises
# "Starting path not found" when that directory is not readable by the service user.
load_dotenv(Path(__file__).resolve().with_name(".env"))

logger = logging.getLogger("printbar.config")

# ---------------------------------------------------------------------------
# Cloud Backend
# ---------------------------------------------------------------------------
CLOUD_API_URL = os.getenv("CLOUD_API_URL", "").rstrip("/")

# ---------------------------------------------------------------------------
# Device Identity & Authentication
# (auth.py imports DEVICE_ID and DEVICE_AUTH_SECRET from here — keep the names.)
# ---------------------------------------------------------------------------
DEVICE_ID = os.getenv("DEVICE_ID", "PB-K01")
DEVICE_AUTH_SECRET = (
    os.getenv("DEVICE_AUTH_SECRET")
    or os.getenv("PRINTBAR_DEVICE_SECRET")
    or os.getenv("KIOSK_AGENT_SECRET")
    or ""
)

# ---------------------------------------------------------------------------
# CUPS queue names. Canonical names are PRINTBAR_KYOCERA / PRINTBAR_CANON.
# Legacy lowercase names (printbar-kyocera, printbar_canon, ...) are aliases.
# ---------------------------------------------------------------------------
CANONICAL_KYOCERA_QUEUE = "PRINTBAR_KYOCERA"
CANONICAL_CANON_QUEUE = "PRINTBAR_CANON"

_ALIASES = {
    "kyocera": CANONICAL_KYOCERA_QUEUE,
    "canon": CANONICAL_CANON_QUEUE,
}


def printer_role_of_queue(name: Optional[str]) -> Optional[str]:
    """Return 'kyocera' / 'canon' for any canonical or legacy alias, else None."""
    val = (name or "").strip().lower().replace("-", "_")
    if val in ("printbar_kyocera", "kyocera"):
        return "kyocera"
    if val in ("printbar_canon", "canon"):
        return "canon"
    return None


def canonical_queue_name(name: Optional[str]) -> str:
    """Map a legacy alias to the canonical queue name; leave unrelated names untouched."""
    role = printer_role_of_queue(name)
    if role:
        return _ALIASES[role]
    return (name or "").strip()


def queue_aliases(canonical: str) -> List[str]:
    """All names under which an installed queue could exist (canonical first)."""
    role = printer_role_of_queue(canonical)
    if not role:
        return [canonical]
    return [_ALIASES[role], f"printbar-{role}", f"printbar_{role}", role.upper(), f"PRINTBAR-{role.upper()}"]


# ---------------------------------------------------------------------------
# Printer Network Configuration
# ---------------------------------------------------------------------------
KYOCERA_IP    = os.getenv("KYOCERA_IP", "")
CANON_IP      = os.getenv("CANON_IP", "")
KYOCERA_PORT  = int(os.getenv("KYOCERA_PORT", "9100"))
CANON_PORT    = int(os.getenv("CANON_PORT", "9100"))

KYOCERA_QUEUE = canonical_queue_name(os.getenv("KYOCERA_QUEUE") or CANONICAL_KYOCERA_QUEUE)
CANON_QUEUE   = canonical_queue_name(os.getenv("CANON_QUEUE") or CANONICAL_CANON_QUEUE)

# ---------------------------------------------------------------------------
# Polling & Timing
# ---------------------------------------------------------------------------
POLL_INTERVAL_SECONDS      = int(os.getenv("POLL_INTERVAL_SECONDS", "3"))
HEARTBEAT_INTERVAL_SECONDS = int(os.getenv("HEARTBEAT_INTERVAL_SECONDS", "30"))
COMMAND_POLL_INTERVAL      = int(os.getenv("COMMAND_POLL_INTERVAL", "10"))
# How long the cloud may hold the "any job for me?" request open (it answers at once when a PIN is accepted).
JOB_WAIT_SECONDS           = max(1, min(25, int(os.getenv("JOB_WAIT_SECONDS", "20"))))

# Outbox events answered with 400/404/409/422 this many times are PARKED
# (kept in SQLite, excluded from retries, alerted) instead of retried forever.
OUTBOX_PARK_AFTER          = int(os.getenv("OUTBOX_PARK_AFTER", "5"))
# Local history retention (days). Unsynced/parked outbox rows are never pruned.
HISTORY_RETENTION_DAYS     = int(os.getenv("HISTORY_RETENTION_DAYS", "30"))
# Graceful-stop budget for an active print job on SIGTERM (seconds).
SHUTDOWN_JOB_WAIT_SECONDS  = int(os.getenv("SHUTDOWN_JOB_WAIT_SECONDS", "600"))

# Print completion monitoring (incident PB-2026-00045).
# After the in-line monitor window ends without a terminal CUPS state, the attempt is
# handed to the background reconciler instead of being reported as failed. The
# reconciler keeps checking CUPS until this deadline (measured from submission) and
# only then flags the order for manual review.
DEFERRED_MONITOR_DEADLINE_SECONDS = int(os.getenv("DEFERRED_MONITOR_DEADLINE_SECONDS", "1800"))
RECONCILE_INTERVAL_SECONDS        = int(os.getenv("RECONCILE_INTERVAL_SECONDS", "15"))
# Manual-review attempts flagged only because completion could not be confirmed are
# re-checked against CUPS job history for this long, then left for staff.
MANUAL_REVIEW_RECHECK_INTERVAL_SECONDS = int(os.getenv("MANUAL_REVIEW_RECHECK_INTERVAL_SECONDS", "300"))
MANUAL_REVIEW_RECHECK_WINDOW_HOURS     = int(os.getenv("MANUAL_REVIEW_RECHECK_WINDOW_HOURS", "72"))

# ---------------------------------------------------------------------------
# Storage
# ---------------------------------------------------------------------------
BASE_DIR              = Path(__file__).resolve().parent
DOCUMENT_STORAGE_DIR  = Path(os.getenv("DOCUMENT_STORAGE_DIR", str(BASE_DIR / "data" / "jobs")))
LOCAL_DATA_DIR        = Path(os.getenv("LOCAL_DATA_DIR", str(BASE_DIR / "data")))
SQLITE_DB_PATH        = LOCAL_DATA_DIR / "agent.db"
JOB_DOWNLOAD_DIR      = DOCUMENT_STORAGE_DIR   # alias for compatibility
AGENT_STATE_FILE      = LOCAL_DATA_DIR / "agent.state.json"   # read by `printbar status` / update.sh
BOARD_REQUEST_FILE    = LOCAL_DATA_DIR / "board.request"      # printbar test-print / board cycle: open the flap
PRINTER_IDENTITY_FILE = LOCAL_DATA_DIR / "printer_identity.json"   # who the printers are: printer_finder.py
DRAIN_FLAG_FILE       = LOCAL_DATA_DIR / "drain"              # created by update.sh: stop claiming jobs

# Create directories on import (idempotent). Never fatal: CLI tools run as other users.
for _d in (LOCAL_DATA_DIR, DOCUMENT_STORAGE_DIR):
    try:
        _d.mkdir(parents=True, exist_ok=True)
    except OSError as _exc:  # pragma: no cover - permission problems are reported by doctor
        logger.warning("Cannot create %s: %s", _d, _exc)

# ---------------------------------------------------------------------------
# Kiosk Display
# ---------------------------------------------------------------------------
KIOSK_URL = os.getenv("KIOSK_URL", "")

# ---------------------------------------------------------------------------
# Operation Mode
# ---------------------------------------------------------------------------
PRODUCTION_MODE = os.getenv("PRODUCTION_MODE", "false").lower() in ("true", "1", "yes")
LOG_LEVEL       = os.getenv("LOG_LEVEL", "INFO").upper()

_WEAK_SECRETS = {
    "", "change-this-in-production", "demo", "secret", "changeme",
    "your-secret-here", "placeholder", "test", "development",
}


class ConfigReport:
    """Result of validate_config(). `errors` => the agent must not talk to the cloud/claim jobs."""

    def __init__(self) -> None:
        self.errors: List[str] = []
        self.warnings: List[str] = []

    @property
    def degraded(self) -> bool:
        return bool(self.errors)

    def __bool__(self) -> bool:  # truthy == healthy
        return not self.errors


def validate_config() -> ConfigReport:
    """
    Validate configuration. NEVER exits or raises.

    errors   : cloud URL / device secret problems. The agent stays up in a degraded
               state (no job polling) so systemd does not crash-loop and the problem
               is visible in `printbar status`.
    warnings : missing printer IPs etc. Printers are discovered via CUPS device URIs;
               a missing printer only affects routing and is reported in heartbeats.
    """
    report = ConfigReport()

    if not CLOUD_API_URL:
        report.errors.append("CLOUD_API_URL is not set.")
    elif PRODUCTION_MODE and ("localhost" in CLOUD_API_URL or "127.0.0.1" in CLOUD_API_URL):
        report.errors.append(f"CLOUD_API_URL points to localhost in production mode: {CLOUD_API_URL}")

    if not DEVICE_AUTH_SECRET:
        report.errors.append("DEVICE_AUTH_SECRET is not set: this kiosk is not paired. Run: sudo printbar pair")
    elif DEVICE_AUTH_SECRET.lower() in _WEAK_SECRETS:
        report.errors.append("DEVICE_AUTH_SECRET is a known weak/placeholder value. Re-pair this kiosk.")

    if not KYOCERA_IP:
        report.warnings.append("KYOCERA_IP not set - Kyocera status will use the CUPS device-uri host.")
    if not CANON_IP:
        report.warnings.append("CANON_IP not set - Canon status will use the CUPS device-uri host.")
    if PRODUCTION_MODE and not KIOSK_URL:
        report.warnings.append("KIOSK_URL is not set - kiosk display service will not launch the browser.")

    for w in report.warnings:
        logger.warning("[CONFIG WARNING] %s", w)
    for e in report.errors:
        logger.critical("[CONFIG ERROR] %s", e)
    if report.errors:
        logger.critical("Configuration invalid: agent will run DEGRADED (no cloud calls, no job claims).")
    return report
