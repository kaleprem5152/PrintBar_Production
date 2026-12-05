#!/usr/bin/env python3
"""
PrintBar Pi pairing: exchange an admin-issued, single-use pairing code for this device's
unique secret.

    python pair.py --server https://printbar.example.com --code ABCD-EFGH-JKLM \
                   [--env-file /etc/printbar/printbar.env]

What it does
  1. POST <server>/api/device/pair {"code": ...}. The server binds the code to a device id
     chosen by the admin (the Pi cannot pick its own) and returns the secret ONCE.
  2. Writes DEVICE_ID, DEVICE_AUTH_SECRET, PRINTBAR_AUTH_VERSION=2, CLOUD_API_URL into the env
     file atomically with mode 0600 (existing owner/group preserved). Other lines are kept.
  3. Makes one authenticated call (POST /api/device/session) to prove the credential works.

The secret is never printed or logged. Exit codes: 0 ok, 2 pairing refused, 3 secret saved but
authenticated test failed, 4 bad arguments / network / write error.
"""
import argparse
import json
import os
import stat
import sys
import tempfile
import urllib.error
import urllib.request
from typing import Callable, Dict, Tuple
from urllib.parse import urlparse

import auth

DEFAULT_ENV_FILE = "/etc/printbar/printbar.env"

HttpPost = Callable[[str, bytes, Dict[str, str]], Tuple[int, bytes]]


def _http_post(url: str, body: bytes, headers: Dict[str, str]) -> Tuple[int, bytes]:
    req = urllib.request.Request(url, data=body, headers=headers, method="POST")
    try:
        with urllib.request.urlopen(req, timeout=15) as r:
            return r.status, r.read()
    except urllib.error.HTTPError as e:
        return e.code, e.read()


def normalize_server(server: str, allow_insecure: bool = False) -> str:
    server = (server or "").strip().rstrip("/")
    u = urlparse(server)
    if u.scheme not in ("http", "https") or not u.netloc:
        raise ValueError("--server must be a full URL, e.g. https://printbar.example.com")
    local = (u.hostname or "") in ("localhost", "127.0.0.1", "::1")
    if u.scheme == "http" and not local and not allow_insecure:
        raise ValueError("refusing to send a pairing code over plain http (use https, or --allow-insecure for a LAN test)")
    return server


def write_env_file(path: str, updates: Dict[str, str]) -> None:
    """Atomically merge KEY=VALUE pairs into an env file; result is mode 0600, owner preserved."""
    lines = []
    st = None
    if os.path.exists(path):
        st = os.stat(path)
        with open(path, "r", encoding="utf-8") as f:
            lines = f.read().splitlines()
    seen = set()
    out = []
    for line in lines:
        key = line.split("=", 1)[0].strip() if "=" in line and not line.lstrip().startswith("#") else None
        if key in updates:
            if key not in seen:
                out.append(f"{key}={updates[key]}")
                seen.add(key)
            continue  # drop duplicates of an updated key
        out.append(line)
    for k, v in updates.items():
        if k not in seen:
            out.append(f"{k}={v}")
    directory = os.path.dirname(os.path.abspath(path)) or "."
    os.makedirs(directory, exist_ok=True)
    fd, tmp = tempfile.mkstemp(prefix=".env.", dir=directory)  # created 0600
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            f.write("\n".join(out) + "\n")
            f.flush()
            os.fsync(f.fileno())
        os.chmod(tmp, stat.S_IRUSR | stat.S_IWUSR)
        if st is not None and hasattr(os, "geteuid") and os.geteuid() == 0:
            os.chown(tmp, st.st_uid, st.st_gid)
        os.replace(tmp, path)
    except Exception:
        if os.path.exists(tmp):
            os.unlink(tmp)
        raise


def redeem(server: str, code: str, post: HttpPost = _http_post) -> Dict[str, str]:
    status, raw = post(f"{server}/api/device/pair", json.dumps({"code": code}).encode(), {"Content-Type": "application/json"})
    try:
        data = json.loads(raw.decode("utf-8") or "{}")
    except ValueError:
        data = {}
    if status != 200:
        raise PermissionError(f"pairing refused (HTTP {status}): {data.get('error', 'unknown error')}")
    if not data.get("secret") or not data.get("deviceId"):
        raise PermissionError("pairing response was missing the device credential")
    return data


def run_test_call(server: str, device_id: str, secret: str, post: HttpPost = _http_post) -> bool:
    path = "/api/device/session"
    body = b"{}"
    headers = auth.sign_headers(secret, device_id, body, "POST", path, version="2")
    status, _ = post(f"{server}{path}", body, headers)
    return status == 200


def main(argv=None, post: HttpPost = _http_post) -> int:
    ap = argparse.ArgumentParser(description="Pair this Pi with the PrintBar backend.")
    ap.add_argument("--server", required=True)
    ap.add_argument("--code", required=True)
    ap.add_argument("--env-file", default=os.getenv("PRINTBAR_ENV_FILE", DEFAULT_ENV_FILE))
    ap.add_argument("--allow-insecure", action="store_true")
    ap.add_argument("--skip-test", action="store_true")
    a = ap.parse_args(argv)
    try:
        server = normalize_server(a.server, a.allow_insecure)
    except ValueError as e:
        print(f"error: {e}", file=sys.stderr)
        return 4
    try:
        data = redeem(server, a.code, post)
    except PermissionError as e:
        print(f"error: {e}", file=sys.stderr)
        return 2
    except Exception as e:  # network
        print(f"error: could not reach server: {e}", file=sys.stderr)
        return 4
    try:
        write_env_file(
            a.env_file,
            {
                "DEVICE_ID": data["deviceId"],
                "DEVICE_AUTH_SECRET": data["secret"],
                "PRINTBAR_AUTH_VERSION": "2",
                "CLOUD_API_URL": server,
            },
        )
    except Exception as e:
        print(f"error: could not write {a.env_file}: {e}. The code is now used; ask an admin for a new one.", file=sys.stderr)
        return 4
    print(f"paired as {data['deviceId']}; credential saved to {a.env_file} (mode 0600)")
    if a.skip_test:
        return 0
    ok = False
    try:
        ok = run_test_call(server, data["deviceId"], data["secret"], post)
    except Exception:
        ok = False
    if not ok:
        print("warning: credential saved, but the authenticated test call failed; check server DEVICE_KEY_MASTER and clock", file=sys.stderr)
        return 3
    print("authenticated test call OK. Restart printbar-agent to use the new credential.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
