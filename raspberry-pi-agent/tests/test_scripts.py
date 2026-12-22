"""
Static and behavioural tests for the Pi shell scripts (no root, no systemd, no hardware needed).
Runs the real scripts with bash. Hardware/systemd behaviour is UNVERIFIED here (see README checklist).
Skipped automatically when no POSIX bash is available.
"""
import os
import re
import shutil
import subprocess
import tempfile
import unittest
from pathlib import Path

AGENT_DIR = Path(__file__).resolve().parent.parent


def _find_bash():
    candidates = [
        r"C:\Program Files\Git\bin\bash.exe",
        r"C:\Program Files\Git\usr\bin\bash.exe",
        shutil.which("bash"),
    ]
    for c in candidates:
        if not c or not os.path.exists(c):
            continue
        if "system32" in c.lower():  # WSL launcher: path semantics differ
            continue
        try:
            r = subprocess.run([c, "-c", "echo ok && command -v sha256sum tar gzip"],
                               capture_output=True, text=True, timeout=20)
            if r.returncode == 0 and "ok" in r.stdout:
                return c
        except Exception:
            continue
    return None


BASH = _find_bash()
SCRIPTS = ["install.sh", "upgrade.sh", "uninstall.sh", "doctor.sh", "configure-printers.sh",
           "mint-kiosk-url.sh", "start-kiosk.sh", "setup.sh", "lib/common.sh", "bin/printbar",
           "release/build-release.sh"]


def _posix(p):
    p = str(p).replace("\\", "/")
    m = re.match(r"^([A-Za-z]):/(.*)$", p)
    return f"/{m.group(1).lower()}/{m.group(2)}" if m and os.name == "nt" else p


def run(args, env_extra=None, timeout=120):
    env = dict(os.environ)
    for k in ("PRINTBAR_RELEASE_BASE_URL", "PRINTBAR_ALLOW_INSECURE_UPDATE"):
        env.pop(k, None)
    env.update(env_extra or {})
    return subprocess.run([BASH] + [str(a) for a in args], capture_output=True, text=True,
                          env=env, timeout=timeout)


class TestStatic(unittest.TestCase):
    def test_no_crlf_after_build_gate(self):
        # Checked-out CRLF is tolerated (.gitattributes forces LF); the release builder strips it.
        # Here: the builder output must be LF, covered in TestRelease.
        self.assertTrue((AGENT_DIR / ".gitattributes").exists())

    def test_no_real_looking_defaults_or_secrets(self):
        bad = re.compile(r"railway\.app|openssl rand|change-this-in-production|printbarproduction", re.I)
        for rel in SCRIPTS + [".env.example", "README.md", "requirements.txt",
                              "printbar-agent.service", "printbar-kiosk.service"]:
            p = AGENT_DIR / rel
            if not p.exists():
                continue
            text = p.read_text(encoding="utf-8", errors="replace")
            for line in text.splitlines():
                if bad.search(line) and not line.lstrip().startswith(("#", "//")):
                    self.fail(f"{rel}: forbidden default/secret generator: {line.strip()}")

    def test_installer_never_invents_a_secret(self):
        text = (AGENT_DIR / "install.sh").read_text(encoding="utf-8")
        self.assertNotRegex(text, r"DEVICE_AUTH_SECRET\s*=\s*\S")
        self.assertIn("pair.py", text)
        self.assertIn("PRINTBAR_PAIRING_CODE", text)
        self.assertIn("--pairing-code", text)

    def test_env_example_has_no_secret_values(self):
        for line in (AGENT_DIR / ".env.example").read_text(encoding="utf-8").splitlines():
            if line.startswith("DEVICE_AUTH_SECRET="):
                self.assertEqual(line.strip(), "DEVICE_AUTH_SECRET=")

    def test_units_are_templates_and_hardened(self):
        agent = (AGENT_DIR / "printbar-agent.service").read_text(encoding="utf-8")
        for needle in ("Type=notify", "WatchdogSec=", "NoNewPrivileges=yes", "Restart=always",
                       "@AGENT_DIR@", "TimeoutStopSec="):
            self.assertIn(needle, agent)
        self.assertFalse([l for l in agent.splitlines() if "sudo" in l and not l.startswith("#")])
        kiosk = (AGENT_DIR / "printbar-kiosk.service").read_text(encoding="utf-8")
        self.assertIn("ExecStartPre=+", kiosk)
        self.assertIn("Restart=always", kiosk)
        # The kiosk unit must not read the secrets file.
        self.assertNotRegex(kiosk, r"EnvironmentFile=-?/etc/printbar/printbar\.env")

    def test_single_version_source(self):
        v = (AGENT_DIR / "VERSION").read_text().strip()
        self.assertRegex(v, r"^\d+\.\d+\.\d+$")
        import sys
        sys.path.insert(0, str(AGENT_DIR))
        import version
        self.assertEqual(version.get_version(), v)

    def test_requirements_split(self):
        runtime = (AGENT_DIR / "requirements.txt").read_text()
        self.assertIn("pycups", runtime)
        self.assertNotRegex(runtime, r"(?m)^pytest")
        self.assertRegex((AGENT_DIR / "requirements-dev.txt").read_text(), r"pytest")

    def test_chromium_policy_is_valid_json(self):
        import json
        pol = json.loads((AGENT_DIR / "packaging" / "chromium-policy-printbar.json").read_text())
        self.assertEqual(pol["DeveloperToolsAvailability"], 2)


@unittest.skipUnless(BASH, "no POSIX bash available")
class TestSyntax(unittest.TestCase):
    def test_bash_n_all_scripts(self):
        for rel in SCRIPTS:
            p = AGENT_DIR / rel
            if not p.exists():
                continue
            # tolerate CRLF checkouts by stripping CR through a pipe, as the release builder does
            r = subprocess.run([BASH, "-c", f"sed 's/\\r$//' '{_posix(p)}' | bash -n"],
                               capture_output=True, text=True)
            self.assertEqual(r.returncode, 0, f"{rel}: {r.stderr}")


@unittest.skipUnless(BASH, "no POSIX bash available")
class TestUpgradeSafety(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.tmp = Path(tempfile.mkdtemp(prefix="pbtest-"))
        cls.out = cls.tmp / "out"
        r = run([_posix(AGENT_DIR / "release" / "build-release.sh"), "--out", _posix(cls.out)])
        assert r.returncode == 0, r.stdout + r.stderr
        cls.version = (AGENT_DIR / "VERSION").read_text().strip()
        cls.tarball = cls.out / f"printbar-pi-{cls.version}.tar.gz"
        cls.sums = cls.out / "SHA256SUMS"
        # the copy of the scripts under test: run from a CRLF-free staging copy
        cls.stage = cls.tmp / "stage"
        cls.stage.mkdir()
        r = subprocess.run([BASH, "-c", f"tar -xzf '{_posix(cls.tarball)}' -C '{_posix(cls.stage)}' --strip-components=1"],
                           capture_output=True, text=True)
        assert r.returncode == 0, r.stderr
        cls.upgrade = _posix(cls.stage / "upgrade.sh")

    @classmethod
    def tearDownClass(cls):
        shutil.rmtree(cls.tmp, ignore_errors=True)

    def _env(self):
        return {"PB_UPDATE_ENV_FILE": _posix(self.tmp / "no-update.env"),
                "PB_PREFIX": _posix(self.tmp / "opt"), "TMPDIR": _posix(self.tmp)}

    def test_refuses_without_release_url(self):
        r = run([self.upgrade], self._env())
        self.assertEqual(r.returncode, 2, r.stdout + r.stderr)
        self.assertIn("PRINTBAR_RELEASE_BASE_URL", r.stdout + r.stderr)
        self.assertIn("no default", (r.stdout + r.stderr).lower())

    def test_refuses_plain_http_release_url(self):
        r = run([self.upgrade, "--base-url", "http://example.invalid/releases", "--check"], self._env())
        self.assertNotEqual(r.returncode, 0)
        self.assertIn("http", (r.stdout + r.stderr).lower())

    def test_release_verifies_and_is_lf_only(self):
        r = run([self.upgrade, "--local-tarball", _posix(self.tarball), "--verify-only"], self._env())
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        self.assertIn("SHA-256 verified", r.stdout)
        for f in (self.stage / "install.sh", self.stage / "upgrade.sh", self.stage / "bin" / "printbar"):
            self.assertNotIn(b"\r", f.read_bytes(), f"{f.name} has CR")

    def test_sha_mismatch_in_sums_file_fails(self):
        bad = self.tmp / "bad"
        bad.mkdir()
        shutil.copy(self.tarball, bad / self.tarball.name)
        (bad / "SHA256SUMS").write_text("0" * 64 + f"  {self.tarball.name}\n")
        r = run([self.upgrade, "--local-tarball", _posix(bad / self.tarball.name), "--verify-only"], self._env())
        self.assertNotEqual(r.returncode, 0)
        self.assertIn("verification FAILED", r.stdout + r.stderr)

    def test_tampered_tarball_fails(self):
        bad = self.tmp / "tamper"
        bad.mkdir()
        t = bad / self.tarball.name
        shutil.copy(self.tarball, t)
        shutil.copy(self.sums, bad / "SHA256SUMS")
        with open(t, "ab") as fh:
            fh.write(b"\x00tampered")
        r = run([self.upgrade, "--local-tarball", _posix(t), "--verify-only"], self._env())
        self.assertNotEqual(r.returncode, 0)
        self.assertIn("verification FAILED", r.stdout + r.stderr)

    def test_wrong_pinned_sha_fails_and_missing_sums_refused(self):
        r = run([self.upgrade, "--local-tarball", _posix(self.tarball), "--sha256", "a" * 64, "--verify-only"], self._env())
        self.assertNotEqual(r.returncode, 0)
        lone = self.tmp / "lone"
        lone.mkdir()
        shutil.copy(self.tarball, lone / self.tarball.name)
        r = run([self.upgrade, "--local-tarball", _posix(lone / self.tarball.name), "--verify-only"], self._env())
        self.assertNotEqual(r.returncode, 0)
        self.assertIn("never installed", (r.stdout + r.stderr))

    def test_unsafe_archive_paths_rejected(self):
        evil = self.tmp / "evil"
        (evil / "src").mkdir(parents=True)
        (evil / "src" / "x").write_text("x")
        name = f"printbar-pi-9.9.9.tar.gz"
        r = subprocess.run([BASH, "-c",
                            f"cd '{_posix(evil / 'src')}' && tar -czf '{_posix(evil / name)}' --transform='s,^,../,' x"],
                           capture_output=True, text=True)
        if r.returncode != 0:
            self.skipTest("tar --transform unavailable")
        sums = subprocess.run([BASH, "-c", f"cd '{_posix(evil)}' && sha256sum {name}"], capture_output=True, text=True).stdout
        (evil / "SHA256SUMS").write_text(sums)
        r = run([self.upgrade, "--local-tarball", _posix(evil / name), "--verify-only", "--version", "9.9.9"], self._env())
        self.assertNotEqual(r.returncode, 0)
        self.assertIn("refusing to extract", r.stdout + r.stderr)

    def test_sha256_helper_functions(self):
        lib = _posix(AGENT_DIR / "lib" / "common.sh")
        t = self.tmp / "h.txt"
        t.write_text("hello\n")
        good = subprocess.run([BASH, "-c", f"sha256sum '{_posix(t)}' | awk '{{print $1\"  h.txt\"}}'"],
                              capture_output=True, text=True).stdout
        sums = self.tmp / "h.sums"
        sums.write_text(good)
        cmd = f"source <(sed 's/\\r$//' '{lib}'); verify_sha256 '{_posix(t)}' '{_posix(sums)}' h.txt"
        self.assertEqual(subprocess.run([BASH, "-c", cmd], capture_output=True).returncode, 0)
        sums.write_text("f" * 64 + "  h.txt\n")
        self.assertNotEqual(subprocess.run([BASH, "-c", cmd], capture_output=True).returncode, 0)
        sums.write_text("")
        self.assertNotEqual(subprocess.run([BASH, "-c", cmd], capture_output=True).returncode, 0)

    def test_installer_requires_pairing_code_before_changing_anything(self):
        # Non-root: require_root fires first, so only assert the contract text exists in the script.
        text = (AGENT_DIR / "install.sh").read_text(encoding="utf-8")
        self.assertLess(text.index("No pairing code"), text.index("apt-get update"))
        self.assertLess(text.index("No backend URL"), text.index("apt-get update"))


class TestOneWireSetup(unittest.TestCase):
    """install.sh configure_onewire(): run the real function against a temporary config.txt."""

    def _run(self, cfg_text, env_text=""):
        d = Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, d, True)
        cfg = d / "config.txt"
        cfg.write_text(cfg_text)
        envf = d / "printbar.env"
        envf.write_text(env_text)
        text = (AGENT_DIR / "install.sh").read_text(encoding="utf-8")
        fn = re.search(r"(?ms)^configure_onewire\(\) \{.*?^\}\n", text).group(0)
        script = (
            f'source "{_posix(AGENT_DIR / "lib" / "common.sh")}"\n'
            f'PB_ENV_FILE="{_posix(envf)}"; PB_BOOT_CONFIG="{_posix(cfg)}"; ONEWIRE_REBOOT=0\n'
            + fn + 'configure_onewire\necho "REBOOT=${ONEWIRE_REBOOT}"\n'
        )
        r = subprocess.run([BASH, "-c", script], capture_output=True, text=True, timeout=30)
        self.assertEqual(r.returncode, 0, r.stderr)
        return cfg.read_text(), r.stdout + r.stderr, sorted(p.name for p in d.iterdir())

    @unittest.skipUnless(BASH, "bash not available")
    def test_enables_overlay_once_with_backup(self):
        out_cfg, log, files = self._run("[pi5]\nfoo=1\n")
        self.assertIn("[all]\n", out_cfg)
        self.assertTrue(out_cfg.rstrip().endswith("dtoverlay=w1-gpio,gpiopin=4"))
        self.assertIn("REBOOT=1", log)
        self.assertTrue(any(f.startswith("config.txt.printbar-bak.") for f in files))
        # idempotent: an existing overlay is left alone
        out2, log2, _ = self._run(out_cfg)
        self.assertEqual(out2, out_cfg)
        self.assertIn("REBOOT=0", log2)

    @unittest.skipUnless(BASH, "bash not available")
    def test_cpu_source_leaves_config_untouched(self):
        out_cfg, log, _ = self._run("x=1\n", "FAN_TEMP_SOURCE=cpu\n")
        self.assertEqual(out_cfg, "x=1\n")
        self.assertIn("REBOOT=0", log)

    @unittest.skipUnless(BASH, "bash not available")
    def test_switching_sensors_swaps_the_gpio4_overlay_and_back(self):
        w1_cfg, _, _ = self._run("[pi5]\nfoo=1\n")
        dht_cfg, log, files = self._run(w1_cfg, "FAN_TEMP_SOURCE=dht11\n")
        active = [ln for ln in dht_cfg.splitlines() if ln.startswith("dtoverlay=")]
        self.assertEqual(active, ["dtoverlay=dht11,gpiopin=4"])
        self.assertIn("REBOOT=1", log)
        self.assertTrue(any(f.startswith("config.txt.printbar-bak.") for f in files))
        again, log2, _ = self._run(dht_cfg, "FAN_TEMP_SOURCE=dht11\n")
        self.assertEqual(again, dht_cfg)
        self.assertIn("REBOOT=0", log2)
        back, _, _ = self._run(dht_cfg, "FAN_TEMP_SOURCE=ds18b20\n")
        self.assertEqual([ln for ln in back.splitlines() if ln.startswith("dtoverlay=")], ["dtoverlay=w1-gpio,gpiopin=4"])

    @unittest.skipUnless(BASH, "bash not available")
    def test_other_overlays_and_pins_are_left_alone(self):
        src = "dtoverlay=vc4-kms-v3d\ndtoverlay=w1-gpio,gpiopin=22\ndtoverlay=w1-gpio-pullup,gpiopin=4\n"
        out_cfg, _, _ = self._run(src, "FAN_TEMP_SOURCE=dht11\n")
        self.assertTrue(out_cfg.startswith(src))
        self.assertTrue(out_cfg.rstrip().endswith("dtoverlay=dht11,gpiopin=4"))


if __name__ == "__main__":
    unittest.main()
