#!/usr/bin/env bash
# ==============================================================================
# PrintBar Pi uninstaller.
#   sudo ./uninstall.sh [--purge] [--yes]
# Default: stops and removes services, releases, polkit/logrotate/journald/chromium policy files and the
# CLI. KEEPS /etc/printbar (device credential), /var/lib/printbar (SQLite incl. unsynced outbox events),
# /var/backups/printbar and the CUPS queues. --purge also deletes data, config, logs and backups
# (the device must then be PAIRED AGAIN with a new admin code). CUPS queues are never removed.
# ==============================================================================
set -euo pipefail

SELF_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=lib/common.sh
source "${SELF_DIR}/lib/common.sh"

PURGE=0; YES=0
for a in "$@"; do
    case "$a" in
        --purge) PURGE=1 ;;
        -y|--yes) YES=1 ;;
        -h|--help) sed -n '2,9p' "$0"; exit 0 ;;
        *) die "unknown option: $a" ;;
    esac
done
require_root "$@"

if [[ ${PURGE} -eq 1 && ${YES} -eq 0 ]]; then
    warn "--purge deletes the device credential, the job database (unsynced events are LOST) and backups."
    read -r -p "Type PURGE to continue: " ans
    [[ "${ans}" == "PURGE" ]] || die "aborted"
fi

# The .path unit first: otherwise it would restart the kiosk right after we stop it.
systemctl stop printbar-kiosk-maintenance.path 2>/dev/null || true
systemctl disable printbar-kiosk-maintenance.path 2>/dev/null || true
rm -f "${PB_SYSTEMD_DIR}/printbar-kiosk-maintenance.path"
for u in printbar-kiosk printbar-agent; do
    systemctl stop "${u}" 2>/dev/null || true
    systemctl disable "${u}" 2>/dev/null || true
    rm -f "${PB_SYSTEMD_DIR}/${u}.service"
done
systemctl daemon-reload
bash "${SELF_DIR}/kiosk-screen.sh" remove || warn "could not switch the screen back to the desktop"
pass "services stopped, disabled and removed"

rm -f /etc/systemd/system/cups.service.d/printbar.conf /etc/polkit-1/rules.d/50-printbar-cups.rules /etc/logrotate.d/printbar \
      /etc/systemd/journald.conf.d/printbar.conf \
      /etc/chromium/policies/managed/printbar.json /etc/chromium-browser/policies/managed/printbar.json \
      /etc/sudoers.d/printbar /etc/sudoers.d/printbar-cups /usr/local/bin/printbar
rm -rf "${PB_PREFIX}" /run/printbar /run/printbar-kiosk /var/cache/printbar-kiosk
pass "program files removed (${PB_PREFIX})"

if [[ ${PURGE} -eq 1 ]]; then
    rm -rf "${PB_CONFIG_DIR}" "${PB_DATA_DIR}" "${PB_LOG_DIR}" "${PB_BACKUP_DIR}"
    id "${PB_SERVICE_USER}" >/dev/null 2>&1 && userdel "${PB_SERVICE_USER}" 2>/dev/null || true
    pass "purged config, data, logs, backups and service user"
else
    info "kept: ${PB_CONFIG_DIR}, ${PB_DATA_DIR}, ${PB_BACKUP_DIR} (use --purge to delete)"
fi
info "CUPS queues PRINTBAR_* were left in place: remove with 'sudo lpadmin -x NAME' if wanted."
