"""
Kiosk hardening tests (static + real bash execution of the scripts; no root, no Chromium, no display).
Run:  cd raspberry-pi-agent/tests && python -m unittest test_lane_a_kiosk
Chromium behaviour itself (policy enforcement, fullscreen, keyboard escapes) is UNVERIFIED here.
"""
import json
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from test_scripts import BASH, AGENT_DIR, _posix  # noqa: E402

POLICY = AGENT_DIR / "packaging" / "chromium-policy-printbar.json"


def read(rel):
    return (AGENT_DIR / rel).read_text(encoding="utf-8")


class PolicyStaticTests(unittest.TestCase):
    def test_template_is_valid_json_with_lockdown_keys(self):
        pol = json.loads(POLICY.read_text(encoding="utf-8"))
        for key in ("URLBlocklist", "URLAllowlist", "DeveloperToolsAvailability", "IncognitoModeAvailability",
                    "BrowserGuestModeEnabled", "BrowserAddPersonEnabled", "DownloadRestrictions",
                    "AllowFileSelectionDialogs", "ExtensionInstallBlocklist", "PrintingEnabled"):
            self.assertIn(key, pol, key)
        self.assertIn("*", pol["URLBlocklist"])
        self.assertEqual(pol["DeveloperToolsAvailability"], 2)
        self.assertEqual(pol["IncognitoModeAvailability"], 1)
        self.assertEqual(pol["DownloadRestrictions"], 3)
        self.assertIn("@KIOSK_ORIGIN@", pol["URLAllowlist"])
        self.assertNotIn("*", pol["URLAllowlist"])
        self.assertNotIn("http://*", pol["URLAllowlist"])

    def test_allowlist_has_no_plain_http_except_via_rendered_origin(self):
        pol = json.loads(POLICY.read_text(encoding="utf-8"))
        for entry in pol["URLAllowlist"]:
            self.assertFalse(entry.startswith("http://"), entry)

    def test_offline_page_is_self_contained(self):
        html = read("packaging/offline.html")
        self.assertNotRegex(html, r"(?i)<script|https?://(?!www\.w3\.org)|src=|href=")

    def test_release_builder_ships_the_new_modules_and_assets(self):
        text = read("release/build-release.sh")
        for name in ("fan_config.py", "gpio_manager.py", "thermal_controller.py", "packaging/offline.html"):
            self.assertIn(name, text)

    def test_every_local_import_of_agent_is_shipped(self):
        import re
        shipped = set(re.search(r"PY_FILES=\(([^)]*)\)", read("release/build-release.sh")).group(1).split())
        mods = set()
        for f in ("agent.py", "thermal_controller.py", "gpio_manager.py", "fan_config.py", "temp_sensors.py"):
            for m in re.finditer(r"(?m)^(?:from|import)\s+([a-z_]+)", read(f)):
                if (AGENT_DIR / f"{m.group(1)}.py").exists():
                    mods.add(f"{m.group(1)}.py")
        self.assertEqual(sorted(mods - shipped), [])

    def test_unit_has_restart_policy_and_maintenance_hooks(self):
        unit = read("printbar-kiosk.service")
        for needle in ("Restart=always", "RestartSec=", "RestartPreventExitStatus=64",
                       "ConditionPathExists=!/etc/printbar/kiosk-maintenance", "ExecStartPre=+"):
            self.assertIn(needle, unit)
        self.assertNotRegex(unit, r"EnvironmentFile=-?/etc/printbar/printbar\.env")

    def test_browser_cache_is_permanent_but_the_profile_is_not(self):
        unit = read("printbar-kiosk.service")
        self.assertIn("CacheDirectory=printbar-kiosk\n", unit)
        self.assertIn("CacheDirectoryMode=0700", unit)
        self.assertIn('PROFILE_DIR="${PB_KIOSK_RUN_DIR:-/run/printbar-kiosk}/profile"', read("start-kiosk.sh"))
        self.assertIn("/var/cache/printbar-kiosk", read("uninstall.sh"))

    def test_maintenance_path_unit_restarts_kiosk_and_is_wired_everywhere(self):
        path_unit = read("printbar-kiosk-maintenance.path")
        self.assertIn("PathChanged=/etc/printbar/kiosk-maintenance", path_unit)
        self.assertIn("Unit=printbar-kiosk.service", path_unit)
        self.assertIn("[Install]", path_unit)
        # the flag the unit watches is the one the kiosk unit and script use
        self.assertIn("ConditionPathExists=!/etc/printbar/kiosk-maintenance", read("printbar-kiosk.service"))
        self.assertIn("/etc/printbar/kiosk-maintenance", read("start-kiosk.sh"))
        self.assertIn("printbar-kiosk-maintenance.path", read("install.sh"))
        self.assertIn("enable --now printbar-kiosk-maintenance.path", read("install.sh"))
        self.assertIn("printbar-kiosk-maintenance.path", read("upgrade.sh"))
        un = read("uninstall.sh")
        self.assertIn("disable printbar-kiosk-maintenance.path", un)
        self.assertIn('rm -f "${PB_SYSTEMD_DIR}/printbar-kiosk-maintenance.path"', un)

    def test_release_builder_ships_every_unit_file(self):
        import re
        text = read("release/build-release.sh")
        data = re.search(r"DATA_FILES=\(([^)]*)\)", text).group(1).split()
        units = sorted(p.name for p in AGENT_DIR.iterdir() if p.suffix in (".service", ".path", ".timer", ".socket"))
        self.assertIn("printbar-kiosk-maintenance.path", units)
        self.assertEqual([u for u in units if u not in data], [])

    def test_chromium_flags_present(self):
        s = read("start-kiosk.sh")
        for flag in ("--kiosk", "--disable-pinch", "--overscroll-history-navigation=0",
                     "--force-device-scale-factor=1", "--window-size=1280,800", "--noerrdialogs"):
            self.assertIn(flag, s)
        code = "\n".join(l for l in s.splitlines() if not l.lstrip().startswith("#"))
        self.assertNotIn("--no-sandbox", code)


@unittest.skipUnless(BASH, "no POSIX bash available")
class KioskScriptBehaviour(unittest.TestCase):
    def setUp(self):
        self.td = tempfile.TemporaryDirectory(prefix="pbk-")
        self.tmp = Path(self.td.name)
        self.addCleanup(self.td.cleanup)

    def _run(self, script, env_extra, args=()):
        env = dict(os.environ)
        env.update(env_extra)
        return subprocess.run([BASH, _posix(AGENT_DIR / script), *args], capture_output=True, text=True, env=env, timeout=60)

    def test_maintenance_flag_exits_64_without_starting_anything(self):
        flag = self.tmp / "maint"
        flag.write_text("x")
        r = self._run("start-kiosk.sh", {"PB_KIOSK_MAINTENANCE_FLAG": _posix(flag),
                                         "PB_KIOSK_RUN_DIR": _posix(self.tmp / "run")})
        self.assertEqual(r.returncode, 64, r.stdout + r.stderr)
        self.assertIn("maintenance", r.stderr)

    def test_missing_url_selects_offline_page_not_a_hard_failure_before_display_check(self):
        page = self.tmp / "offline.html"
        page.write_text("<html></html>")
        r = self._run("start-kiosk.sh", {
            "PB_KIOSK_MAINTENANCE_FLAG": _posix(self.tmp / "no-such-flag"),
            "PB_KIOSK_RUN_DIR": _posix(self.tmp / "run"),
            "PB_KIOSK_OFFLINE_PAGE": _posix(page),
            "KIOSK_WAIT_DISPLAY_SECONDS": "0",
            "XDG_RUNTIME_DIR": _posix(self.tmp / "xdg"),
            "DISPLAY": "",
        })
        # No display in the test environment: it must reach the display check (exit 1) AFTER choosing offline mode.
        self.assertIn("Showing the offline page", r.stderr)
        self.assertEqual(r.returncode, 1, r.stdout + r.stderr)

    def _chromium_args(self, cache_dir):
        """Start online with a fake Chromium that prints its arguments."""
        fake, run = self.tmp / "fakebin", self.tmp / "run"
        fake.mkdir()
        run.mkdir()
        (run / "url").write_text("https://x.invalid/launch\n")
        for name in ("chromium-browser", "chromium", "google-chrome"):
            (fake / name).write_text("#!/usr/bin/env bash\nprintf '%s\\n' \"$@\"\n", newline="\n")
            (fake / name).chmod(0o755)
        env = dict(os.environ, PB_KIOSK_MAINTENANCE_FLAG=_posix(self.tmp / "none"), PB_KIOSK_RUN_DIR=_posix(run),
                   XDG_RUNTIME_DIR=_posix(self.tmp / "xdg"), DISPLAY=":0", CACHE_DIRECTORY=_posix(cache_dir))
        cmd = f"export PATH='{_posix(fake)}':\"$PATH\"; exec bash '{_posix(AGENT_DIR / 'start-kiosk.sh')}'"
        r = subprocess.run([BASH, "-c", cmd], capture_output=True, text=True, env=env, timeout=60)
        self.assertEqual(r.returncode, 0, r.stderr)
        return r.stdout.splitlines(), r.stderr

    def test_browser_cache_goes_to_the_systemd_cache_directory(self):
        cache = self.tmp / "cache"
        cache.mkdir()
        args, _ = self._chromium_args(cache)
        self.assertIn(f"--disk-cache-dir={_posix(cache)}", args)
        self.assertTrue(any(a.startswith("--disk-cache-size=") for a in args))
        self.assertEqual(args[-1], "https://x.invalid/launch")

    def test_missing_cache_directory_still_starts_the_browser(self):
        args, err = self._chromium_args(self.tmp / "absent")
        self.assertFalse(any(a.startswith("--disk-cache") for a in args))
        self.assertIn("no permanent browser cache", err)
        self.assertEqual(args[-1], "https://x.invalid/launch")

    # -- offline mode with a fake Chromium / curl on PATH (no real browser, no network) -------------------------
    def _offline_run(self, curl_ok_after=None, probe=True, extra_env=None, url_after=None):
        """Run start-kiosk.sh offline with fakes. Returns (rc, stderr, chromium_start_count, chromium_alive_after)."""
        import time
        fake = self.tmp / "fakebin"
        fake.mkdir()
        run = self.tmp / "run"
        run.mkdir()
        page = self.tmp / "offline.html"
        page.write_text("<html></html>")
        log = self.tmp / "chromium.log"
        pidf = self.tmp / "chromium.pid"
        # start-kiosk.sh prefers chromium-browser, then chromium, then google-chrome; CI runners ship a real
        # browser under one of these names, so every candidate must be shadowed by the fake.
        for name in ("chromium-browser", "chromium", "google-chrome"):
            (fake / name).write_text(
                f"#!/usr/bin/env bash\necho start >> '{_posix(log)}'\necho $$ > '{_posix(pidf)}'\nexec sleep 300\n", newline="\n")
        counter = self.tmp / "curl.count"
        after = -1 if curl_ok_after is None else curl_ok_after
        (fake / "curl").write_text(
            f"#!/usr/bin/env bash\nn=$(cat '{_posix(counter)}' 2>/dev/null || echo 0); n=$((n+1)); echo $n > '{_posix(counter)}'\n"
            f"[ {after} -ge 0 ] && [ $n -ge {after} ] && exit 0\nexit 22\n", newline="\n")
        if probe:
            (run / "probe-url").write_text("https://backend.invalid/api/health\n")
        env = {
            "PB_KIOSK_MAINTENANCE_FLAG": _posix(self.tmp / "none"),
            "PB_KIOSK_RUN_DIR": _posix(run),
            "PB_KIOSK_OFFLINE_PAGE": _posix(page),
            "KIOSK_WAIT_DISPLAY_SECONDS": "5",
            "XDG_RUNTIME_DIR": _posix(self.tmp / "xdg"),
            "DISPLAY": ":0",
            "KIOSK_OFFLINE_POLL_SECONDS": "1",
        }
        env.update(extra_env or {})
        wrapper = f"export PATH='{_posix(fake)}':\"$PATH\"; chmod +x '{_posix(fake)}'/*; exec bash '{_posix(AGENT_DIR / 'start-kiosk.sh')}'"
        full = dict(os.environ)
        full.update(env)
        if url_after:
            import threading
            threading.Timer(url_after, lambda: (run / "url").write_text("https://x.invalid/launch\n")).start()
        r = subprocess.run([BASH, "-c", wrapper], capture_output=True, text=True, env=full, timeout=60)
        starts = len(log.read_text().split()) if log.exists() else 0
        alive = False
        if pidf.exists():
            time.sleep(0.5)
            alive = subprocess.run([BASH, "-c", f"kill -0 $(cat '{_posix(pidf)}') 2>/dev/null"]).returncode == 0
            if alive:
                subprocess.run([BASH, "-c", f"kill $(cat '{_posix(pidf)}') 2>/dev/null"])
        return r.returncode, r.stderr, starts, alive

    def test_offline_keeps_chromium_up_and_leaves_when_backend_returns(self):
        import time
        t0 = time.time()
        rc, err, starts, alive = self._offline_run(curl_ok_after=3, extra_env={"KIOSK_OFFLINE_MAX_SECONDS": "30"})
        elapsed = time.time() - t0
        self.assertEqual(rc, 1, err)
        self.assertIn("backend reachable again", err)
        self.assertEqual(starts, 1)                       # ONE Chromium for the whole outage, not one per retry
        self.assertFalse(alive)                           # and it is cleaned up when the script leaves
        self.assertLess(elapsed, 25)

    def test_offline_poll_is_bounded_when_backend_never_returns(self):
        rc, err, starts, alive = self._offline_run(curl_ok_after=None, extra_env={"KIOSK_OFFLINE_MAX_SECONDS": "3"})
        self.assertEqual(rc, 1, err)
        self.assertNotIn("backend reachable again", err)
        self.assertEqual(starts, 1)
        self.assertFalse(alive)

    def test_offline_without_probe_falls_back_to_the_retry_window(self):
        rc, err, starts, alive = self._offline_run(probe=False, extra_env={"KIOSK_OFFLINE_RETRY_SECONDS": "2"})
        self.assertEqual(rc, 1, err)
        self.assertEqual(starts, 1)
        self.assertFalse(alive)

    def test_offline_leaves_when_a_launch_url_appears(self):
        rc, err, starts, alive = self._offline_run(curl_ok_after=None, url_after=1.5,
                                                   extra_env={"KIOSK_OFFLINE_MAX_SECONDS": "30"})
        self.assertEqual(rc, 1, err)
        self.assertIn("launch URL appeared", err)
        self.assertFalse(alive)

    def test_mint_writes_probe_url_from_cloud_api_url(self):
        envf = self.tmp / "printbar.env"
        envf.write_text("CLOUD_API_URL=https://print.example.org/\nDEVICE_ID=X\nDEVICE_AUTH_SECRET=s\n")
        kenv = self.tmp / "kiosk.env"
        kenv.write_text("KIOSK_USER=nobody\n")
        run = self.tmp / "run"
        self._run("mint-kiosk-url.sh", {"PB_ENV_FILE": _posix(envf), "PB_KIOSK_ENV_FILE": _posix(kenv),
                                        "PB_KIOSK_RUN_DIR": _posix(run), "KIOSK_USER": "nobody"})
        self.assertEqual((run / "probe-url").read_text().strip(), "https://print.example.org/api/health")

    def test_missing_url_and_missing_offline_page_fails_clearly(self):
        r = self._run("start-kiosk.sh", {
            "PB_KIOSK_MAINTENANCE_FLAG": _posix(self.tmp / "none"),
            "PB_KIOSK_RUN_DIR": _posix(self.tmp / "run"),
            "PB_KIOSK_OFFLINE_PAGE": _posix(self.tmp / "absent.html"),
        })
        self.assertEqual(r.returncode, 1)
        self.assertIn("offline page", r.stderr)

    def test_non_http_launch_url_is_refused(self):
        run = self.tmp / "run"
        run.mkdir()
        (run / "url").write_text("javascript:alert(1)\n")
        r = self._run("start-kiosk.sh", {"PB_KIOSK_MAINTENANCE_FLAG": _posix(self.tmp / "none"),
                                         "PB_KIOSK_RUN_DIR": _posix(run)})
        self.assertEqual(r.returncode, 1)
        self.assertIn("not http(s)", r.stderr)
        self.assertFalse((run / "url").exists())      # token file removed even when refused

    def _render_policy(self, server_url, extra=""):
        """Run the real install_chromium_policy() from install.sh with `install` redirected into a temp root."""
        root = self.tmp / "root"
        root.mkdir(exist_ok=True)
        func = subprocess.run(
            [BASH, "-c", f"sed 's/\\r$//' '{_posix(AGENT_DIR / 'install.sh')}' | sed -n '/^install_chromium_policy() {{/,/^}}/p'"],
            capture_output=True, text=True).stdout
        self.assertIn("install_chromium_policy", func)
        harness = f"""
set -euo pipefail
ROOT='{_posix(root)}'
SELF_DIR='{_posix(AGENT_DIR)}'
PB_CURRENT=/nonexistent
PB_ENV_FILE=/nonexistent
SERVER_URL='{server_url}'
PB_KIOSK_EXTRA_ORIGINS='{extra}'
warn() {{ echo "WARN: $*" >&2; }}
env_get() {{ echo ""; }}
install() {{
  if [[ "$1" == "-d" ]]; then return 0; fi
  local n=$#; local args=("$@"); local dest="${{args[$((n-1))]}}" src="${{args[$((n-2))]}}"
  mkdir -p "$ROOT$(dirname "$dest")"; cp "$src" "$ROOT$dest"
}}
{func}
install_chromium_policy
"""
        r = subprocess.run([BASH, "-c", harness], capture_output=True, text=True)
        return r, root / "etc" / "chromium" / "policies" / "managed" / "printbar.json"

    def test_installer_renders_allowlist_from_cloud_url(self):
        r, out = self._render_policy("https://print.example.org:8443/some/path")
        self.assertEqual(r.returncode, 0, r.stderr)
        pol = json.loads(out.read_text(encoding="utf-8"))
        self.assertIn("https://print.example.org:8443", pol["URLAllowlist"])
        self.assertNotIn("@KIOSK_ORIGIN@", out.read_text(encoding="utf-8"))
        self.assertNotIn("@KIOSK_EXTRA_ORIGINS@", out.read_text(encoding="utf-8"))
        self.assertIn("*", pol["URLBlocklist"])

    def test_installer_extra_origins_validated(self):
        r, out = self._render_policy("https://print.example.org", "https://a.example.org http://bad.example.org https://b.example.org:444")
        self.assertEqual(r.returncode, 0, r.stderr)
        pol = json.loads(out.read_text(encoding="utf-8"))
        self.assertIn("https://a.example.org", pol["URLAllowlist"])
        self.assertIn("https://b.example.org:444", pol["URLAllowlist"])
        self.assertNotIn("http://bad.example.org", pol["URLAllowlist"])
        self.assertIn("ignoring malformed", r.stderr)

    def test_installer_without_url_fails_closed(self):
        r, out = self._render_policy("")
        self.assertEqual(r.returncode, 0, r.stderr)
        pol = json.loads(out.read_text(encoding="utf-8"))
        self.assertTrue(all(not e.startswith("http://") for e in pol["URLAllowlist"]))
        self.assertIn("will block EVERY site", r.stderr)

    def test_mint_failure_is_not_fatal_for_the_unit(self):
        # No env file -> the script's own pre-checks fail first (still exit 1). With an env file but a failing
        # python the mint step must exit 0 and leave no URL file.
        envf = self.tmp / "printbar.env"
        envf.write_text("CLOUD_API_URL=http://127.0.0.1:9\nDEVICE_ID=X\nDEVICE_AUTH_SECRET=s\nPRINTBAR_AUTH_VERSION=2\n")
        kenv = self.tmp / "kiosk.env"
        kenv.write_text("KIOSK_USER=nobody\n")
        run = self.tmp / "run"
        r = self._run("mint-kiosk-url.sh", {"PB_ENV_FILE": _posix(envf), "PB_KIOSK_ENV_FILE": _posix(kenv),
                                            "PB_KIOSK_RUN_DIR": _posix(run), "KIOSK_USER": "nobody"})
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        self.assertIn("offline page will be shown", r.stderr)
        self.assertFalse((run / "url").exists())


if __name__ == "__main__":
    unittest.main()
