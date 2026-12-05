"""
Tests for pair.py, kiosk_session.py and the v2 signer in auth.py.
unittest-style so both `python -m pytest` and `python -m unittest` collect them.
No network: the HTTP layer is injected.
"""
import hashlib
import hmac
import json
import os
import stat
import sys
import tempfile
import unittest

AGENT_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
if AGENT_DIR not in sys.path:
    sys.path.insert(0, AGENT_DIR)

import auth  # noqa: E402
import kiosk_session  # noqa: E402
import pair  # noqa: E402

# Same fixed vectors asserted by tests/kiosk_identity.test.js against the TypeScript implementation.
SECRET = "vector-secret-xyz"
TS = "1762700000"
NONCE = "nonce1234567890abcdef"
BODY = b'{"a":1}'


class FakeServer:
    def __init__(self, pair_status=200, session_status=200):
        self.calls = []
        self.pair_status = pair_status
        self.session_status = session_status

    def __call__(self, url, body, headers):
        self.calls.append((url, body, headers))
        if url.endswith("/api/device/pair"):
            if self.pair_status != 200:
                return self.pair_status, json.dumps({"error": "Invalid or expired pairing code."}).encode()
            return 200, json.dumps({"deviceId": "PB-K01", "secret": "S3CRET-VALUE", "authVersion": 2}).encode()
        if url.endswith("/api/device/session"):
            if self.session_status != 200:
                return self.session_status, b"{}"
            return 200, json.dumps({"token": "tok", "path": "/kiosk/enter?token=tok"}).encode()
        return 404, b"{}"


class TestSigner(unittest.TestCase):
    def test_v2_vectors_match_typescript(self):
        h = auth.sign_headers(SECRET, "PB-K01", BODY, "POST", "/api/device/session?x=1/", version="2", ts=TS, nonce=NONCE)
        self.assertEqual(h["X-Signature"], "5a7850014f82c79c8fe3f16c965badd6d1f922293cfedd9d8cd3fd371a752bc5")
        self.assertEqual(h["X-Auth-Version"], "2")
        root = auth.sign_headers(SECRET, "PB-K01", b"", "GET", "/", version="2", ts=TS, nonce=NONCE)
        self.assertEqual(root["X-Signature"], "c679537d0bd5dcec36404f4cce343fd10ec1ed33f0511d53fd18a61e33f66101")

    def test_v1_unchanged_and_has_no_version_header(self):
        h = auth.sign_headers(SECRET, "PB-K01", BODY, "post", "//api//device//jobs/", version="1", ts=TS, nonce=NONCE)
        self.assertEqual(h["X-Signature"], "f26cbc7550200e79ec7225693d161621bc962af878bd44f0db703596e68cdd5a")
        self.assertNotIn("X-Auth-Version", h)

    def test_device_id_is_signed(self):
        a = auth.sign_headers(SECRET, "PB-K01", BODY, "POST", "/x", ts=TS, nonce=NONCE)["X-Signature"]
        b = auth.sign_headers(SECRET, "PB-K02", BODY, "POST", "/x", ts=TS, nonce=NONCE)["X-Signature"]
        self.assertNotEqual(a, b)

    def test_root_path_normalizes_like_typescript(self):
        self.assertEqual(auth.normalize_canonical_path("/"), "/")
        self.assertEqual(auth.normalize_canonical_path(""), "/")
        self.assertEqual(auth.normalize_canonical_path("//a//b/?q=1"), "/a/b")
        self.assertEqual(auth.normalize_canonical_path("https://h/a/b/"), "/a/b")


class TestPair(unittest.TestCase):
    def test_main_pairs_writes_0600_env_and_tests_credential(self):
        with tempfile.TemporaryDirectory() as d:
            env = os.path.join(d, "printbar.env")
            with open(env, "w") as f:
                f.write("KYOCERA_IP=10.0.0.2\nDEVICE_AUTH_SECRET=old\nDEVICE_ID=OLD\n# keep me\n")
            srv = FakeServer()
            rc = pair.main(["--server", "https://pb.example.com/", "--code", "ABCD-EFGH-JKLM", "--env-file", env], post=srv)
            self.assertEqual(rc, 0)
            text = open(env).read()
            self.assertIn("DEVICE_ID=PB-K01", text)
            self.assertIn("DEVICE_AUTH_SECRET=S3CRET-VALUE", text)
            self.assertIn("PRINTBAR_AUTH_VERSION=2", text)
            self.assertIn("CLOUD_API_URL=https://pb.example.com", text)
            self.assertIn("KYOCERA_IP=10.0.0.2", text)
            self.assertIn("# keep me", text)
            self.assertEqual(text.count("DEVICE_AUTH_SECRET="), 1)
            if os.name == "posix":
                self.assertEqual(stat.S_IMODE(os.stat(env).st_mode), 0o600)
            # second call is the signed v2 test call to a harmless endpoint
            url, body, headers = srv.calls[1]
            self.assertTrue(url.endswith("/api/device/session"))
            self.assertEqual(headers["X-Auth-Version"], "2")
            self.assertEqual(headers["X-Device-ID"], "PB-K01")
            msg = auth.build_canonical_message_v2("POST", "/api/device/session", headers["X-Timestamp"], headers["X-Nonce"], hashlib.sha256(body).hexdigest(), "PB-K01")
            self.assertEqual(headers["X-Signature"], hmac.new(b"S3CRET-VALUE", msg.encode(), hashlib.sha256).hexdigest())

    def test_secret_never_printed(self):
        import io
        from contextlib import redirect_stdout, redirect_stderr
        with tempfile.TemporaryDirectory() as d:
            out, err = io.StringIO(), io.StringIO()
            with redirect_stdout(out), redirect_stderr(err):
                pair.main(["--server", "https://pb.example.com", "--code", "ABCD-EFGH-JKLM", "--env-file", os.path.join(d, "e.env")], post=FakeServer())
            self.assertNotIn("S3CRET-VALUE", out.getvalue() + err.getvalue())

    def test_refused_code_writes_nothing(self):
        with tempfile.TemporaryDirectory() as d:
            env = os.path.join(d, "printbar.env")
            rc = pair.main(["--server", "https://pb.example.com", "--code", "BAD", "--env-file", env], post=FakeServer(pair_status=403))
            self.assertEqual(rc, 2)
            self.assertFalse(os.path.exists(env))

    def test_failed_test_call_keeps_credential_and_returns_3(self):
        with tempfile.TemporaryDirectory() as d:
            env = os.path.join(d, "printbar.env")
            rc = pair.main(["--server", "https://pb.example.com", "--code", "ABCD-EFGH-JKLM", "--env-file", env], post=FakeServer(session_status=401))
            self.assertEqual(rc, 3)
            self.assertIn("DEVICE_AUTH_SECRET=S3CRET-VALUE", open(env).read())

    def test_plain_http_to_remote_host_refused(self):
        with self.assertRaises(ValueError):
            pair.normalize_server("http://printbar.example.com")
        self.assertEqual(pair.normalize_server("http://localhost:3000/"), "http://localhost:3000")


class TestKioskSession(unittest.TestCase):
    ENV = {"CLOUD_API_URL": "https://pb.example.com", "DEVICE_ID": "PB-K01", "DEVICE_AUTH_SECRET": "S3CRET-VALUE", "PRINTBAR_AUTH_VERSION": "2"}

    def test_mints_launch_url_without_leaking_secret(self):
        srv = FakeServer()
        url = kiosk_session.mint_launch_url(dict(self.ENV), srv)
        self.assertEqual(url, "https://pb.example.com/kiosk/enter?token=tok")
        self.assertNotIn("S3CRET-VALUE", url)

    def test_refuses_legacy_credential(self):
        env = dict(self.ENV, PRINTBAR_AUTH_VERSION="1")
        with self.assertRaises(ValueError):
            kiosk_session.mint_launch_url(env, FakeServer())

    def test_out_file_is_private(self):
        with tempfile.TemporaryDirectory() as d:
            out = os.path.join(d, "kiosk-url")
            rc = kiosk_session.main(["--env-file", os.path.join(d, "none"), "--out", out], post=FakeServer(), environ=dict(self.ENV))
            self.assertEqual(rc, 0)
            self.assertTrue(open(out).read().startswith("https://pb.example.com/kiosk/enter?token="))
            if os.name == "posix":
                self.assertEqual(stat.S_IMODE(os.stat(out).st_mode), 0o600)

    def test_server_refusal_returns_1(self):
        rc = kiosk_session.main(["--env-file", "/nonexistent"], post=FakeServer(session_status=401), environ=dict(self.ENV))
        self.assertEqual(rc, 1)


if __name__ == "__main__":
    unittest.main()
