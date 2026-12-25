"""
Kiosk screen session (kiosk-screen.sh, packaging/kiosk-session): the PrintBar-only screen that replaces the Pi desktop.
Runs the real scripts against a temporary root with fake labwc/systemctl. No display is used here.
"""
import os
import struct
import subprocess
import sys
import tempfile
import unittest
import xml.etree.ElementTree as ET
from pathlib import Path

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from test_scripts import BASH, AGENT_DIR, _posix  # noqa: E402

SESSION = AGENT_DIR / "packaging" / "kiosk-session"
LIGHTDM = "[LightDM]\n[Seat:*]\n#autologin-session=\nautologin-user=prem\nautologin-session=rpd-labwc\n[XDMCPServer]\n"


@unittest.skipUnless(BASH and os.name == "posix", "needs a POSIX system")
class KioskScreen(unittest.TestCase):
    def setUp(self):
        td = tempfile.TemporaryDirectory(prefix="pbs-")
        self.addCleanup(td.cleanup)
        self.root = Path(td.name) / "root"
        self.bin = Path(td.name) / "bin"
        self.calls = Path(td.name) / "calls"
        for d in ("etc/lightdm", "etc/printbar", "usr/share/wayland-sessions", "home/.config/labwc"):
            (self.root / d).mkdir(parents=True)
        self.bin.mkdir()
        self.conf = self.root / "etc/lightdm/lightdm.conf"
        self.conf.write_text(LIGHTDM)
        (self.root / "usr/share/wayland-sessions/rpd-labwc.desktop").write_text("[Desktop Entry]\nExec=labwc-pi\n")
        self.fake("labwc", "exit 1")
        self.fake("systemctl", f'echo "$*" >> "{self.calls}"')
        self.fake("getent", f'echo "prem:x:1000:1000::{self.root}/home:/bin/bash"')

    def fake(self, name, body):
        p = self.bin / name
        p.write_text(f"#!/bin/sh\n{body}\n")
        p.chmod(0o755)

    def run_script(self, script, *args, **env):
        e = dict(os.environ, PATH=f"{self.bin}:{os.environ['PATH']}", PB_ROOT=str(self.root),
                 PB_CONFIG_DIR=str(self.root / "etc/printbar"), **env)
        return subprocess.run([BASH, _posix(script), *args], capture_output=True, text=True, env=e, timeout=60)

    def screen(self, what):
        r = self.run_script(AGENT_DIR / "kiosk-screen.sh", what)
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        return r.stdout + r.stderr

    def test_install_selects_the_kiosk_and_changes_nothing_else_in_lightdm(self):
        tty = self.root / "etc/systemd/system/getty@tty1.service.d/autologin.conf"
        tty.parent.mkdir(parents=True)
        tty.write_text("x")
        self.assertIn("REBOOT REQUIRED", self.screen("install"))
        want = LIGHTDM.replace("\nautologin-session=rpd-labwc", "\nautologin-session=printbar-kiosk")
        self.assertEqual(self.conf.read_text(), want)
        self.assertEqual((self.root / "etc/printbar/desktop-session").read_text(), "rpd-labwc\n")
        self.assertFalse(tty.exists())                       # text console 1 is no longer signed in
        # A second run neither asks for a reboot nor forgets the desktop session.
        self.assertNotIn("REBOOT", self.screen("install"))
        self.assertEqual(self.conf.read_text(), want)
        self.assertEqual((self.root / "etc/printbar/desktop-session").read_text(), "rpd-labwc\n")

    def test_session_line_is_added_when_missing(self):
        self.conf.write_text("[Seat:*]\nautologin-user=prem\n[XDMCPServer]\n")
        self.screen("install")
        self.assertEqual(self.conf.read_text(),
                         "[Seat:*]\nautologin-user=prem\nautologin-session=printbar-kiosk\n[XDMCPServer]\n")

    def test_without_labwc_the_desktop_session_stays(self):
        os.remove(self.bin / "labwc")
        r = self.run_script(AGENT_DIR / "kiosk-screen.sh", "install", BASH_ENV="")
        if "labwc not found" not in r.stderr:
            self.skipTest("labwc is installed on this machine")
        self.assertEqual(r.returncode, 0)
        self.assertEqual(self.conf.read_text(), LIGHTDM)

    def test_desktop_and_back(self):
        flag = self.root / "etc/printbar/kiosk-maintenance"
        self.screen("install")
        self.screen("desktop")
        self.assertEqual(self.conf.read_text(), LIGHTDM)
        self.assertTrue(flag.exists())
        self.assertIn("stop printbar-kiosk\nrestart lightdm", self.calls.read_text())
        self.screen("install")                               # an update must not end a maintenance visit
        self.assertEqual(self.conf.read_text(), LIGHTDM)
        self.screen("kiosk")
        self.assertIn("autologin-session=printbar-kiosk", self.conf.read_text())
        self.assertFalse(flag.exists())

    def test_remove_restores_the_desktop(self):
        self.screen("install")
        self.screen("remove")
        self.assertEqual(self.conf.read_text(), LIGHTDM)
        left = [str(p) for p in self.root.rglob("*") if "printbar-" in p.name or p.name in ("session", "splash.png")]
        self.assertEqual(left, [])

    def test_touch_panel_mapping_is_kept_without_mouse_emulation(self):
        (self.root / "etc/printbar/kiosk.env").write_text("KIOSK_USER=prem\n")
        (self.root / "home/.config/labwc/rc.xml").write_text(
            '<labwc_config>\n<touch deviceName="A &amp; B" mapToOutput="HDMI-A-1" mouseEmulation="yes"/>\n</labwc_config>')
        self.screen("install")
        rc = ET.parse(self.root / "usr/share/printbar/kiosk/session/rc.xml").getroot()
        self.assertEqual([t.attrib for t in rc.iter("touch")], [{"deviceName": "A & B", "mapToOutput": "HDMI-A-1"}])

    def test_session_has_no_menus_or_shortcuts(self):
        self.screen("install")
        rc = ET.parse(self.root / "usr/share/printbar/kiosk/session/rc.xml").getroot()
        # labwc loads its own shortcuts and menus when a section is empty: one entry each must remain.
        self.assertTrue(list(rc.iter("keybind")))
        self.assertTrue(list(rc.iter("mousebind")))
        self.assertLessEqual({a.get("name") for a in rc.iter("action")}, {"None", "Focus", "Raise"})
        self.assertEqual([c.get("name") for c in rc.iter("context")], ["Client"])
        self.assertEqual([t.get("mouseEmulation") for t in rc.iter("touch")], ["no"])

    def test_every_pointer_is_transparent(self):
        self.screen("install")
        cursors = self.root / "usr/share/icons/printbar-blank/cursors"
        names = {p.name for p in cursors.iterdir()}
        self.assertLessEqual({"default", "left_ptr", "pointer", "hand2", "text", "grab", "grabbing", "wait"}, names)
        data = (cursors / "default").read_bytes()
        self.assertEqual(data[:4], b"Xcur")
        pos = struct.unpack_from("<I", data, 24)[0]
        self.assertEqual(struct.unpack_from("<9I", data, pos)[4:6], (1, 1))
        self.assertEqual(data[pos + 36:], b"\0" * 4)

    def test_session_falls_back_to_the_desktop_when_labwc_cannot_start(self):
        self.screen("install")
        self.fake("labwc", f'echo "labwc $*" >> "{self.calls}"; exit 1')
        self.fake("labwc-pi", "echo desktop opened")
        r = self.run_script(self.root / "usr/share/printbar/kiosk/session/start-session.sh",
                            PB_WAYLAND_SESSIONS=str(self.root / "usr/share/wayland-sessions"),
                            PB_DESKTOP_SESSION_FILE=str(self.root / "etc/printbar/desktop-session"))
        self.assertEqual(r.stdout, "desktop opened\n")
        self.assertEqual(self.calls.read_text().count("labwc -C"), 3)


class Wiring(unittest.TestCase):
    def read(self, rel):
        return (AGENT_DIR / rel).read_text(encoding="utf-8")

    def test_installed_updated_removed_and_shipped(self):
        ins = self.read("install.sh")
        self.assertEqual(ins.count('kiosk-screen.sh" install'), 2)      # full install and --units-only (update, repair)
        self.assertGreater(ins.rindex('kiosk-screen.sh" install'), ins.index("do_boot_behaviour B4"))
        self.assertIn('kiosk-screen.sh" remove', self.read("uninstall.sh"))
        build = self.read("release/build-release.sh")
        for p in SESSION.iterdir():
            if p.name != "__pycache__":
                self.assertIn(p.name, build)

    def test_update_does_not_replace_the_rendered_browser_policy(self):
        self.assertNotIn("chromium-policy-printbar.json", self.read("upgrade.sh"))


if __name__ == "__main__":
    unittest.main()
