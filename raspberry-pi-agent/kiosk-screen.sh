#!/usr/bin/env bash
# ==============================================================================
# Chooses what the Pi shows after it starts.
#   kiosk-screen.sh install   put the kiosk session files in place and select them (install, update, repair).
#                             The desktop stays selected while the kiosk is in maintenance mode.
#   kiosk-screen.sh kiosk     only the PrintBar screen: no desktop, no panel, no menus, no mouse pointer
#   kiosk-screen.sh desktop   the normal Raspberry Pi desktop, for maintenance (the kiosk browser stays off)
#   kiosk-screen.sh remove    select the desktop again and delete the session files (uninstall)
# `kiosk` and `desktop` restart the screen at once; `install` and `remove` take effect at the next reboot.
# SSH, the PrintBar agent and printing are not touched by any of these.
# ==============================================================================
set -euo pipefail

SELF_DIR="$(cd "$(dirname "$(readlink -f "${BASH_SOURCE[0]}")")" && pwd)"
# shellcheck source=lib/common.sh
source "${SELF_DIR}/lib/common.sh"

ROOT="${PB_ROOT:-}"      # tests only: a directory that stands in for /
SRC="${SELF_DIR}/packaging/kiosk-session"
SHARE="${ROOT}/usr/share/printbar/kiosk"
SESSION_DIR="${SHARE}/session"
CURSORS="${ROOT}/usr/share/icons/printbar-blank"
SESSIONS="${ROOT}/usr/share/wayland-sessions"
LIGHTDM="${ROOT}/etc/lightdm/lightdm.conf"
SAVED="${ROOT}/etc/printbar/desktop-session"
FLAG="${ROOT}/etc/printbar/kiosk-maintenance"
TTY_AUTOLOGIN="${ROOT}/etc/systemd/system/getty@tty1.service.d/autologin.conf"
NAME=printbar-kiosk

current_session() { sed -n 's/^autologin-session=[[:space:]]*//p' "${LIGHTDM}" | tail -n1 | tr -d '[:space:]'; }

set_session() {  # set_session NAME: only the autologin session line changes
    local tmp; tmp="$(mktemp "${LIGHTDM}.XXXXXX")"
    # Replaces the line in [Seat:*]; without one, adds it at the end of that section.
    S="$1" awk '
        /^\[/ { if (seat && !done) { print "autologin-session=" ENVIRON["S"]; done=1 } seat=($0 ~ /^\[Seat:\*\]/) }
        seat && /^autologin-session=/ { if (!done) { print "autologin-session=" ENVIRON["S"]; done=1 } next }
        { print }
        END { if (!done) { if (!seat) print "[Seat:*]"; print "autologin-session=" ENVIRON["S"] } }
    ' "${LIGHTDM}" > "${tmp}"
    chmod --reference="${LIGHTDM}" "${tmp}"
    chown --reference="${LIGHTDM}" "${tmp}" 2>/dev/null || true
    mv -f "${tmp}" "${LIGHTDM}"
}

desktop_session() {  # the session used before the kiosk took over, else the one this Pi OS ships
    local s; s="$(head -n1 "${SAVED}" 2>/dev/null || true)"
    for s in "${s}" rpd-labwc LXDE-pi-labwc labwc; do
        if [[ -n "${s}" && "${s}" != "${NAME}" && ( -e "${SESSIONS}/${s}.desktop" || -e "${ROOT}/usr/share/xsessions/${s}.desktop" ) ]]; then
            echo "${s}"; return
        fi
    done
    echo rpd-labwc
}

touch_lines() {  # which screen a touch panel belongs to (Screen Configuration), without mouse emulation
    local user home rc out=""
    user="$(env_get "${PB_KIOSK_ENV_FILE}" KIOSK_USER)"
    home="$(getent passwd "${user:-pi}" | cut -d: -f6 || true)"
    rc="${home:-/nonexistent}/.config/labwc/rc.xml"
    if [[ -r "${rc}" ]]; then
        out="$(grep -oE '<touch [^<>]*mapToOutput="[^"<>]+"[^<>]*/>' "${rc}" | sed -E 's/ mouseEmulation="[^"]*"//g' | tr '\n' ' ' || true)"
    fi
    echo "${out:-<touch mouseEmulation=\"no\"/>}"
}

install_files() {
    install -d -m 0755 "${SESSION_DIR}" "${CURSORS}" "${SESSIONS}" "${SAVED%/*}"
    local f
    for f in menu.xml environment autostart; do install -m 0644 "${SRC}/${f}" "${SESSION_DIR}/${f}"; done
    T="$(touch_lines)" awk '{ i=index($0, "@TOUCH@"); if (i) print substr($0, 1, i-1) ENVIRON["T"]; else print }' \
        "${SRC}/rc.xml" > "${SESSION_DIR}/rc.xml"
    chmod 0644 "${SESSION_DIR}/rc.xml"
    install -m 0755 "${SRC}/start-session.sh" "${SESSION_DIR}/start-session.sh"
    install -m 0644 "${SRC}/splash.png" "${SHARE}/splash.png"
    # An invisible mouse pointer: one transparent picture under every name a browser asks for.
    python3 "${SRC}/blank_cursors.py" "${CURSORS}"
    # Last: lightdm must never find the session without its files.
    install -m 0644 "${SRC}/printbar-kiosk.desktop" "${SESSIONS}/${NAME}.desktop"
}

select_kiosk() {
    local now; now="$(current_session)"
    if [[ "${now}" != "${NAME}" ]]; then
        if [[ -n "${now}" ]]; then printf '%s\n' "${now}" > "${SAVED}"; chmod 0644 "${SAVED}"; fi
        set_session "${NAME}"
    fi
    # raspi-config's desktop autologin also signs in text console 1, one Ctrl+Alt+F1 away from a customer.
    if [[ -e "${TTY_AUTOLOGIN}" ]]; then
        rm -f "${TTY_AUTOLOGIN:?}"
        systemctl daemon-reload || true
    fi
}

supported() {
    command -v labwc >/dev/null 2>&1 || { warn "labwc not found: the kiosk keeps using the normal desktop session"; return 1; }
    [[ -f "${LIGHTDM}" ]] || { warn "${LIGHTDM} not found: the kiosk keeps using the normal desktop session"; return 1; }
}

case "${1:-}" in
    install)
        [[ -n "${ROOT}" ]] || require_root "$@"
        supported || exit 0
        install_files
        if [[ -e "${FLAG}" ]]; then
            info "maintenance mode is on: the desktop stays (back to the kiosk: sudo printbar screen kiosk)"
        else
            before="$(current_session)"
            select_kiosk
            pass "kiosk screen: PrintBar only (no desktop, no mouse pointer)"
            [[ "${before}" == "${NAME}" ]] || warn "REBOOT REQUIRED for the new kiosk screen: sudo reboot"
        fi ;;
    kiosk)
        [[ -n "${ROOT}" ]] || require_root "$@"
        supported || exit 1
        install_files
        select_kiosk
        rm -f "${FLAG:?}"
        systemctl restart lightdm
        systemctl restart printbar-kiosk
        pass "the screen now shows only PrintBar" ;;
    desktop)
        [[ -n "${ROOT}" ]] || require_root "$@"
        [[ -f "${LIGHTDM}" ]] || die "${LIGHTDM} not found"
        install -d -m 0755 "${FLAG%/*}"
        : > "${FLAG}"
        systemctl stop printbar-kiosk || true
        if [[ "$(current_session)" == "${NAME}" ]]; then set_session "$(desktop_session)"; fi
        systemctl restart lightdm
        pass "the Raspberry Pi desktop is open. Customers can use it too: finish with  sudo printbar screen kiosk" ;;
    remove)
        [[ -n "${ROOT}" ]] || require_root "$@"
        if [[ -f "${LIGHTDM}" && "$(current_session)" == "${NAME}" ]]; then set_session "$(desktop_session)"; fi
        rm -f "${SESSIONS:?}/${NAME:?}.desktop" "${SAVED:?}" "${SHARE:?}/splash.png"
        rm -rf "${SESSION_DIR:?}" "${CURSORS:?}" ;;
    *) sed -n '3,12p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'; exit 2 ;;
esac
