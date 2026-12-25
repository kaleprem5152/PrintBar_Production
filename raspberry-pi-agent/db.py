"""
Local SQLite database for the PrintBar Raspberry Pi Agent (PB-K01).

Production-grade features (V4 Spec):
- WAL journal mode for concurrent reads & durable crash recovery
- Foreign key constraints enabled
- 5000ms busy timeout
- Schema versioning with safe migrations
- Durable Outbox pattern with unique UUID event IDs, jittered exponential backoff,
  error categorization, and telemetry backlog visibility (never silently lost)
- Print attempt history & physical output auditing
- Idempotent job claim protection (never overwrites in-flight progress or attempt history)
- Durable nonce storage for local replay prevention
- Printer state history
- Remote command history with leases and execution confirmation
"""
import sqlite3
import json
import logging
import random
import uuid
from datetime import datetime
from typing import Optional, Dict, Any, List
from config import SQLITE_DB_PATH, DEVICE_ID

logger = logging.getLogger("printbar.db")

SCHEMA_VERSION = 8

# Outbox status that is never retried automatically and never pruned.
PARKED = "parked"
# HTTP statuses that mean "the backend will keep rejecting this event" (see schedule_outbox_retry).
PARKABLE_STATUS_CODES = (400, 404, 409, 410, 422)
# Of those, the ones parked on the first rejection (the request itself is refused; retrying cannot help).
# 422 is deliberately NOT here: a completion/progress event can reach the cloud before its bind.
IMMEDIATE_PARK_CODES = (400, 409)


class _ClosingConnection(sqlite3.Connection):
    """`with get_connection() as conn:` commits/rolls back AND closes (plain sqlite3 only commits,
    which leaks one file handle per call in a long-running daemon)."""

    def __exit__(self, exc_type, exc, tb):
        try:
            return super().__exit__(exc_type, exc, tb)
        finally:
            self.close()


def get_connection() -> sqlite3.Connection:
    conn = sqlite3.connect(str(SQLITE_DB_PATH), timeout=10, factory=_ClosingConnection)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA journal_mode=WAL")
    conn.execute("PRAGMA foreign_keys=ON")
    conn.execute("PRAGMA busy_timeout=5000")
    conn.execute("PRAGMA synchronous=NORMAL")
    return conn


def _get_schema_version(conn: sqlite3.Connection) -> int:
    try:
        row = conn.execute("SELECT version FROM schema_version ORDER BY version DESC LIMIT 1").fetchone()
        return row["version"] if row else 0
    except Exception:
        return 0


def _set_schema_version(conn: sqlite3.Connection, version: int) -> None:
    conn.execute("INSERT INTO schema_version (version, applied_at) VALUES (?, CURRENT_TIMESTAMP)", (version,))


def init_db() -> None:
    """Initialize all tables with schema versioning and safe migrations."""
    with get_connection() as conn:
        conn.execute("""
            CREATE TABLE IF NOT EXISTS schema_version (
                version    INTEGER PRIMARY KEY,
                applied_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            )
        """)

        current = _get_schema_version(conn)

        if current < 1:
            logger.info("Applying schema migration v1: core tables")
            conn.execute("""
                CREATE TABLE IF NOT EXISTS local_jobs (
                    order_id          TEXT PRIMARY KEY,
                    job_ref           TEXT,
                    idempotency_key   TEXT UNIQUE,
                    printer_name      TEXT,
                    fallback_printer  TEXT,
                    cups_job_id       TEXT,
                    status            TEXT NOT NULL DEFAULT 'claimed',
                    recovery_state    TEXT,
                    pages_to_print    INTEGER,
                    pages_printed     INTEGER DEFAULT 0,
                    physical_sheets   INTEGER DEFAULT 0,
                    color_mode        TEXT,
                    copies            INTEGER DEFAULT 1,
                    pages_per_sheet   INTEGER DEFAULT 1,
                    sided             TEXT DEFAULT 'single',
                    page_range        TEXT,
                    settings_json     TEXT,
                    created_at        TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
                    updated_at        TIMESTAMP DEFAULT CURRENT_TIMESTAMP
                )
            """)
            conn.execute("""
                CREATE TABLE IF NOT EXISTS print_attempts (
                    id              INTEGER PRIMARY KEY AUTOINCREMENT,
                    order_id        TEXT NOT NULL,
                    attempt_no      INTEGER NOT NULL DEFAULT 1,
                    printer_queue   TEXT,
                    cups_job_id     TEXT,
                    cups_state      TEXT,
                    pages_printed   INTEGER DEFAULT 0,
                    sheets_printed  INTEGER DEFAULT 0,
                    started_at      TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
                    ended_at        TIMESTAMP,
                    result          TEXT,
                    error_msg       TEXT,
                    FOREIGN KEY (order_id) REFERENCES local_jobs(order_id)
                )
            """)
            _set_schema_version(conn, 1)

        if current < 2:
            logger.info("Applying schema migration v2: outbox, nonces, command history")
            conn.execute("""
                CREATE TABLE IF NOT EXISTS outbox_events (
                    id           INTEGER PRIMARY KEY AUTOINCREMENT,
                    event_id     TEXT UNIQUE,
                    kiosk_id     TEXT,
                    event_type   TEXT NOT NULL,
                    job_id       TEXT,
                    payload_json TEXT NOT NULL,
                    synced       INTEGER NOT NULL DEFAULT 0,
                    retry_count  INTEGER NOT NULL DEFAULT 0,
                    last_error   TEXT,
                    created_at   TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
                    synced_at    TIMESTAMP
                )
            """)
            conn.execute("""
                CREATE TABLE IF NOT EXISTS nonces (
                    nonce      TEXT PRIMARY KEY,
                    device_id  TEXT NOT NULL,
                    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
                )
            """)
            conn.execute("""
                CREATE TABLE IF NOT EXISTS command_history (
                    id           INTEGER PRIMARY KEY AUTOINCREMENT,
                    command_id   TEXT UNIQUE,
                    command      TEXT NOT NULL,
                    received_at  TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
                    executed_at  TIMESTAMP,
                    status       TEXT DEFAULT 'pending',
                    result_json  TEXT
                )
            """)
            _set_schema_version(conn, 2)

        if current < 3:
            logger.info("Applying schema migration v3: printer state history")
            conn.execute("""
                CREATE TABLE IF NOT EXISTS printer_state_history (
                    id          INTEGER PRIMARY KEY AUTOINCREMENT,
                    printer_id  TEXT NOT NULL,
                    state       TEXT NOT NULL,
                    source      TEXT,
                    raw_data    TEXT,
                    recorded_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
                )
            """)
            _set_schema_version(conn, 3)

        if current < 4:
            logger.info("Applying schema migration v4: outbox backoff schedule & backlogs")
            try:
                conn.execute("ALTER TABLE outbox_events ADD COLUMN next_retry_at TIMESTAMP")
            except Exception:
                pass
            try:
                conn.execute("ALTER TABLE outbox_events ADD COLUMN backlog_status TEXT DEFAULT 'pending'")
            except Exception:
                pass
            _set_schema_version(conn, 4)

        if current < 5:
            logger.info("Applying schema migration v5: full event_id, error_category and kiosk_id columns")
            try:
                conn.execute("ALTER TABLE outbox_events ADD COLUMN error_category TEXT DEFAULT 'none'")
            except Exception:
                pass
            try:
                conn.execute("ALTER TABLE outbox_events ADD COLUMN event_id TEXT")
            except Exception:
                pass
            try:
                conn.execute("ALTER TABLE outbox_events ADD COLUMN kiosk_id TEXT")
            except Exception:
                pass
            _set_schema_version(conn, 5)

        if current < 6:
            logger.info("Applying schema migration v6: attempt_id, doc_id, and unique CUPS job ownership")
            for stmt in (
                "ALTER TABLE print_attempts ADD COLUMN attempt_id TEXT",
                "ALTER TABLE print_attempts ADD COLUMN doc_id TEXT",
                "CREATE UNIQUE INDEX IF NOT EXISTS idx_pa_attempt_id ON print_attempts(attempt_id) WHERE attempt_id IS NOT NULL",
                "CREATE UNIQUE INDEX IF NOT EXISTS idx_pa_cups_job_id ON print_attempts(cups_job_id) WHERE cups_job_id IS NOT NULL",
            ):
                try:
                    conn.execute(stmt)
                except Exception:
                    pass
            _set_schema_version(conn, 6)

        if current < 7:
            logger.info("Applying schema migration v7: parked outbox events, retention indexes")
            for stmt in (
                "ALTER TABLE outbox_events ADD COLUMN parked_at TIMESTAMP",
                "CREATE INDEX IF NOT EXISTS idx_outbox_synced ON outbox_events(synced, synced_at)",
                "CREATE INDEX IF NOT EXISTS idx_outbox_job ON outbox_events(job_id)",
                "CREATE INDEX IF NOT EXISTS idx_psh_recorded ON printer_state_history(recorded_at)",
            ):
                try:
                    conn.execute(stmt)
                except Exception:
                    pass
            _set_schema_version(conn, 7)

        if current < 8:
            logger.info("Applying schema migration v8: deferred completion, reconcile state, outbox status code")
            # Idempotent and self-contained: each column is added only if missing, so a database that
            # went through any earlier v7 variant ends up with the same shape.
            for stmt in (
                "ALTER TABLE print_attempts ADD COLUMN pages_expected INTEGER",
                "ALTER TABLE print_attempts ADD COLUMN reconcile_state TEXT",
                "ALTER TABLE outbox_events ADD COLUMN last_status INTEGER",
                "ALTER TABLE outbox_events ADD COLUMN parked_at TIMESTAMP",
            ):
                try:
                    conn.execute(stmt)
                except Exception:
                    pass
            _set_schema_version(conn, 8)

        conn.commit()
    logger.info("Database initialized at schema version %d", SCHEMA_VERSION)


# ---------------------------------------------------------------------------
# Job operations (Idempotent — Never overwrites existing progress)
# ---------------------------------------------------------------------------

def record_job_claimed(
    order_id: str,
    job_ref: str,
    printer_name: str,
    pages_to_print: int,
    color_mode: str,
    copies: int,
    settings: Dict[str, Any],
    idempotency_key: Optional[str] = None,
    sided: str = "single",
    pages_per_sheet: int = 1,
) -> bool:
    """
    Record a cloud claim locally. Returns True when the order may be printed, or False
    when this kiosk already has local history for it beyond 'claimed' (it was printed,
    is being printed, is waiting on CUPS, or was flagged). A False return must never
    lead to another physical print.
    """
    key = idempotency_key or order_id
    with get_connection() as conn:
        existing = conn.execute(
            "SELECT order_id, status, pages_printed, recovery_state FROM local_jobs WHERE order_id = ?",
            (order_id,),
        ).fetchone()

        if existing:
            if existing["status"] == "failed" and str(existing["recovery_state"] or "").startswith("pre_print:"):
                submitted = conn.execute(
                    "SELECT 1 FROM print_attempts WHERE order_id = ? AND cups_job_id IS NOT NULL LIMIT 1",
                    (order_id,),
                ).fetchone()
                if not submitted:
                    # Failed before anything reached CUPS (refundable pre-print failure): nothing was
                    # printed, so a fresh claim of the same order may be attempted.
                    conn.execute(
                        "UPDATE local_jobs SET status='claimed', recovery_state=NULL, updated_at=CURRENT_TIMESTAMP WHERE order_id = ?",
                        (order_id,),
                    )
                    conn.commit()
                    return True
            if existing["status"] in ("processing", "printing", "awaiting_cups", "completed", "failed", "manual_review"):
                logger.info(
                    "Job %s already exists in state '%s' with %d pages — preserving progress.",
                    order_id,
                    existing["status"],
                    existing["pages_printed"],
                )
                conn.execute(
                    "UPDATE local_jobs SET updated_at = CURRENT_TIMESTAMP WHERE order_id = ?",
                    (order_id,),
                )
                conn.commit()
                return False

        conn.execute("""
            INSERT INTO local_jobs (
                order_id, job_ref, idempotency_key, printer_name, status,
                pages_to_print, pages_printed, color_mode, copies,
                pages_per_sheet, sided, settings_json, updated_at
            ) VALUES (?, ?, ?, ?, 'claimed', ?, 0, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP)
            ON CONFLICT(order_id) DO UPDATE SET
                updated_at = CURRENT_TIMESTAMP
                WHERE local_jobs.status NOT IN ('processing', 'printing', 'awaiting_cups', 'completed', 'manual_review')
        """, (
            order_id, job_ref, key, printer_name, pages_to_print,
            color_mode, copies, pages_per_sheet, sided, json.dumps(settings),
        ))
        conn.commit()
        return True


def update_job_progress(
    order_id: str,
    pages_printed: int,
    cups_job_id: Optional[str] = None,
    status: Optional[str] = None,
    physical_sheets: Optional[int] = None,
    page_range: Optional[str] = None,
) -> None:
    with get_connection() as conn:
        query = "UPDATE local_jobs SET pages_printed = max(pages_printed, ?), updated_at = CURRENT_TIMESTAMP"
        params: list = [pages_printed]
        if cups_job_id is not None:
            query += ", cups_job_id = ?"
            params.append(cups_job_id)
        if status is not None:
            query += ", status = ?"
            params.append(status)
        if physical_sheets is not None:
            query += ", physical_sheets = max(physical_sheets, ?)"
            params.append(physical_sheets)
        if page_range is not None:
            query += ", page_range = ?"
            params.append(page_range)
        query += " WHERE order_id = ?"
        params.append(order_id)
        conn.execute(query, params)
        conn.commit()


def mark_job_completed(order_id: str) -> None:
    with get_connection() as conn:
        conn.execute(
            "UPDATE local_jobs SET status='completed', updated_at=CURRENT_TIMESTAMP WHERE order_id=?",
            (order_id,),
        )
        conn.commit()


def mark_job_failed(order_id: str, error: Optional[str] = None) -> None:
    with get_connection() as conn:
        conn.execute(
            "UPDATE local_jobs SET status='failed', recovery_state=?, updated_at=CURRENT_TIMESTAMP WHERE order_id=?",
            (error, order_id),
        )
        conn.commit()


def mark_job_manual_review(order_id: str, reason: str) -> None:
    with get_connection() as conn:
        conn.execute(
            "UPDATE local_jobs SET status='manual_review', recovery_state=?, updated_at=CURRENT_TIMESTAMP WHERE order_id=?",
            (reason, order_id),
        )
        conn.commit()


def get_active_job() -> Optional[Dict[str, Any]]:
    with get_connection() as conn:
        row = conn.execute(
            """SELECT * FROM local_jobs
               WHERE status IN ('claimed','processing','printing','fallback_pending')
               ORDER BY updated_at DESC LIMIT 1"""
        ).fetchone()
        return dict(row) if row else None


def get_incomplete_jobs() -> List[Dict[str, Any]]:
    """Return all jobs that were not completed or manually reviewed — used for startup recovery."""
    with get_connection() as conn:
        rows = conn.execute(
            """SELECT * FROM local_jobs
               WHERE status NOT IN ('completed','failed','canceled','manual_review')
               ORDER BY created_at ASC"""
        ).fetchall()
        return [dict(r) for r in rows]


# ---------------------------------------------------------------------------
# Print attempt tracking
# ---------------------------------------------------------------------------

def record_print_attempt(
    order_id: str,
    attempt_no: int,
    printer_queue: str,
    cups_job_id: Optional[str] = None,
    attempt_id: Optional[str] = None,
    doc_id: Optional[str] = None,
    pages_expected: Optional[int] = None,
) -> int:
    att_uid = attempt_id or f"ATT-LOC-{uuid.uuid4().hex[:12].upper()}"
    with get_connection() as conn:
        existing = conn.execute(
            "SELECT id FROM print_attempts WHERE attempt_id = ?",
            (att_uid,),
        ).fetchone()
        if existing:
            return int(existing["id"])
        cur = conn.execute("""
            INSERT INTO print_attempts (attempt_id, order_id, attempt_no, doc_id, printer_queue, cups_job_id, cups_state, pages_expected)
            VALUES (?, ?, ?, ?, ?, ?, 'pending', ?)
        """, (att_uid, order_id, attempt_no, doc_id, printer_queue, cups_job_id, pages_expected))
        conn.commit()
        return cur.lastrowid or 0


def get_attempts_for_order(order_id: str) -> List[Dict[str, Any]]:
    with get_connection() as conn:
        rows = conn.execute(
            "SELECT * FROM print_attempts WHERE order_id = ? ORDER BY attempt_no ASC, id ASC",
            (order_id,),
        ).fetchall()
        return [dict(r) for r in rows]


def set_job_status(order_id: str, status: str, reason: Optional[str] = None) -> None:
    with get_connection() as conn:
        if reason is None:
            conn.execute(
                "UPDATE local_jobs SET status=?, updated_at=CURRENT_TIMESTAMP WHERE order_id=?",
                (status, order_id),
            )
        else:
            conn.execute(
                "UPDATE local_jobs SET status=?, recovery_state=?, updated_at=CURRENT_TIMESTAMP WHERE order_id=?",
                (status, reason, order_id),
            )
        conn.commit()


def get_job(order_id: str) -> Optional[Dict[str, Any]]:
    with get_connection() as conn:
        row = conn.execute("SELECT * FROM local_jobs WHERE order_id = ?", (order_id,)).fetchone()
        return dict(row) if row else None


def get_deferred_attempts() -> List[Dict[str, Any]]:
    """
    Attempts submitted to CUPS whose completion the in-line monitor could not confirm.
    They belong to jobs in 'awaiting_cups' and have no result yet. age_seconds is
    measured from submission (print_attempts.started_at, UTC).
    """
    with get_connection() as conn:
        rows = conn.execute("""
            SELECT pa.*, lj.pages_to_print AS job_pages_to_print,
                   CAST(strftime('%s','now') AS INTEGER) - CAST(strftime('%s', pa.started_at) AS INTEGER) AS age_seconds
            FROM print_attempts pa
            JOIN local_jobs lj ON lj.order_id = pa.order_id
            WHERE lj.status = 'awaiting_cups'
              AND pa.cups_job_id IS NOT NULL
              AND pa.result IS NULL
            ORDER BY pa.started_at ASC, pa.id ASC
        """).fetchall()
        return [dict(r) for r in rows]


# Local error texts that mean "the agent could not confirm completion", as opposed to
# "CUPS or the printer reported a fault". Only the former may be upgraded from CUPS history.
UNCONFIRMED_COMPLETION_MARKERS = (
    "monitor_timeout",
    "monitoring timed out",
    "completion unverified",
    "delivery uncertain",
    "physical delivery uncertain",
)


def get_manual_review_recheck_candidates(window_hours: int) -> List[Dict[str, Any]]:
    """
    Attempts flagged for manual review only because completion could not be confirmed,
    with a bound backend attempt id and CUPS job id, not yet re-checked to a final answer.
    """
    with get_connection() as conn:
        rows = conn.execute("""
            SELECT pa.*, lj.pages_to_print AS job_pages_to_print, lj.recovery_state AS job_recovery_state
            FROM print_attempts pa
            JOIN local_jobs lj ON lj.order_id = pa.order_id
            WHERE lj.status = 'manual_review'
              AND pa.cups_job_id IS NOT NULL
              AND pa.attempt_id IS NOT NULL
              AND pa.attempt_id NOT LIKE 'ATT-LOC-%'
              AND pa.result IN ('failed', 'manual_review')
              AND pa.reconcile_state IS NULL
              AND pa.started_at >= datetime('now', ?)
            ORDER BY pa.started_at ASC, pa.id ASC
        """, (f"-{int(window_hours)} hours",)).fetchall()
    out = []
    for r in rows:
        d = dict(r)
        text = f"{d.get('error_msg') or ''} {d.get('job_recovery_state') or ''}".lower()
        if any(m in text for m in UNCONFIRMED_COMPLETION_MARKERS):
            out.append(d)
    return out


def set_attempt_reconcile_state(attempt_pk: int, state: str) -> None:
    with get_connection() as conn:
        conn.execute("UPDATE print_attempts SET reconcile_state = ? WHERE id = ?", (state[:200], attempt_pk))
        conn.commit()


def get_attempt_by_id(attempt_id: str) -> Optional[Dict[str, Any]]:
    with get_connection() as conn:
        row = conn.execute(
            "SELECT * FROM print_attempts WHERE attempt_id = ?",
            (attempt_id,),
        ).fetchone()
        return dict(row) if row else None


def update_print_attempt(
    attempt_id: int,
    cups_job_id: Optional[str] = None,
    cups_state: Optional[str] = None,
    pages_printed: Optional[int] = None,
    sheets_printed: Optional[int] = None,
    result: Optional[str] = None,
    error_msg: Optional[str] = None,
    ended: bool = False,
) -> None:
    with get_connection() as conn:
        parts: list = []
        params: list = []
        if cups_job_id is not None:
            parts.append("cups_job_id = ?")
            params.append(cups_job_id)
        if cups_state is not None:
            parts.append("cups_state = ?")
            params.append(cups_state)
        if pages_printed is not None:
            parts.append("pages_printed = max(pages_printed, ?)")
            params.append(pages_printed)
        if sheets_printed is not None:
            parts.append("sheets_printed = max(sheets_printed, ?)")
            params.append(sheets_printed)
        if result is not None:
            parts.append("result = ?")
            params.append(result)
        if error_msg is not None:
            parts.append("error_msg = ?")
            params.append(error_msg)
        if ended:
            parts.append("ended_at = CURRENT_TIMESTAMP")
        if not parts:
            return
        query = f"UPDATE print_attempts SET {', '.join(parts)} WHERE id = ?"
        params.append(attempt_id)
        conn.execute(query, params)
        conn.commit()


# ---------------------------------------------------------------------------
# Outbox (Durable queue with unique event_id, backoff with jitter)
# ---------------------------------------------------------------------------

def save_outbox_event(
    event_type: str,
    job_id: Optional[str],
    payload: Dict[str, Any],
    kiosk_id: Optional[str] = None,
    event_id: Optional[str] = None,
) -> int:
    """
    Persist an event to the local durable outbox.
    Returns database row_id (int). The payload is enriched with eventId and kioskId.
    """
    event_id = event_id or payload.get("eventId") or f"evt_{uuid.uuid4().hex}"
    payload["eventId"] = event_id
    payload["kioskId"] = kiosk_id or DEVICE_ID

    with get_connection() as conn:
        # Deterministic event ids (e.g. cmp_<attemptId>) may be saved more than once;
        # the first row wins so a retried event keeps one outbox entry and one eventId.
        existing = conn.execute("SELECT id FROM outbox_events WHERE event_id = ?", (event_id,)).fetchone()
        if existing:
            return int(existing["id"])
        cur = conn.execute("""
            INSERT INTO outbox_events (
                event_id, kiosk_id, event_type, job_id, payload_json,
                next_retry_at, backlog_status, error_category
            ) VALUES (?, ?, ?, ?, ?, CURRENT_TIMESTAMP, 'pending', 'none')
        """, (event_id, kiosk_id or DEVICE_ID, event_type, job_id, json.dumps(payload)))
        conn.commit()
        return cur.lastrowid or 0


def get_pending_outbox(limit: int = 10, due_only: bool = False) -> List[Dict[str, Any]]:
    """
    Fetch events pending transmission.
    If due_only is True, filters where next_retry_at <= CURRENT_TIMESTAMP.
    Never silently drops events.
    """
    with get_connection() as conn:
        if due_only:
            rows = conn.execute("""
                SELECT * FROM outbox_events
                WHERE synced = 0
                  AND coalesce(backlog_status, 'pending') != 'parked'
                  AND (next_retry_at IS NULL OR next_retry_at <= CURRENT_TIMESTAMP)
                ORDER BY created_at ASC, id ASC
                LIMIT ?
            """, (limit,)).fetchall()
        else:
            rows = conn.execute("""
                SELECT * FROM outbox_events
                WHERE synced = 0
                  AND coalesce(backlog_status, 'pending') != 'parked'
                ORDER BY created_at ASC, id ASC
                LIMIT ?
            """, (limit,)).fetchall()
        return [dict(r) for r in rows]


def get_outbox_event(row_id: int) -> Optional[Dict[str, Any]]:
    with get_connection() as conn:
        row = conn.execute("SELECT * FROM outbox_events WHERE id = ?", (row_id,)).fetchone()
        return dict(row) if row else None


def has_unsynced_outbox(job_id: str) -> bool:
    """True while an order still has outbox events that are neither acknowledged nor parked."""
    with get_connection() as conn:
        row = conn.execute(
            "SELECT 1 FROM outbox_events WHERE synced = 0 AND job_id = ? "
            "AND coalesce(backlog_status, 'pending') != 'parked' LIMIT 1",
            (job_id,),
        ).fetchone()
        return row is not None


def get_oldest_unsynced_outbox_order() -> Optional[str]:
    """Order id of the oldest event still waiting in the outbox (not parked), or None."""
    with get_connection() as conn:
        row = conn.execute(
            "SELECT job_id FROM outbox_events WHERE synced = 0 AND job_id IS NOT NULL "
            "AND coalesce(backlog_status, 'pending') != 'parked' ORDER BY id ASC LIMIT 1"
        ).fetchone()
        return row["job_id"] if row else None


def outbox_payload_is_progress(payload_json: Any) -> bool:
    """
    True for a pure progress event (PATCH on /api/device/jobs/<id> WITHOUT `?action=`) and for the
    "processing" report: the bind that follows moves the order on by itself, so a lost "processing"
    must not hold back the news that printing has started.
    Progress is droppable telemetry: the cloud only needs the latest one, and a terminal event
    (complete/fail) carries the final page count itself. Anything we cannot parse is NOT progress
    (so it keeps blocking, the conservative choice).
    """
    try:
        p = json.loads(payload_json) if isinstance(payload_json, (str, bytes)) else dict(payload_json or {})
    except Exception:
        return False
    url = str(p.get("_url", ""))
    if url.endswith("?action=processing"):
        return True
    return str(p.get("_method", "POST")).upper() == "PATCH" and "?action=" not in url


def supersede_older_progress(job_id: Optional[str], row_id: int) -> int:
    """
    Coalesce progress: mark every OLDER unsynced, non-parked progress event of the same order as
    superseded (synced=1, backlog_status='superseded', never sent). Called when a newer progress or a
    terminal event of that order is about to be sent. Returns the number of rows superseded.
    """
    if not job_id:
        return 0
    with get_connection() as conn:
        rows = conn.execute(
            "SELECT id, payload_json FROM outbox_events WHERE synced = 0 AND job_id = ? AND id < ? "
            "AND coalesce(backlog_status, 'pending') != 'parked'",
            (job_id, row_id),
        ).fetchall()
        ids = [r["id"] for r in rows if outbox_payload_is_progress(r["payload_json"])]
        for rid in ids:
            conn.execute(
                "UPDATE outbox_events SET synced = 1, backlog_status = 'superseded', "
                "last_error = 'superseded by a newer event', synced_at = CURRENT_TIMESTAMP WHERE id = ? AND synced = 0",
                (rid,),
            )
        if ids:
            conn.commit()
        return len(ids)


def has_older_blocking_outbox(job_id: Optional[str], row_id: int, give_up_after: int = 10) -> bool:
    """
    Per-order FIFO. True if an OLDER unsynced event of the same order is still being retried.

    The backend rejects out-of-order events (e.g. `complete` before `bind` -> HTTP 422), and every 422
    counts towards PARKING the event. So an event must not be sent while an older one for the same
    order is still pending. Parked events do not block (they need an operator and would otherwise wedge
    the order for good); neither do events retried `give_up_after` times already.

    Older PROGRESS events never block (they are droppable telemetry; see supersede_older_progress):
    otherwise a stuck progress under 30-minute backoff would delay a `complete`/`fail` by the same time.
    """
    if not job_id:
        return False
    with get_connection() as conn:
        rows = conn.execute(
            "SELECT payload_json FROM outbox_events WHERE synced = 0 AND job_id = ? AND id < ? "
            "AND coalesce(backlog_status, 'pending') != 'parked' AND coalesce(retry_count, 0) < ?",
            (job_id, row_id, give_up_after),
        ).fetchall()
        return any(not outbox_payload_is_progress(r["payload_json"]) for r in rows)


def mark_outbox_synced(event_id_or_row_id: Any) -> None:
    """Mark an event confirmed acknowledged by the cloud backend."""
    with get_connection() as conn:
        if isinstance(event_id_or_row_id, int):
            conn.execute("""
                UPDATE outbox_events
                SET synced = 1, backlog_status = 'synced', synced_at = CURRENT_TIMESTAMP
                WHERE id = ?
            """, (event_id_or_row_id,))
        else:
            conn.execute("""
                UPDATE outbox_events
                SET synced = 1, backlog_status = 'synced', synced_at = CURRENT_TIMESTAMP
                WHERE event_id = ?
            """, (str(event_id_or_row_id),))
        conn.commit()


def schedule_outbox_retry(
    event_id_or_row_id: Any,
    error: str,
    status_code: Optional[int] = None,
    park_after: Optional[int] = None,
) -> str:
    """
    Classify the error and schedule the next retry with jittered exponential backoff.

    Network errors, 5xx and 401/403 are retried forever (never abandoned).
    If park_after is given and the backend answered with a status in PARKABLE_STATUS_CODES
    (400/404/409/410/422) for the park_after-th time, the event is PARKED: it stays in SQLite
    (never pruned, counted in outbox stats and the heartbeat) but is excluded from automatic
    retries until an operator requeues it. Returns the resulting backlog_status.
    """
    category = "network_error"
    if status_code == 401 or status_code == 403:
        category = "auth_error"
    elif status_code == 400 or status_code == 422:
        category = "validation_error"
    elif status_code == 404:
        category = "not_found"
    elif status_code == 409:
        category = "conflict"
    elif status_code and status_code >= 500:
        category = "server_error"

    with get_connection() as conn:
        field = "id" if isinstance(event_id_or_row_id, int) else "event_id"
        row = conn.execute(f"SELECT retry_count FROM outbox_events WHERE {field} = ?", (event_id_or_row_id,)).fetchone()
        count = (row["retry_count"] if row else 0) + 1

        # Exponential backoff, capped at 30 min, with PROPORTIONAL jitter (up to +25%) so a fleet of kiosks
        # that lost the backend together does not retry in lock-step (a fixed 1-5 s jitter on a 30 min
        # base does not spread anything).
        base_backoff = min(1800, 5 * (2 ** min(count, 8)))
        backoff_sec = base_backoff + random.randint(1, 5) + int(random.uniform(0, base_backoff * 0.25))

        status = "retrying" if count < 10 else "failed_needs_attention"
        # 400/409: the cloud rejected the request itself (bad input, conflicting state); resending the
        # identical request cannot succeed, so park on the FIRST rejection. 404/410/422 may resolve
        # (a completion can reach the cloud before its bind) so they keep retrying until park_after.
        parked = bool(
            park_after
            and (
                status_code in IMMEDIATE_PARK_CODES
                or (status_code in PARKABLE_STATUS_CODES and count >= park_after)
            )
        )
        if parked:
            status = PARKED

        conn.execute(f"""
            UPDATE outbox_events
            SET retry_count = ?,
                last_error = ?,
                error_category = ?,
                backlog_status = ?,
                last_status = ?,
                parked_at = CASE WHEN ? THEN CURRENT_TIMESTAMP ELSE parked_at END,
                next_retry_at = datetime('now', ? || ' seconds')
            WHERE {field} = ? AND synced = 0
        """, (count, error[:300], category, status, status_code, 1 if parked else 0, str(backoff_sec), event_id_or_row_id))
        conn.commit()
        return status


def get_parked_outbox(limit: int = 50) -> List[Dict[str, Any]]:
    with get_connection() as conn:
        rows = conn.execute(
            "SELECT id, event_id, job_id, event_type, retry_count, last_error, error_category, parked_at, payload_json "
            "FROM outbox_events WHERE synced = 0 AND backlog_status = 'parked' ORDER BY id ASC LIMIT ?",
            (limit,),
        ).fetchall()
        return [dict(r) for r in rows]


def requeue_parked_outbox(event_id: Optional[str] = None) -> int:
    """Operator action: make parked events eligible for retry again. Returns rows requeued."""
    with get_connection() as conn:
        sql = ("UPDATE outbox_events SET backlog_status='retrying', retry_count=0, parked_at=NULL, "
               "next_retry_at=CURRENT_TIMESTAMP WHERE synced=0 AND backlog_status='parked'")
        params: tuple = ()
        if event_id:
            sql += " AND event_id = ?"
            params = (event_id,)
        cur = conn.execute(sql, params)
        conn.commit()
        return cur.rowcount


def get_outbox_stats() -> Dict[str, int]:
    """Return counts for telemetry visibility in admin control centre."""
    with get_connection() as conn:
        total_pending = conn.execute("SELECT count(*) FROM outbox_events WHERE synced = 0").fetchone()[0]
        failed_attention = conn.execute(
            "SELECT count(*) FROM outbox_events WHERE synced = 0 AND backlog_status != 'parked' "
            "AND (retry_count >= 10 OR backlog_status = 'failed_needs_attention')"
        ).fetchone()[0]
        parked = conn.execute(
            "SELECT count(*) FROM outbox_events WHERE synced = 0 AND backlog_status = 'parked'"
        ).fetchone()[0]
        total_synced = conn.execute("SELECT count(*) FROM outbox_events WHERE synced = 1").fetchone()[0]
        return {
            "pending_events": total_pending,
            "backlog_failed": failed_attention,
            "parked_events": parked,
            "synced_events": total_synced,
        }


# ---------------------------------------------------------------------------
# Nonce deduplication
# ---------------------------------------------------------------------------

def save_nonce(nonce: str, device_id: str) -> None:
    with get_connection() as conn:
        conn.execute(
            "INSERT OR IGNORE INTO nonces (nonce, device_id) VALUES (?, ?)",
            (nonce, device_id),
        )
        conn.commit()


def nonce_exists(nonce: str) -> bool:
    with get_connection() as conn:
        row = conn.execute("SELECT 1 FROM nonces WHERE nonce = ? LIMIT 1", (nonce,)).fetchone()
        return row is not None


def cleanup_old_nonces(max_age_seconds: int = 7200) -> None:
    with get_connection() as conn:
        conn.execute(
            "DELETE FROM nonces WHERE created_at < datetime('now', ? || ' seconds')",
            (f"-{max_age_seconds}",),
        )
        conn.commit()


# ---------------------------------------------------------------------------
# Command history with granular execution status
# ---------------------------------------------------------------------------

def record_command_state(
    command_id: str,
    command: str,
    state: str,
    result_status: Optional[str] = None,
    result_data: Optional[Dict[str, Any]] = None,
) -> None:
    """
    Persist discrete command states:
      received -> execution_started -> execution_completed ->
      result_persisted -> ack_pending -> ack_confirmed
    """
    with get_connection() as conn:
        payload = None
        if result_status or result_data:
            payload = json.dumps({"status": result_status, "data": result_data})

        conn.execute("""
            INSERT INTO command_history (command_id, command, status, result_json, executed_at)
            VALUES (?, ?, ?, ?, CURRENT_TIMESTAMP)
            ON CONFLICT(command_id) DO UPDATE SET
                status = excluded.status,
                result_json = coalesce(excluded.result_json, command_history.result_json),
                executed_at = CURRENT_TIMESTAMP
        """, (command_id, command, state, payload))
        conn.commit()


def get_command_state(command_id: str) -> Optional[Dict[str, Any]]:
    """Retrieve full durable command state and saved execution result."""
    with get_connection() as conn:
        row = conn.execute("SELECT * FROM command_history WHERE command_id = ? LIMIT 1", (command_id,)).fetchone()
        return dict(row) if row else None


def record_command(command_id: str, command: str) -> None:
    record_command_state(command_id, command, "received")
    record_command_state(command_id, command, "execution_started")


def complete_command(command_id: str, status: str, result: Optional[Dict] = None) -> None:
    record_command_state(command_id, "", "ack_confirmed", status, result)


def command_already_executed(command_id: str) -> bool:
    state = get_command_state(command_id)
    if not state:
        return False
    return state.get("status") in ("ack_confirmed", "result_persisted", "ack_pending")


# ---------------------------------------------------------------------------
# Printer state history
# ---------------------------------------------------------------------------

def record_printer_state(printer_id: str, state: str, source: str, raw_data: Optional[Dict] = None) -> None:
    with get_connection() as conn:
        conn.execute("""
            INSERT INTO printer_state_history (printer_id, state, source, raw_data)
            VALUES (?, ?, ?, ?)
        """, (printer_id, state, source, json.dumps(raw_data) if raw_data else None))
        conn.commit()


# ---------------------------------------------------------------------------
# Retention (bounded history)
# ---------------------------------------------------------------------------

_TERMINAL_JOB_STATUSES = ("completed", "failed", "canceled", "manual_review")
_PRINTER_STATE_ROW_CAP = 5000


def prune_history(retention_days: int = 30) -> Dict[str, int]:
    """
    Delete history older than retention_days. NEVER deletes:
      - unsynced or parked outbox events,
      - non-terminal jobs (claimed/processing/printing/...),
      - jobs (and their attempts) that still have an unsynced outbox event.
    Attempts are deleted before their jobs (foreign key).
    """
    days = max(1, int(retention_days))
    cutoff = f"-{days} days"
    counts: Dict[str, int] = {}
    with get_connection() as conn:
        def _run(label: str, sql: str, params: tuple = ()) -> None:
            counts[label] = conn.execute(sql, params).rowcount

        _run("printer_state_history",
             "DELETE FROM printer_state_history WHERE recorded_at < datetime('now', ?)", (cutoff,))
        _run("printer_state_history_cap",
             "DELETE FROM printer_state_history WHERE id NOT IN "
             "(SELECT id FROM printer_state_history ORDER BY id DESC LIMIT ?)", (_PRINTER_STATE_ROW_CAP,))
        _run("command_history",
             "DELETE FROM command_history WHERE status = 'ack_confirmed' AND executed_at < datetime('now', ?)", (cutoff,))
        _run("outbox_events",
             "DELETE FROM outbox_events WHERE synced = 1 AND synced_at < datetime('now', ?)", (cutoff,))
        _run("nonces", "DELETE FROM nonces WHERE created_at < datetime('now', '-1 days')")

        old_jobs = (
            "SELECT order_id FROM local_jobs WHERE status IN ({st}) AND updated_at < datetime('now', ?) "
            "AND order_id NOT IN (SELECT job_id FROM outbox_events WHERE synced = 0 AND job_id IS NOT NULL)"
        ).format(st=",".join("?" * len(_TERMINAL_JOB_STATUSES)))
        params = _TERMINAL_JOB_STATUSES + (cutoff,)
        _run("print_attempts", f"DELETE FROM print_attempts WHERE order_id IN ({old_jobs})", params)
        _run("local_jobs", f"DELETE FROM local_jobs WHERE order_id IN ({old_jobs})", params)
        conn.commit()
        try:
            conn.execute("PRAGMA wal_checkpoint(TRUNCATE)")
        except Exception:
            pass
    return counts
