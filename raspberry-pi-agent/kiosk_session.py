#!/usr/bin/env python3
"""
Mint a one-time kiosk launch URL for Chromium.

    python kiosk_session.py [--env-file /etc/printbar/printbar.env] [--out /run/printbar/kiosk-url]

Signs POST /api/device/session with the per-device secret (v2) and prints
    <CLOUD_API_URL>/kiosk/enter?token=<one-time token, valid ~60 s, single use>
Chromium opens that URL once; the server swaps the token for an HttpOnly, SameSite=Strict cookie
(12 h sliding, revocable). The device secret stays in this process and never reaches the browser.
Run this as the user that can read the env file (the printbar agent user), not as the browser user.
Exit codes: 0 ok, 1 mint failed, 4 bad configuration.
"""
import argparse
import json
import os
import sys
import urllib.error
import urllib.request
from typing import Callable, Dict, Optional, Tuple

import auth

HttpPost = Callable[[str, bytes, Dict[str, str]], Tuple[int, bytes]]


def _http_post(url: str, body: bytes, headers: Dict[str, str]) -> Tuple[int, bytes]:
    req = urllib.request.Request(url, data=body, headers=headers, method="POST")
    try:
        with urllib.request.urlopen(req, timeout=15) as r:
            return r.status, r.read()
    except urllib.error.HTTPError as e:
        return e.code, e.read()


def load_env_file(path: str, env: Dict[str, str]) -> None:
    """Fill keys missing from env using KEY=VALUE lines (process env wins)."""
    try:
        with open(path, "r", encoding="utf-8") as f:
            for line in f:
                line = line.strip()
                if not line or line.startswith("#") or "=" not in line:
                    continue
                k, v = line.split("=", 1)
                env.setdefault(k.strip(), v.strip().strip('"').strip("'"))
    except (FileNotFoundError, PermissionError):
        pass


def mint_launch_url(env: Dict[str, str], post: HttpPost = _http_post) -> str:
    server = (env.get("CLOUD_API_URL") or "").rstrip("/")
    device_id = env.get("DEVICE_ID") or ""
    secret = env.get("DEVICE_AUTH_SECRET") or ""
    if not (server and device_id and secret):
        raise ValueError("CLOUD_API_URL, DEVICE_ID and DEVICE_AUTH_SECRET must be set (run pair.py first)")
    if env.get("PRINTBAR_AUTH_VERSION", "1") != "2":
        raise ValueError("this device is not paired with a per-device credential (PRINTBAR_AUTH_VERSION=2 missing)")
    path = "/api/device/session"
    body = b"{}"
    headers = auth.sign_headers(secret, device_id, body, "POST", path, version="2")
    status, raw = post(f"{server}{path}", body, headers)
    if status != 200:
        raise RuntimeError(f"session mint refused (HTTP {status})")
    data = json.loads(raw.decode("utf-8"))
    token_path = data.get("path")
    if not token_path or not token_path.startswith("/kiosk/enter?token="):
        raise RuntimeError("unexpected session response")
    return f"{server}{token_path}"


def write_private(path: str, text: str, mode: int = 0o600) -> None:
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, mode)
    try:
        os.write(fd, (text + "\n").encode("utf-8"))
    finally:
        os.close(fd)
    os.chmod(path, mode)


def main(argv=None, post: HttpPost = _http_post, environ: Optional[Dict[str, str]] = None) -> int:
    ap = argparse.ArgumentParser(description="Mint a one-time PrintBar kiosk launch URL.")
    ap.add_argument("--env-file", default=os.getenv("PRINTBAR_ENV_FILE", "/etc/printbar/printbar.env"))
    ap.add_argument("--out", help="write the URL to this file (default mode 0600) instead of stdout")
    ap.add_argument("--mode", default="600", help="octal file mode for --out, e.g. 640 when the browser user shares a group")
    a = ap.parse_args(argv)
    env = dict(os.environ if environ is None else environ)
    load_env_file(a.env_file, env)
    try:
        url = mint_launch_url(env, post)
    except ValueError as e:
        print(f"error: {e}", file=sys.stderr)
        return 4
    except Exception as e:
        print(f"error: {e}", file=sys.stderr)
        return 1
    if a.out:
        write_private(a.out, url, int(a.mode, 8))
    else:
        print(url)
    return 0


if __name__ == "__main__":
    sys.exit(main())
