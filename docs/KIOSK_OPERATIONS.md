# Kiosk operations: lock-down, maintenance, recovery, upgrade

Target: 10" 1280x800 panel, keyboard input (the on-screen PIN keypad also works with a touchscreen or mouse), Raspberry Pi OS desktop with autologin, Chromium in
kiosk mode managed by `printbar-kiosk.service`. Chromium and systemd behaviour below is **unverified on a real unit**;
unit tests only cover the scripts and the policy file.

## 1. What is locked down, and how
| Control | Mechanism |
|---|---|
| Fullscreen, no tabs/address bar | `--kiosk`, `--window-size=1280,800 --window-position=0,0` |
| Fixed scale, no pinch/gesture zoom, no swipe-back | `--force-device-scale-factor=1`, `--disable-pinch`, `--overscroll-history-navigation=0` |
| Only the PrintBar site | Managed policy `URLBlocklist: ["*", ...]` + `URLAllowlist` (rendered by `install.sh` from `CLOUD_API_URL`, plus payment origins and the local offline page). Allowlist takes precedence over blocklist |
| No devtools, downloads, extensions, incognito, guest, new profiles, file pickers, printing, sync, password manager | policy keys in `raspberry-pi-agent/packaging/chromium-policy-printbar.json` |
| No browser error pages on start | `--noerrdialogs`; if the launch URL cannot be minted, `start-kiosk.sh` keeps Chromium on `/usr/share/printbar/kiosk/offline.html` and polls the backend (see section 5), then exits so systemd restarts and re-mints |
| Crash recovery | `Restart=always`, `RestartSec=15`, **no start limit** (a limit tripped during a slow boot would leave the panel dark) |
| Secrets | the kiosk user cannot read `/etc/printbar/printbar.env`; the browser only receives a one-time URL token |

Policy facts checked against the Chromium policy templates: `URLBlocklist`, `URLAllowlist` (allowlist wins),
`DeveloperToolsAvailability`, `IncognitoModeAvailability`, `DownloadRestrictions`, `AllowFileSelectionDialogs`,
`BrowserGuestModeEnabled`, `BrowserAddPersonEnabled`, `EditBookmarksEnabled`, `TranslateEnabled`, `FullscreenAllowed`
exist. `ExtensionInstallBlocklist` is used from knowledge, not re-checked. **No Chromium policy disables the context
menu or keyboard zoom**; those need handling in the web app (keydown/contextmenu handlers, `touch-action`), which is the
frontend's job. Unknown policy keys are ignored silently, so after every Chromium upgrade open `chrome://policy` once
(by temporarily setting maintenance mode) and check the keys show as OK.

Mid-session loss of connectivity (after the page loaded) is rendered by the web app; Chromium's own error page can still
appear for a failed navigation. A service worker / in-app offline screen belongs to the frontend.

Payment origins in the template (`sdk.cashfree.com`, `payments.cashfree.com`, `api.cashfree.com`) come from a grep of the
frontend source and are **unverified end to end**: run a test payment (checklist D3). Add more with
`PB_KIOSK_EXTRA_ORIGINS="https://host[:port] ..." sudo -E printbar repair`.

### The screen shows only PrintBar (agent 4.6.0)
The Pi signs in to its own `printbar-kiosk` session (`autologin-session` in `/etc/lightdm/lightdm.conf`) instead of the
Raspberry Pi desktop. It runs labwc with an empty configuration: no desktop, panel, menus, shortcuts or pop-ups, and an
invisible mouse pointer. A "Getting ready" picture shows until Chromium is up and whenever it restarts. Text console 1 no
longer signs in by itself. If labwc cannot start three times in a row, the normal desktop opens instead.
Source: `raspberry-pi-agent/kiosk-screen.sh` and `raspberry-pi-agent/packaging/kiosk-session/`. The Raspberry Pi logo and
boot messages before the session starts are unchanged. Checked with labwc 0.9.3 and Chromium on a virtual display;
**unverified on the real Pi and with a real touch panel**.

## 2. Maintenance mode (protected, no lock-out)
To open the Raspberry Pi desktop, over SSH: `sudo printbar screen desktop`. To go back: `sudo printbar screen kiosk`.
Both restart the screen at once; printing goes on. `desktop` survives a reboot, so always finish with `kiosk`.
These commands use the flag described below. The flag alone only closes the browser and leaves the "Getting ready" picture.

Maintenance needs root on the Pi (SSH key or local console login); the kiosk user cannot create the flag in `/etc`.

```
sudo touch /etc/printbar/kiosk-maintenance     # flag
sudo systemctl stop printbar-kiosk             # close the browser now
```
While the flag exists the unit is skipped on every start (`ConditionPathExists=!...`) and `start-kiosk.sh` exits 64
(`RestartPreventExitStatus=64`). The agent keeps printing; only the browser is off.
To leave: `sudo rm /etc/printbar/kiosk-maintenance`. The installed `printbar-kiosk-maintenance.path` unit
(`PathChanged=/etc/printbar/kiosk-maintenance`, `Unit=printbar-kiosk.service`) then starts the kiosk by itself.
(Exit 64 leaves the service dead, so without that unit someone would have to run `systemctl start printbar-kiosk`.)
It also fires when the flag is created; that start is skipped by `ConditionPathExists=!...`, so it is harmless.
`install.sh` installs and enables the path unit (and `upgrade.sh` enables it on kiosks installed by an older
release); `uninstall.sh` removes it. Check: `systemctl status printbar-kiosk-maintenance.path`. If it is not active,
fall back to `sudo systemctl start printbar-kiosk`. UNVERIFIED on a real Pi: the path-unit trigger on file removal
has not been exercised on hardware (only the unit text and the scripts are unit-tested).
Do not leave a kiosk in maintenance mode: check `ls /etc/printbar/kiosk-maintenance` after any visit.

## 3. Recovery paths (the lock-down never removes OS/admin access)
- **SSH** is untouched by the kiosk: use it first. Keep key-based admin login enabled.
- **Browser stuck/blank:** `sudo systemctl restart printbar-kiosk`; status: `systemctl status printbar-kiosk`,
  logs: `journalctl -u printbar-kiosk -n 100`.
- **No graphical session:** desktop autologin must be enabled (`raspi-config` -> System -> Boot -> Desktop Autologin).
- **Local console:** attach a keyboard; switching to a text console with Ctrl+Alt+F3 may work (X11/Wayland dependent:
  unverified). If not, use SSH or pull the SD card.
- **Wrong backend URL / re-pair:** `sudo printbar pair CODE --server URL`, then `sudo printbar repair` (re-renders the unit
  and the policy allowlist).
- **Allowlist wrong (everything blocked):** the journal line `will block EVERY site` from the installer, or a blank page:
  fix `CLOUD_API_URL` in `/etc/printbar/printbar.env`, run `sudo printbar repair`.
- **Last resort:** boot another SD card; the kiosk image is replaceable, customer data is not stored on it.

## 4. Upgrade
`sudo printbar update` (see `raspberry-pi-agent/README.md`): drains, installs the verified release, re-renders units and the
Chromium policy. Afterwards: `systemctl status printbar-kiosk printbar-agent`, confirm the offline page is installed
(`ls /usr/share/printbar/kiosk/`), and put the kiosk in maintenance mode first if you need `chrome://policy`.
Chromium itself is updated by `apt`; re-check flags/policy after a major version (flag and policy names change).

## 5. Offline and restart behaviour
- Boot without network / backend outage: the mint step fails softly and Chromium stays up on the local offline page.
  `start-kiosk.sh` polls the backend health URL (`<CLOUD_API_URL>/api/health`, written for it by `mint-kiosk-url.sh` to
  `/run/printbar-kiosk/probe-url`) every `KIOSK_OFFLINE_POLL_SECONDS` (default 10). When it answers, the script exits so
  systemd restarts the unit (15 s delay, one "Getting ready" gap per outage) and mints a fresh token. The loop is bounded by
  `KIOSK_OFFLINE_MAX_SECONDS` (default 3600), after which it restarts and re-mints anyway. If no probe URL or no `curl`
  is available it falls back to the old cycle: offline page for `KIOSK_OFFLINE_RETRY_SECONDS` (30), then restart.
  There is no limit on retries by design. (Chromium itself is not run by the tests: fakes stand in for it.)
- Chromium crash: restart after 15 s with a fresh one-time token (session cookie lasts 12 h, so a returning kiosk usually
  resumes without losing the page).
- If the launch token is stale after a slow display start (more than 25 s), the script exits and re-mints.

## 6. Keyboard escape vectors (to be exercised on the real unit; results unknown)
Since the keyboard is the only input, test and record each: Ctrl +/-/0 (zoom), Ctrl+W / Ctrl+T / Ctrl+N, Alt+F4, F11,
F5 / Ctrl+R, Ctrl+L and Alt+Left, Ctrl+Shift+I / F12 (blocked by policy), Ctrl+P (blocked), Ctrl+S, Ctrl+U (view-source is
blocked by the URL blocklist), the Menu key / Shift+F10 (context menu: web app), Ctrl+Alt+T and Alt+F2 (desktop
shortcuts: none in the kiosk session), Ctrl+Alt+F1-F7 (VT switch). Anything that
lets a customer reach a shell or another site must be removed from the compositor's keybindings.

## Idle film
After 2 minutes without a touch or key on the start screen, the kiosk loops a silent film (`public/media/kiosk-idle-v2.mp4`).
Any touch, click or key only closes it and shows the start screen. It never plays over a customer's screen, a printer fault or
a lost connection. The film shows the prices, so it stops playing when the active price card differs from
`src/components/kiosk/idleFilm.ts`; it also shows a QR code to the Railway address. To change it, add a file with a **new
name** (files in `/media` are cached for a year) and update `idleFilm.ts`.

The kiosk downloads the film once and keeps it in the browser cache on the SD card (`/var/cache/printbar-kiosk`, agent 4.4.2
or newer), so restarts and reboots use no mobile data for it. A film with a new name is downloaded once by itself. If the
cache is missing or damaged, the film is downloaded from the website again (retried after a minute). To empty the cache:
`sudo systemctl stop printbar-kiosk && sudo rm -rf /var/cache/printbar-kiosk && sudo systemctl start printbar-kiosk`.
Playback is **unverified on a real unit**.
