"""
Tests for auth.py — Canonical HMAC-SHA256 signature verification & local replay protection.
Includes shared test vectors verified against TypeScript backend authenticator.
"""
import sys
import os
import hmac
import hashlib
import importlib

AGENT_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
if AGENT_DIR not in sys.path:
    sys.path.insert(0, AGENT_DIR)


def test_exact_shared_vector_matches_typescript(dev_env):
    """
    Verifies that Python and TypeScript generate byte-for-byte identical HMAC signatures
    for the exact same inputs according to the canonical specification.
    """
    import auth
    importlib.reload(auth)

    secret = b"shared-test-secret-printbar-2026-xyz"
    method = "POST"
    path = "/api/device/jobs/PB-2026-00042?action=complete"
    ts = "1762700000"
    nonce = "testnonce1234567890abcdef"
    body = b'{"pagesPrinted":10,"status":"completed"}'
    expected_sig = "23aad655898c3de53600511760ff15208d7d8a46150205d29e2fa0420161ba59"

    body_sha = hashlib.sha256(body).hexdigest()
    canonical_msg = auth.build_canonical_message(method, path, ts, nonce, body_sha).encode("utf-8")
    sig = hmac.new(secret, canonical_msg, hashlib.sha256).hexdigest()

    assert sig == expected_sig


# v3 fixed vectors: the SAME table is asserted by tests/kiosk_identity.test.js against the TypeScript
# implementation (V3_VECTORS). [method, path-or-url, canonical query, HMAC signature]
V3_SECRET = "vector-secret-xyz"
V3_DEVICE = "PB-K01"
V3_TS = "1762700000"
V3_NONCE = "nonce1234567890abcdef"
V3_BODY = b'{"a":1}'
V3_SHA = "015abd7f5cc57a2dd94b7590f04ad8084273905ee33ec5cebeae62276a97f862"
V3_VECTORS = [
    ["POST", "/api/device/jobs/PB-2026-00042?action=complete", "action=complete", "b6f2046dbd3ca6f068d81b5257289a311eda1d413d5c3646e238421d8dfa9b38"],
    ["POST", "/api/device/jobs/PB-2026-00042?action=fail", "action=fail", "c9d864c827db7021b2803bf2e31c24fc1a5ee9fab76dbf03c670ac1309464f59"],
    ["POST", "/api/device/jobs/PB-2026-00042", "", "e467319c57591917e557c67e15af47b6c5b6f2c38a8d76bcd115bfc727005362"],
    ["POST", "/api/device/jobs/PB-2026-00042?", "", "e467319c57591917e557c67e15af47b6c5b6f2c38a8d76bcd115bfc727005362"],
    ["GET", "/api/agent/commands?kioskId=PB-K01&b=2&a=1", "a=1&b=2&kioskId=PB-K01", "b82a55abefebb2f6c2b912a8bb213291c3000ac32d67d5e290dd99796d997c2a"],
    ["GET", "/api/agent/commands?a=1&kioskId=PB-K01&b=2", "a=1&b=2&kioskId=PB-K01", "b82a55abefebb2f6c2b912a8bb213291c3000ac32d67d5e290dd99796d997c2a"],
    ["GET", "/api/agent/commands?q=a%20b+c%2Fd%7e%C3%A9&z&=x&&a=%zz&a=%41", "a=%25zz&a=A&q=a%20b%20c%2Fd~%C3%A9&z=", "0bec119bcde4518bc5d7320eda569940df63acf7d05f652da6956ba024d1e7d8"],
    ["POST", "https://pb.example.com/api/device/jobs/X/?action=reconcile#frag", "action=reconcile", "bfa96aa28a1cd2312770b3a07e2a30db86bd9abaad5b83764759ff9657506483"],
]


def test_v3_shared_vectors_match_typescript():
    import auth
    importlib.reload(auth)
    assert hashlib.sha256(V3_BODY).hexdigest() == V3_SHA
    for method, path, cq, sig in V3_VECTORS:
        assert auth.canonical_query(auth.raw_query_of(path)) == cq, path
        msg = auth.build_canonical_message_v3(method, path, V3_TS, V3_NONCE, V3_SHA, V3_DEVICE)
        assert msg.startswith("v3:" + method + ":") and msg.endswith(":" + V3_DEVICE + ":" + cq)
        h = auth.sign_headers(V3_SECRET, V3_DEVICE, V3_BODY, method, path, ts=V3_TS, nonce=V3_NONCE)
        assert h["X-Auth-Version"] == "3"
        assert h["X-Signature"] == sig, path
    assert auth.build_canonical_message_v3("post", "/a//b/?b=2&a=1", "1", "n", "AB", "D1") == "v3:POST:/a/b:1:n:ab:D1:a=1&b=2"
    assert auth.canonical_query("") == "" and auth.canonical_query("?&&=x&") == ""


def test_v3_complete_and_fail_signatures_differ_and_v2_differs_from_v3():
    import auth
    sigs = [v[3] for v in V3_VECTORS[:3]]
    assert len(set(sigs)) == 3
    v2 = auth.sign_headers(V3_SECRET, V3_DEVICE, V3_BODY, "POST", V3_VECTORS[0][1], version="2", ts=V3_TS, nonce=V3_NONCE)
    assert v2["X-Signature"] != V3_VECTORS[0][3]
    assert v2["X-Auth-Version"] == "2"


def test_get_auth_headers_signs_v3_with_query_when_paired(dev_env, monkeypatch):
    import auth
    importlib.reload(auth)
    monkeypatch.setenv("PRINTBAR_AUTH_VERSION", "2")  # what pair.py writes = paired with a per-device credential
    body = b'{"eventId":"evt_12345678"}'
    path = "/api/device/jobs/PB-1?action=complete"
    h = auth.get_auth_headers(body, method="POST", path=path)
    assert h["X-Auth-Version"] == "3"
    msg = auth.build_canonical_message_v3("POST", path, h["X-Timestamp"], h["X-Nonce"], hashlib.sha256(body).hexdigest(), os.environ["DEVICE_ID"])
    expected = hmac.new(os.environ["DEVICE_AUTH_SECRET"].encode(), msg.encode(), hashlib.sha256).hexdigest()
    assert h["X-Signature"] == expected
    # a different action is a different signature material
    other = auth.build_canonical_message_v3("POST", "/api/device/jobs/PB-1?action=fail", h["X-Timestamp"], h["X-Nonce"], hashlib.sha256(body).hexdigest(), os.environ["DEVICE_ID"])
    assert hmac.new(os.environ["DEVICE_AUTH_SECRET"].encode(), other.encode(), hashlib.sha256).hexdigest() != h["X-Signature"]


def test_get_auth_headers_unpaired_stays_v1(dev_env, monkeypatch):
    import auth
    importlib.reload(auth)
    monkeypatch.delenv("PRINTBAR_AUTH_VERSION", raising=False)
    assert "X-Auth-Version" not in auth.get_auth_headers(b"", method="GET", path="/api/device/jobs")


def test_agent_signs_the_query_it_sends():
    """Source check: every agent call whose URL has a query passes the query to the signer."""
    src = open(os.path.join(AGENT_DIR, "agent.py"), encoding="utf-8").read()
    assert "path=normalize_canonical_path(url)" not in src
    assert "path=norm_path)" not in src
    assert 'path=f"{path}?kioskId={DEVICE_ID}"' in src
    assert src.count("path=url)") >= 3


def test_auth_headers_canonical_format(dev_env):
    import auth
    importlib.reload(auth)
    headers = auth.get_auth_headers(b'{"test": 1}', method="POST", path="/api/device/jobs")
    assert "X-Device-ID" in headers
    assert "X-Timestamp" in headers
    assert "X-Nonce" in headers
    assert "X-Signature" in headers
    # Raw secret must NOT be emitted
    assert "x-agent-key" not in headers


def test_token_matches_canonical_hmac(dev_env):
    import auth
    importlib.reload(auth)
    body = b'{"hello": "world"}'
    headers = auth.get_auth_headers(body, method="POST", path="/api/device/jobs")

    device_id = headers["X-Device-ID"]
    ts = headers["X-Timestamp"]
    nonce = headers["X-Nonce"]
    sig = headers["X-Signature"]
    secret = os.environ["DEVICE_AUTH_SECRET"].encode("utf-8")

    body_sha256 = hashlib.sha256(body).hexdigest()
    canonical_msg = auth.build_canonical_message("POST", "/api/device/jobs", ts, nonce, body_sha256).encode("utf-8")
    expected = hmac.new(secret, canonical_msg, hashlib.sha256).hexdigest()

    assert device_id == os.environ["DEVICE_ID"]
    assert sig == expected


def test_nonces_are_unique(dev_env):
    import auth
    importlib.reload(auth)
    nonces = {auth.get_auth_headers()["X-Nonce"] for _ in range(25)}
    assert len(nonces) == 25


def test_validate_incoming_token(dev_env, fresh_db):
    import auth
    importlib.reload(auth)
    body = b"verify-me"
    headers = auth.get_auth_headers(body)
    fresh_nonce = "fresh-test-nonce-12345"
    body_sha = hashlib.sha256(body).hexdigest()
    msg = auth.build_canonical_message("POST", "", headers["X-Timestamp"], fresh_nonce, body_sha).encode("utf-8")
    secret = os.environ["DEVICE_AUTH_SECRET"].encode("utf-8")
    token = hmac.new(secret, msg, hashlib.sha256).hexdigest()

    valid = auth.validate_incoming_token(
        headers["X-Device-ID"],
        headers["X-Timestamp"],
        fresh_nonce,
        token,
        body,
    )
    assert valid is True
