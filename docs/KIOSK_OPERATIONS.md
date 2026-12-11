# Kiosk operations: lock-down, maintenance, recovery, upgrade

Target: 10" non-touch 1280x800 panel, keyboard as the only input, Raspberry Pi OS desktop with autologin, Chromium in
kiosk mode managed by `printbar-kiosk.service`. Chromium and systemd behaviour below is **unverified on a real unit**;
unit tests only cover the scripts and the policy file.

## 1. What is locked down, and how
| Control | Mechanism |
|---|---|
| Fullscreen, no tabs/address bar | `--kiosk`, `--window-size=1280,800 --window-position=0,0` |
| Fixed scale, no pinch/gesture zoom, no swipe-back | `--force-device-scale-factor=1`, `--disable-pinch`, `--overscroll-history-navigation=0` |
| Only the PrintBar site | Managed policy `URLBlocklist: ["*", ...]` + `URLAllowlist` (rendered by `install.sh` from `CLOUD_API_URL`, plus payment origins and the local offline page). Allowlist takes precedence over blocklist |
| No devtools, downloads, extensions, incognito, guest, new profiles, file pickers, printing, sync, password manager | policy keys in `raspberry-pi-agent/packaging/chromium-policy-printbar.json` |
| No browser error pages on start | `--noerrdialogs`; if the launch URL cannot be minted, `start-kiosk.sh` shows `/usr/share/printbar/kiosk/offline.html` for 30 s, then exits so systemd restarts and re-mints |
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

## 2. Maintenance mode (protected, no lock-out)
Maintenance needs root on the Pi (SSH key or local console login); the kiosk user cannot create the flag in `/etc`.

```
sudo touch /etc/printbar/kiosk-maintenance     # flag
sudo systemctl stop printbar-kiosk             # close the browser now
```
While the flag exists the unit is skipped on every start (`ConditionPathExists=!...`) and `start-kiosk.sh` exits 64
(`RestartPreventExitStatus=64`): the desktop stays reachable. The agent keeps printing; only the browser is off.
To leave: `sudo rm /etc/printbar/kiosk-maintenance && sudo systemctl start printbar-kiosk`.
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
- Boot without network: the mint step fails softly, the offline page shows for 30 s, then the unit restarts (15 s delay)
  and retries. There is no limit on retries by design.
- Chromium crash: restart after 15 s with a fresh one-time token (session cookie lasts 12 h, so a returning kiosk usually
  resumes without losing the page).
- If the launch token is stale after a slow display start (more than 25 s), the script exits and re-mints.

## 6. Keyboard escape vectors (to be exercised on the real unit; results unknown)
Since the keyboard is the only input, test and record each: Ctrl +/-/0 (zoom), Ctrl+W / Ctrl+T / Ctrl+N, Alt+F4, F11,
F5 / Ctrl+R, Ctrl+L and Alt+Left, Ctrl+Shift+I / F12 (blocked by policy), Ctrl+P (blocked), Ctrl+S, Ctrl+U (view-source is
blocked by the URL blocklist), the Menu key / Shift+F10 (context menu: web app), Ctrl+Alt+T and Alt+F2 (desktop
shortcuts of the compositor: configure in labwc/wayfire if present: unchecked), Ctrl+Alt+F1-F7 (VT switch). Anything that
lets a customer reach a shell or another site must be removed from the compositor's keybindings.
