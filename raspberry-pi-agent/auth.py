"""
Authentication helper for the PrintBar Raspberry Pi Agent.
Generates canonical HMAC-SHA256 request headers matching Next.js device-auth.

Canonical signature serialization:
  f"{METHOD.upper()}:{NORMALIZED_PATH}:{TIMESTAMP}:{NONCE}:{BODY_SHA256}"

Headers emitted:
  X-Device-ID:   Device identifier (e.g. PB-K01)
  X-Timestamp:   Unix epoch in seconds
  X-Nonce:       Random UUIDv4 hex string
  X-Signature:   HMAC-SHA256 hex string

  X-Auth-Version: "2" when the per-device credential (pair.py) is in use; the v2
                  canonical message appends ":DEVICE_ID" so the device id is signed.

No raw long-lived secrets are ever transmitted in request headers.
"""
import os
import time
import uuid
import hmac
import hashlib
import logging
from typing import Dict, Optional, Tuple
from urllib.parse import urlparse

logger = logging.getLogger("printbar.auth")

_MAX_SKEW_SECONDS = 120
_EMPTY_SHA256 = hashlib.sha256(b"").hexdigest()


def _creds() -> Tuple[str, str]:
    """(device_id, secret). config is imported lazily so pair.py / test vectors never
    trigger config's import-time directory creation."""
    import config as _cfg
    return _cfg.DEVICE_ID, _cfg.DEVICE_AUTH_SECRET


def _auth_version() -> str:
    """'2' = per-device credential (set by pair.py via PRINTBAR_AUTH_VERSION=2); '1' = legacy global secret."""
    return "2" if os.getenv("PRINTBAR_AUTH_VERSION", "1").strip() == "2" else "1"


def normalize_canonical_path(url_or_path: str) -> str:
    """Extract and normalize path without query strings or trailing slashes."""
    try:
        if "://" in url_or_path:
            parsed = urlparse(url_or_path)
            path = parsed.path
        else:
            path = url_or_path.split("?")[0].split("#")[0]
        # Normalize slashes
        # Same result as TS normalizeCanonicalPath: collapse slashes, drop trailing slash, root is "/".
        return "/" + "/".join(part for part in path.split("/") if part)
    except Exception:
        return url_or_path


def build_canonical_message(
    method: str,
    path: str,
    timestamp: str,
    nonce: str,
    body_sha256: str,
) -> str:
    norm_method = method.strip().upper()
    norm_path = normalize_canonical_path(path)
    norm_sha = body_sha256.strip().lower()
    return f"{norm_method}:{norm_path}:{timestamp}:{nonce}:{norm_sha}"


def build_canonical_message_v2(
    method: str,
    path: str,
    timestamp: str,
    nonce: str,
    body_sha256: str,
    device_id: str,
) -> str:
    """v2 (per-device credential): v1 message with the signed device id appended."""
    return f"{build_canonical_message(method, path, timestamp, nonce, body_sha256)}:{device_id}"


def sign_headers(
    secret: str,
    device_id: str,
    body_bytes: bytes = b"",
    method: str = "POST",
    path: str = "",
    version: str = "2",
    ts: Optional[str] = None,
    nonce: Optional[str] = None,
) -> Dict[str, str]:
    """Pure signer (no config, no local nonce db). Used by pair.py, kiosk_session.py and tests."""
    ts = ts if ts is not None else str(int(time.time()))
    nonce = nonce if nonce is not None else uuid.uuid4().hex
    body_sha256 = hashlib.sha256(body_bytes).hexdigest() if body_bytes else _EMPTY_SHA256
    if version == "2":
        msg = build_canonical_message_v2(method, path, ts, nonce, body_sha256, device_id)
    else:
        msg = build_canonical_message(method, path, ts, nonce, body_sha256)
    signature = hmac.new(secret.encode("utf-8"), msg.encode("utf-8"), hashlib.sha256).hexdigest()
    headers = {
        "X-Device-ID": device_id,
        "X-Timestamp": ts,
        "X-Nonce": nonce,
        "X-Signature": signature,
        "Content-Type": "application/json",
    }
    if version == "2":
        headers["X-Auth-Version"] = "2"
    return headers


def get_auth_headers(
    body_bytes: bytes = b"",
    method: str = "POST",
    path: str = "",
) -> Dict[str, str]:
    """
    Generate device authentication headers (canonical spec; v2 when PRINTBAR_AUTH_VERSION=2).
    """
    device_id, secret_str = _creds()
    version = _auth_version()
    ts = str(int(time.time()))
    nonce = uuid.uuid4().hex

    body_sha256 = hashlib.sha256(body_bytes).hexdigest() if body_bytes else _EMPTY_SHA256
    if version == "2":
        canonical_msg = build_canonical_message_v2(method, path, ts, nonce, body_sha256, device_id).encode("utf-8")
    else:
        canonical_msg = build_canonical_message(method, path, ts, nonce, body_sha256).encode("utf-8")

    secret = secret_str.encode("utf-8")
    signature = hmac.new(secret, canonical_msg, hashlib.sha256).hexdigest()

    # Save nonce locally to prevent accidental re-submission
    try:
        import db as _db
        _db.save_nonce(nonce, device_id)
    except Exception as exc:
        logger.debug("Could not persist nonce locally: %s", exc)

    headers = {
        "X-Device-ID":  device_id,
        "X-Timestamp":  ts,
        "X-Nonce":      nonce,
        "X-Signature":  signature,
        "Content-Type": "application/json",
    }
    if version == "2":
        headers["X-Auth-Version"] = "2"
    return headers


def validate_incoming_token(*args, **kwargs) -> bool:
    """
    Local validation helper matching the server contract.
    Canonical signature: METHOD:PATH:TIMESTAMP:NONCE:BODY_SHA256
    Supports:
      validate_incoming_token(method, path, device_id, ts_str, nonce, token, body_bytes=b"")
      validate_incoming_token(device_id, ts_str, nonce, token, body_bytes=b"") [defaults method='POST', path='']
    """
    if len(args) == 5:
        method = "POST"
        path = ""
        device_id, ts_str, nonce, token, body_bytes = args
    elif len(args) >= 6:
        method, path, device_id, ts_str, nonce, token = args[:6]
        body_bytes = args[6] if len(args) > 6 else b""
    else:
        method = kwargs.get("method", "POST")
        path = kwargs.get("path", "")
        device_id = kwargs.get("device_id", "")
        ts_str = str(kwargs.get("ts_str") or kwargs.get("timestamp_str", ""))
        nonce = kwargs.get("nonce", "")
        token = kwargs.get("token", "")
        body_bytes = kwargs.get("body_bytes", b"")

    try:
        ts = int(ts_str)
        skew = abs(int(time.time()) - ts)
        if skew > _MAX_SKEW_SECONDS:
            logger.warning("Token timestamp expired: skew=%ds", skew)
            return False
    except (ValueError, TypeError):
        return False

    try:
        import db as _db
        if _db.nonce_exists(nonce):
            logger.warning("Replayed nonce detected: %s", nonce)
            return False
    except Exception:
        pass

    body_sha = hashlib.sha256(body_bytes).hexdigest() if body_bytes else _EMPTY_SHA256
    own_id, secret_str = _creds()
    if _auth_version() == "2":
        canonical_msg = build_canonical_message_v2(method, path, str(ts_str), nonce, body_sha, device_id or own_id).encode("utf-8")
    else:
        canonical_msg = build_canonical_message(method, path, str(ts_str), nonce, body_sha).encode("utf-8")
    secret = secret_str.encode("utf-8")
    expected = hmac.new(secret, canonical_msg, hashlib.sha256).hexdigest()
    return hmac.compare_digest(expected, token)
