#!/usr/bin/env bash
# ==============================================================================
# Runs as the KIOSK USER (systemd printbar-kiosk.service). Opens the one-time launch URL that
# mint-kiosk-url.sh wrote, in a locked-down fullscreen Chromium.
# Reads no secrets: it does not (and cannot) read /etc/printbar/printbar.env.
# systemd restarts it on crash/exit; every restart mints a fresh token.
# ==============================================================================
set -euo pipefail

URL_FILE="${PB_KIOSK_RUN_DIR:-/run/printbar-kiosk}/url"
PROFILE_DIR="${PB_KIOSK_RUN_DIR:-/run/printbar-kiosk}/profile"
WAIT_DISPLAY_SECONDS="${KIOSK_WAIT_DISPLAY_SECONDS:-180}"

if [[ ! -s "${URL_FILE}" ]]; then
    echo "[FAIL] ${URL_FILE} missing or empty: the launch URL was not minted (not paired, or backend unreachable)." >&2
    exit 1
fi
LAUNCH_URL="$(head -n1 "${URL_FILE}")"
URL_MINTED_AT="$(stat -c %Y "${URL_FILE}" 2>/dev/null || date +%s)"
rm -f "${URL_FILE}"   # single-use token; do not leave it on disk
case "${LAUNCH_URL}" in
    http://*|https://*) ;;
    *) echo "[FAIL] launch URL is not http(s)" >&2; exit 1 ;;
esac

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
if [[ $(( $(date +%s) - URL_MINTED_AT )) -gt "${KIOSK_MAX_TOKEN_AGE_SECONDS:-25}" ]]; then
    echo "[WARN] launch token is stale after waiting for the display: restarting to mint a fresh one" >&2
    exit 1
fi
export XDG_RUNTIME_DIR="${RTD}"
if [[ -z "${XAUTHORITY:-}" && -f "${HOME}/.Xauthority" ]]; then export XAUTHORITY="${HOME}/.Xauthority"; fi

CHROMIUM_BIN="$(command -v chromium-browser || command -v chromium || command -v google-chrome || true)"
[[ -n "${CHROMIUM_BIN}" ]] || { echo "[FAIL] Chromium not installed" >&2; exit 1; }

# Hide the mouse pointer when idle (X11 only; harmless if unclutter is missing).
if [[ -n "${DISPLAY:-}" ]] && command -v unclutter >/dev/null 2>&1; then
    (unclutter -idle 0.5 -root >/dev/null 2>&1 &) || true
fi

mkdir -p "${PROFILE_DIR}"
EXTRA_FLAGS=()
if [[ -n "${KIOSK_EXTRA_FLAGS:-}" ]]; then
    read -r -a EXTRA_FLAGS <<<"${KIOSK_EXTRA_FLAGS}"
fi

# No --no-sandbox. Controls are hidden by --kiosk plus the managed policy installed by install.sh
# (/etc/chromium/policies/managed/printbar.json: no devtools, no translate, no password manager).
exec "${CHROMIUM_BIN}" \
    --kiosk \
    --user-data-dir="${PROFILE_DIR}" \
    --no-first-run \
    --noerrdialogs \
    --disable-infobars \
    --disable-session-crashed-bubble \
    --disable-restore-session-state \
    --disable-translate \
    --disable-pinch \
    --overscroll-history-navigation=0 \
    --password-store=basic \
    --check-for-update-interval=31536000 \
    --ozone-platform-hint=auto \
    "${EXTRA_FLAGS[@]}" \
    "${LAUNCH_URL}"
