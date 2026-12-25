#!/usr/bin/env bash
# ==============================================================================
# Runs as the KIOSK USER (systemd printbar-kiosk.service). Opens the one-time launch URL that
# mint-kiosk-url.sh wrote, in a locked-down fullscreen Chromium (10" non-touch 1280x800 panel).
# Reads no secrets: it does not (and cannot) read /etc/printbar/printbar.env.
# systemd restarts it on crash/exit; every restart mints a fresh token.
#
# Maintenance: if the flag file exists (default /etc/printbar/kiosk-maintenance) this script exits 64,
# which the unit lists in RestartPreventExitStatus=, so systemd leaves the desktop free for an admin.
# Offline: if no launch URL could be minted (backend unreachable / not paired) a local page is shown and
# Chromium STAYS UP while this script polls the backend health URL (KIOSK_OFFLINE_POLL_SECONDS, bounded by
# KIOSK_OFFLINE_MAX_SECONDS); when it answers the script exits 1 so systemd restarts it and mints again.
# If no probe URL is known it falls back to KIOSK_OFFLINE_RETRY_SECONDS, then exit 1.
# The browser never shows its own error page for the first load.
# ==============================================================================
set -euo pipefail

MAINT_FLAG="${PB_KIOSK_MAINTENANCE_FLAG:-/etc/printbar/kiosk-maintenance}"
OFFLINE_PAGE="${PB_KIOSK_OFFLINE_PAGE:-/usr/share/printbar/kiosk/offline.html}"
URL_FILE="${PB_KIOSK_RUN_DIR:-/run/printbar-kiosk}/url"
PROFILE_DIR="${PB_KIOSK_RUN_DIR:-/run/printbar-kiosk}/profile"
WAIT_DISPLAY_SECONDS="${KIOSK_WAIT_DISPLAY_SECONDS:-180}"
OFFLINE_RETRY_SECONDS="${KIOSK_OFFLINE_RETRY_SECONDS:-30}"

if [[ -e "${MAINT_FLAG}" ]]; then
    echo "[INFO] maintenance flag ${MAINT_FLAG} present: kiosk browser not started (exit 64, no restart)" >&2
    exit 64
fi

OFFLINE=0
LAUNCH_URL=""
URL_MINTED_AT=0
if [[ -s "${URL_FILE}" ]]; then
    LAUNCH_URL="$(head -n1 "${URL_FILE}")"
    URL_MINTED_AT="$(stat -c %Y "${URL_FILE}" 2>/dev/null || date +%s)"
    rm -f "${URL_FILE}"   # single-use token; do not leave it on disk
    case "${LAUNCH_URL}" in
        http://*|https://*) ;;
        *) echo "[FAIL] launch URL is not http(s)" >&2; exit 1 ;;
    esac
else
    echo "[WARN] ${URL_FILE} missing or empty: the launch URL was not minted (not paired, or backend unreachable). Showing the offline page." >&2
    if [[ ! -r "${OFFLINE_PAGE}" ]]; then
        echo "[FAIL] offline page ${OFFLINE_PAGE} not installed" >&2
        exit 1
    fi
    OFFLINE=1
    LAUNCH_URL="file://${OFFLINE_PAGE}"
fi

# Wait for the desktop session (after a reboot it starts after this unit).
deadline=$(( $(date +%s) + WAIT_DISPLAY_SECONDS ))
while :; do
    RTD="${XDG_RUNTIME_DIR:-/run/user/$(id -u)}"
    if [[ -n "${WAYLAND_DISPLAY:-}" && -S "${RTD}/${WAYLAND_DISPLAY}" ]]; then break; fi
    sock="$(ls "${RTD}"/wayland-[0-9] 2>/dev/null | head -n1 || true)"
    if [[ -n "${sock}" ]]; then export WAYLAND_DISPLAY="${sock##*/}"; break; fi
    if [[ -n "${DISPLAY:-}" ]] || [[ -e /tmp/.X11-unix/X0 ]]; then export DISPLAY="${DISPLAY:-:0}"; break; fi
    if [[ $(date +%s) -ge ${deadline} ]]; then
        echo "[FAIL] no graphical session after ${WAIT_DISPLAY_SECONDS}s (is desktop autologin enabled? sudo raspi-config -> System -> Boot -> Desktop Autologin)" >&2
        exit 1
    fi
    sleep 3
done
# The token is valid only about 60 s and was minted BEFORE the display wait. If waiting took long, exit:
# systemd restarts this unit, which mints a fresh token (the display exists by then). Otherwise Chromium
# would sit on a rejected-session page forever and Restart=always would never fire.
if [[ ${OFFLINE} -eq 0 && $(( $(date +%s) - URL_MINTED_AT )) -gt "${KIOSK_MAX_TOKEN_AGE_SECONDS:-25}" ]]; then
    echo "[WARN] launch token is stale after waiting for the display: restarting to mint a fresh one" >&2
    exit 1
fi
export XDG_RUNTIME_DIR="${RTD}"
# A systemd unit inherits no session environment. Chromium's --ozone-platform-hint=auto only picks
# Wayland when XDG_SESSION_TYPE says so, so on a Wayland desktop (labwc on Raspberry Pi OS Trixie,
# wayfire on Bookworm) it fell back to X11 and exited "Missing X server or $DISPLAY". Pick explicitly.
if [[ -n "${WAYLAND_DISPLAY:-}" ]]; then
    export XDG_SESSION_TYPE=wayland
    OZONE_PLATFORM=wayland
else
    export XDG_SESSION_TYPE=x11
    OZONE_PLATFORM=x11
fi
if [[ -z "${DBUS_SESSION_BUS_ADDRESS:-}" && -S "${RTD}/bus" ]]; then
    export DBUS_SESSION_BUS_ADDRESS="unix:path=${RTD}/bus"
fi
if [[ -z "${XAUTHORITY:-}" && -f "${HOME}/.Xauthority" ]]; then export XAUTHORITY="${HOME}/.Xauthority"; fi

CHROMIUM_BIN="$(command -v chromium-browser || command -v chromium || command -v google-chrome || true)"
[[ -n "${CHROMIUM_BIN}" ]] || { echo "[FAIL] Chromium not installed" >&2; exit 1; }

# Wayland: the kiosk's transparent pointer theme (kiosk-screen.sh). The compositor has it too; this covers the
# pointer that the browser draws itself.
if [[ -n "${WAYLAND_DISPLAY:-}" && -d "${PB_BLANK_CURSORS:-/usr/share/icons/printbar-blank}" ]]; then
    export XCURSOR_THEME=printbar-blank XCURSOR_SIZE=24
fi
# Hide the mouse pointer when idle (X11 only; harmless if unclutter is missing). The panel is non-touch.
if [[ -n "${DISPLAY:-}" ]] && command -v unclutter >/dev/null 2>&1; then
    (unclutter -idle 0.5 -root >/dev/null 2>&1 &) || true
fi

mkdir -p "${PROFILE_DIR}"
# The profile (cookies, session) is wiped on every restart; the browser cache is not. It lives on the SD card
# (CacheDirectory= in the unit), so the idle film is downloaded once and not again after a restart or reboot: the kiosk
# is on SIM data. Kiosk pages and API answers are sent "no-store", so no customer data is kept there. Without a
# usable directory the cache stays in the profile, and the film is downloaded again after each restart.
CACHE_ARGS=()
CACHE_DIR="${PB_KIOSK_CACHE_DIR:-${CACHE_DIRECTORY:-}}"
if [[ -n "${CACHE_DIR}" && -d "${CACHE_DIR}" && -w "${CACHE_DIR}" ]]; then
    # 200 MB: Chromium refuses to cache a file bigger than a fraction of the total (the film is about 10 MB).
    CACHE_ARGS=(--disk-cache-dir="${CACHE_DIR}" --disk-cache-size=209715200)
else
    echo "[WARN] no permanent browser cache (${CACHE_DIR:-not set}): the idle film is downloaded again after each restart" >&2
fi
EXTRA_FLAGS=()
if [[ -n "${KIOSK_EXTRA_FLAGS:-}" ]]; then
    read -r -a EXTRA_FLAGS <<<"${KIOSK_EXTRA_FLAGS}"
fi

# No --no-sandbox. Navigation lock (URL allowlist), no devtools, no downloads, no extensions, no
# incognito/guest etc. come from the managed policy installed by install.sh
# (/etc/chromium/policies/managed/printbar.json). Flags below handle window geometry and gestures.
# No flag or policy can disable the keyboard zoom shortcuts or the Menu key: that is the web app's job.
CHROMIUM_ARGS=(
    --kiosk
    --user-data-dir="${PROFILE_DIR}"
    --window-position=0,0
    --window-size=1280,800
    --force-device-scale-factor=1
    --no-first-run
    --no-default-browser-check
    --noerrdialogs
    --disable-infobars
    --disable-session-crashed-bubble
    --disable-restore-session-state
    --disable-translate
    --disable-pinch
    --overscroll-history-navigation=0
    --disable-features=TranslateUI,OverscrollHistoryNavigation
    --password-store=basic
    --check-for-update-interval=31536000
    --ozone-platform="${OZONE_PLATFORM}"
    "${CACHE_ARGS[@]}"
)

if [[ ${OFFLINE} -eq 1 ]]; then
    # Keep Chromium ALIVE on the local offline page (a bare desktop must not show during an outage) and poll
    # from here, in a bounded loop. When the backend answers its health URL (written by mint-kiosk-url.sh), or
    # a launch URL has appeared, we leave on purpose: systemd restarts the unit, mints a fresh token and the
    # kiosk opens the real page (about RestartSec of bare desktop ONCE per outage, not on every retry).
    # Without a probe URL or curl the old behaviour remains: show the page for OFFLINE_RETRY_SECONDS, then restart.
    PROBE_FILE="$(dirname "${URL_FILE}")/probe-url"
    PROBE_URL=""
    [[ -s "${PROBE_FILE}" ]] && PROBE_URL="$(head -n1 "${PROBE_FILE}")"
    case "${PROBE_URL}" in http://*|https://*) ;; *) PROBE_URL="" ;; esac
    command -v curl >/dev/null 2>&1 || PROBE_URL=""
    POLL="${KIOSK_OFFLINE_POLL_SECONDS:-10}"
    if [[ -n "${PROBE_URL}" ]]; then
        MAX_WAIT="${KIOSK_OFFLINE_MAX_SECONDS:-3600}"   # safety net: restart (re-mint) at least hourly
    else
        MAX_WAIT="${OFFLINE_RETRY_SECONDS}"
    fi
    "${CHROMIUM_BIN}" "${CHROMIUM_ARGS[@]}" "${EXTRA_FLAGS[@]}" "${LAUNCH_URL}" &
    CHROMIUM_PID=$!
    trap 'kill "${CHROMIUM_PID}" 2>/dev/null || true' EXIT
    waited=0
    while kill -0 "${CHROMIUM_PID}" 2>/dev/null; do
        sleep "${POLL}"
        waited=$(( waited + POLL ))
        if [[ -s "${URL_FILE}" ]]; then
            echo "[INFO] a launch URL appeared while offline: restarting to open it" >&2
            break
        fi
        if [[ -n "${PROBE_URL}" ]] && curl -fsS -o /dev/null --max-time 5 "${PROBE_URL}" 2>/dev/null; then
            echo "[INFO] backend reachable again: restarting to mint a fresh launch URL" >&2
            break
        fi
        if [[ ${waited} -ge ${MAX_WAIT} ]]; then break; fi
    done
    exit 1
fi
exec "${CHROMIUM_BIN}" "${CHROMIUM_ARGS[@]}" "${EXTRA_FLAGS[@]}" "${LAUNCH_URL}"
