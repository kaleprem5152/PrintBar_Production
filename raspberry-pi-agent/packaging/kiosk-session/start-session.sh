#!/usr/bin/env bash
# Started by lightdm (autologin) as the kiosk user instead of the Raspberry Pi desktop.
# Keeps labwc running with the kiosk settings next to this file. If labwc cannot start at all (three quick
# failures in a row) it opens the normal desktop session instead, so the screen is never dead.
set -uo pipefail

DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SESSIONS="${PB_WAYLAND_SESSIONS:-/usr/share/wayland-sessions}"
SAVED="${PB_DESKTOP_SESSION_FILE:-/etc/printbar/desktop-session}"
QUICK="${PB_SESSION_QUICK_SECONDS:-10}"

child=""
trap '[[ -n "${child}" ]] && kill "${child}" 2>/dev/null; wait; exit 0' TERM INT HUP

fails=0
while [[ ${fails} -lt 3 ]]; do
    began=${SECONDS}
    labwc -C "${DIR}" &
    child=$!
    wait "${child}"
    if [[ $(( SECONDS - began )) -lt ${QUICK} ]]; then fails=$(( fails + 1 )); else fails=0; fi
    sleep 1
done

name="$(head -n1 "${SAVED}" 2>/dev/null || true)"
cmd="$(sed -n 's/^Exec=//p' "${SESSIONS}/${name:-rpd-labwc}.desktop" 2>/dev/null | head -n1)"
echo "printbar: the kiosk session could not start; opening the desktop session (${cmd:-labwc})" >&2
trap - TERM INT HUP
# shellcheck disable=SC2086  # a command line from a system file
exec ${cmd:-labwc}
