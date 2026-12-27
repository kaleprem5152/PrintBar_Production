#!/usr/bin/env bash
# ==============================================================================
# PrintBar Pi upgrade: versioned release, verified, with automatic rollback.
#
#   sudo printbar update [options]          (or: sudo bash upgrade.sh [options])
#
#   --base-url URL        Release host (or env PRINTBAR_RELEASE_BASE_URL, or update.env). REQUIRED:
#                         there is deliberately no default. Expects:
#                           URL/LATEST                       (a file containing e.g. 4.3.0)
#                           URL/printbar-pi-<ver>.tar.gz
#                           URL/SHA256SUMS
#   --version X.Y.Z       Install this version instead of LATEST.
#   --check               Only report current vs available version.
#   --verify-only         Download and verify the release (SHA-256, archive safety) and stop.
#   --local-tarball FILE  Offline mode: use FILE (needs SHA256SUMS next to it, or --sha256 HEX).
#   --sha256 HEX          Expected SHA-256 of the tarball (offline mode, or to pin a download).
#   --force               Allow installing an OLDER version.
#   --drain-wait SECONDS  How long to wait for a running print job (default 900). On timeout the
#                         update is abandoned with nothing changed.
#   -h, --help
#
# Order of operations (nothing on the live system changes before step 6):
#   1 resolve + download   2 SHA-256 verify (mismatch = abort)   3 archive safety + VERSION check
#   4 build new venv + import check   5 backup config + SQLite   6 drain (finish active job), stop,
#   migrate DB, flip `current`, re-render units   7 start + health check   8 on ANY failure: roll back.
# Integrity note: SHA256SUMS fetched from the same host proves the download is intact, NOT that the
# host is trustworthy. Use HTTPS and a release host you control.
# ==============================================================================
set -euo pipefail

SELF_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=lib/common.sh
source "${SELF_DIR}/lib/common.sh"

BASE_URL="${PRINTBAR_RELEASE_BASE_URL:-}"
TARGET_VERSION=""; CHECK_ONLY=0; VERIFY_ONLY=0; LOCAL_TARBALL=""; GIVEN_SHA=""; FORCE=0
DRAIN_WAIT="${PRINTBAR_DRAIN_WAIT_SECONDS:-900}"

usage() { sed -n '2,31p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'; }

while [[ $# -gt 0 ]]; do
    case "$1" in
        --base-url)      shift; BASE_URL="${1:-}" ;;
        --version)       shift; TARGET_VERSION="${1:-}" ;;
        --check)         CHECK_ONLY=1 ;;
        --verify-only)   VERIFY_ONLY=1 ;;
        --local-tarball) shift; LOCAL_TARBALL="${1:-}" ;;
        --sha256)        shift; GIVEN_SHA="${1:-}" ;;
        --force)         FORCE=1 ;;
        --drain-wait)    shift; DRAIN_WAIT="${1:-}" ;;
        -h|--help)       usage; exit 0 ;;
        *) die "unknown option: $1 (see --help)" ;;
    esac
    shift
done

[[ "${DRAIN_WAIT}" =~ ^[0-9]+$ ]] || die "--drain-wait must be a number of seconds"
if [[ -z "${BASE_URL}" && -z "${LOCAL_TARBALL}" && -r "${PB_UPDATE_ENV_FILE}" ]]; then
    BASE_URL="$(env_get "${PB_UPDATE_ENV_FILE}" PRINTBAR_RELEASE_BASE_URL)"
fi

# --- 0. refuse without a release source (checked first, no side effects) -------------------------
if [[ -z "${BASE_URL}" && -z "${LOCAL_TARBALL}" ]]; then
    fail "No release source configured."
    fail "Set PRINTBAR_RELEASE_BASE_URL (env, ${PB_UPDATE_ENV_FILE}) or pass --base-url URL."
    fail "There is intentionally no default URL. Offline alternative: --local-tarball FILE --sha256 HEX."
    exit 2
fi
if [[ -n "${BASE_URL}" ]]; then
    BASE_URL="${BASE_URL%/}"
    case "${BASE_URL}" in
        https://*) ;;
        http://localhost*|http://127.0.0.1*) ;;
        http://*) [[ "${PRINTBAR_ALLOW_INSECURE_UPDATE:-0}" == "1" ]] \
                      || die "Refusing plain http release URL (set PRINTBAR_ALLOW_INSECURE_UPDATE=1 for a LAN test)" ;;
        *) die "PRINTBAR_RELEASE_BASE_URL must start with https://" ;;
    esac
fi
[[ -z "${TARGET_VERSION}" ]] || valid_version "${TARGET_VERSION}" || die "--version must look like 4.3.0"
[[ -z "${GIVEN_SHA}" ]] || [[ "${GIVEN_SHA}" =~ ^[0-9a-fA-F]{64}$ ]] || die "--sha256 must be 64 hex characters"

CURRENT_VERSION="$(release_version "${PB_CURRENT}")"
WORK="$(mktemp -d "${TMPDIR:-/var/tmp}/printbar-upgrade.XXXXXX")"
DRAIN_SET=0
cleanup() {
    if [[ ${DRAIN_SET} -eq 1 ]]; then rm -f "${PB_DRAIN_FILE}"; fi
    rm -rf "${WORK}"
}
trap cleanup EXIT

fetch() {  # fetch URL DEST
    curl --fail --silent --show-error --location --proto '=https,http' --proto-redir '=https,http' \
         --max-time 300 --retry 2 -o "$2" "$1"
}

# --- 1. resolve version + download ------------------------------------------------------------------
if [[ -n "${LOCAL_TARBALL}" ]]; then
    [[ -r "${LOCAL_TARBALL}" ]] || die "cannot read ${LOCAL_TARBALL}"
    TARBALL="${WORK}/$(basename "${LOCAL_TARBALL}")"
    cp "${LOCAL_TARBALL}" "${TARBALL}"
    NAME="$(basename "${LOCAL_TARBALL}")"
    if [[ -n "${GIVEN_SHA}" ]]; then
        printf '%s  %s\n' "${GIVEN_SHA,,}" "${NAME}" > "${WORK}/SHA256SUMS"
    elif [[ -r "$(dirname "${LOCAL_TARBALL}")/SHA256SUMS" ]]; then
        cp "$(dirname "${LOCAL_TARBALL}")/SHA256SUMS" "${WORK}/SHA256SUMS"
    else
        die "Offline mode needs --sha256 HEX or a SHA256SUMS file next to the tarball (an unverified release is never installed)."
    fi
    if [[ -z "${TARGET_VERSION}" ]]; then
        TARGET_VERSION="$(sed -n 's/^printbar-pi-\([0-9]*\.[0-9]*\.[0-9]*\)\.tar\.gz$/\1/p' <<<"${NAME}")"
    fi
    valid_version "${TARGET_VERSION}" || die "Cannot tell the version from '${NAME}': pass --version X.Y.Z"
else
    if [[ -z "${TARGET_VERSION}" ]]; then
        info "Looking up the latest version at ${BASE_URL}/LATEST"
        fetch "${BASE_URL}/LATEST" "${WORK}/LATEST" || die "Could not fetch ${BASE_URL}/LATEST"
        TARGET_VERSION="$(tr -d '[:space:]' < "${WORK}/LATEST")"
        valid_version "${TARGET_VERSION}" || die "LATEST did not contain a valid version"
    fi
fi

info "Installed: ${CURRENT_VERSION:-none}   Target: ${TARGET_VERSION}"
if [[ ${CHECK_ONLY} -eq 1 ]]; then
    if [[ "${CURRENT_VERSION}" == "${TARGET_VERSION}" ]]; then pass "up to date"; else info "update available: ${CURRENT_VERSION:-none} -> ${TARGET_VERSION}"; fi
    exit 0
fi
if [[ -n "${CURRENT_VERSION}" && "${CURRENT_VERSION}" == "${TARGET_VERSION}" ]]; then
    pass "Already on ${TARGET_VERSION}. (To repair this install use: sudo printbar repair)"
    exit 0
fi
if [[ -n "${CURRENT_VERSION}" ]]; then
    NEWEST="$(printf '%s\n%s\n' "${CURRENT_VERSION}" "${TARGET_VERSION}" | sort -V | tail -n1)"
    if [[ "${NEWEST}" != "${TARGET_VERSION}" && ${FORCE} -eq 0 ]]; then
        die "Target ${TARGET_VERSION} is OLDER than installed ${CURRENT_VERSION}. Use --force to downgrade."
    fi
fi

if [[ -z "${LOCAL_TARBALL}" ]]; then
    NAME="printbar-pi-${TARGET_VERSION}.tar.gz"
    TARBALL="${WORK}/${NAME}"
    info "Downloading ${NAME}"
    fetch "${BASE_URL}/${NAME}" "${TARBALL}" || die "Download failed: ${BASE_URL}/${NAME}"
    fetch "${BASE_URL}/SHA256SUMS" "${WORK}/SHA256SUMS" || die "Download failed: ${BASE_URL}/SHA256SUMS"
    if [[ -n "${GIVEN_SHA}" ]]; then
        printf '%s  %s\n' "${GIVEN_SHA,,}" "${NAME}" > "${WORK}/SHA256SUMS.pin"
        verify_sha256 "${TARBALL}" "${WORK}/SHA256SUMS.pin" "${NAME}" || die "SHA-256 does not match the value given with --sha256. Nothing was installed."
    fi
fi

# --- 2. integrity -------------------------------------------------------------------------------------------
verify_sha256 "${TARBALL}" "${WORK}/SHA256SUMS" "${NAME}" \
    || die "SHA-256 verification FAILED for ${NAME} (mismatch or no entry in SHA256SUMS). Nothing was installed."
pass "SHA-256 verified"

# --- 3. archive safety, content check ---------------------------------------------------------------
tar_is_safe "${TARBALL}" || die "Archive contains absolute or '..' paths: refusing to extract."
EXTRACT="${WORK}/extract"
mkdir -p "${EXTRACT}"
tar -xzf "${TARBALL}" -C "${EXTRACT}" --strip-components=1 --no-same-owner --no-same-permissions
for f in VERSION agent.py install.sh upgrade.sh lib/common.sh bin/printbar requirements.txt db.py; do
    [[ -f "${EXTRACT}/${f}" ]] || die "Release is incomplete: missing ${f}"
done
[[ "$(release_version "${EXTRACT}")" == "${TARGET_VERSION}" ]] \
    || die "VERSION inside the archive ($(release_version "${EXTRACT}")) does not match ${TARGET_VERSION}"
pass "release contents check out"

if [[ ${VERIFY_ONLY} -eq 1 ]]; then
    pass "verify-only: release ${TARGET_VERSION} is intact. Nothing installed."
    exit 0
fi

# Everything below changes the system.
require_root "$@"
mkdir -p "${PB_LOG_DIR}"
exec > >(tee -a "${PB_LOG_DIR}/update.log") 2>&1
info "=== update ${CURRENT_VERSION:-none} -> ${TARGET_VERSION} at $(date -Is) ==="

[[ -e "${PB_ENV_FILE}" ]] || die "${PB_ENV_FILE} missing: this device is not installed. Run install.sh first."
# Legacy layout (/opt/printbar/agent, no releases/): the old agent ignores the drain flag and has no
# state file, so a safe drain and rollback are impossible. Migrate with install.sh instead.
if [[ ! -L "${PB_CURRENT}" || "$(readlink -f "${PB_CURRENT}")" != "$(readlink -f "${PB_RELEASES}")"/* ]]; then
    die "This is not a versioned install (${PB_CURRENT} is not a link into ${PB_RELEASES}). Run install.sh from the new release with a pairing code instead of printbar update."
fi
command -v systemctl >/dev/null 2>&1 || die "systemd not found"

# --- 4. build the new release at its final path (live system untouched) ---------------------------
NEW_DIR="${PB_RELEASES}/${TARGET_VERSION}"
rm -rf "${NEW_DIR}"
mkdir -p "${PB_RELEASES}"
mv "${EXTRACT}" "${NEW_DIR}"
chown -R root:root "${NEW_DIR}"
find "${NEW_DIR}" -type d -exec chmod 0755 {} +
find "${NEW_DIR}" -type f -exec chmod 0644 {} +
find "${NEW_DIR}" -type f \( -name '*.sh' -o -name 'pair.py' -o -name 'kiosk_session.py' -o -path "${NEW_DIR}/bin/printbar" \) -exec chmod 0755 {} +

new_release_cleanup() { rm -rf "${NEW_DIR}"; }
info "Building virtualenv for ${TARGET_VERSION}..."
if ! python3 -m venv --system-site-packages "${NEW_DIR}/venv" \
   || ! "${NEW_DIR}/venv/bin/pip" install --quiet -r "${NEW_DIR}/requirements.txt"; then
    new_release_cleanup; die "Could not build the new virtualenv. Nothing changed; the running agent is untouched."
fi
if ! "${NEW_DIR}/venv/bin/python" -c "import requests, psutil, dotenv, cups" 2>/dev/null; then
    new_release_cleanup; die "New release is missing required Python modules (requests/psutil/dotenv/cups). Nothing changed."
fi
for f in "${NEW_DIR}"/*.py; do
    "${NEW_DIR}/venv/bin/python" -m py_compile "${f}" || { new_release_cleanup; die "Syntax error in $(basename "${f}"). Nothing changed."; }
done
find "${NEW_DIR}" -name '__pycache__' -type d -prune -exec rm -rf {} + 2>/dev/null || true
pass "new release built and checked"

# --- 5. backup ---------------------------------------------------------------------------------------------------
STAMP="$(date +%Y%m%d-%H%M%S)"
BACKUP="${PB_BACKUP_DIR}/${STAMP}-${CURRENT_VERSION:-none}-to-${TARGET_VERSION}"
install -d -m 0700 -o root -g root "${PB_BACKUP_DIR}" "${BACKUP}"
for f in "${PB_ENV_FILE}" "${PB_KIOSK_ENV_FILE}" "${PB_UPDATE_ENV_FILE}"; do
    [[ -e "${f}" ]] && cp -p "${f}" "${BACKUP}/"
done
pass "config backed up to ${BACKUP}"

# --- 6. drain, stop, migrate, switch --------------------------------------------------------------------------
AGENT_WAS_ACTIVE=0
systemctl is-active --quiet printbar-agent.service && AGENT_WAS_ACTIVE=1

if [[ ${AGENT_WAS_ACTIVE} -eq 1 ]]; then
    install -d -m 0750 -o "${PB_SERVICE_USER}" -g "${PB_SERVICE_USER}" "${PB_DATA_DIR}"
    : > "${PB_DRAIN_FILE}"; DRAIN_SET=1
    info "Draining: the agent stops claiming new jobs and finishes the active one (max ${DRAIN_WAIT}s)..."
    waited=0
    while :; do
        active="$(agent_active_job)"
        [[ -z "${active}" || "${active}" == "None" ]] && break
        if [[ ${waited} -ge ${DRAIN_WAIT} ]]; then
            rm -f "${PB_DRAIN_FILE}"; DRAIN_SET=0
            new_release_cleanup
            die "Job ${active} is still printing after ${DRAIN_WAIT}s. Update abandoned, NOTHING changed, printing continues. Retry later."
        fi
        sleep 5; waited=$(( waited + 5 ))
        [[ $(( waited % 60 )) -eq 0 ]] && info "  still waiting for job ${active} (${waited}s)"
    done
    pass "no active print job"
fi

info "Stopping the agent (it flushes its outbox on SIGTERM)..."
systemctl stop printbar-agent.service || warn "stop returned non-zero (continuing: the unit may already be stopped)"

# Consistent DB copy now that nothing writes it. The live DB is NEVER replaced on a healthy path.
DB_FILE="${PB_DATA_DIR}/agent.db"
if [[ -f "${DB_FILE}" ]]; then
    python3 - "${DB_FILE}" "${BACKUP}/agent.db" <<'PY' || die "SQLite backup failed: aborting before any change (agent stays stopped; run: sudo systemctl start printbar-agent)"
import sqlite3, sys
src = sqlite3.connect(sys.argv[1]); dst = sqlite3.connect(sys.argv[2])
with dst:
    src.backup(dst)
ok = dst.execute("PRAGMA integrity_check").fetchone()[0]
src.close(); dst.close()
if ok != "ok":
    print("backup integrity_check:", ok, file=sys.stderr); sys.exit(1)
PY
    chmod 0600 "${BACKUP}/agent.db"
    pass "SQLite backed up and verified"
fi

OLD_TARGET=""
[[ -L "${PB_CURRENT}" ]] && OLD_TARGET="$(readlink -f "${PB_CURRENT}")"
MIGRATION_FAILED=0

rollback() {
    local why="$1"
    fail "ROLLING BACK: ${why}"
    systemctl stop printbar-agent.service 2>/dev/null || true
    if [[ ${MIGRATION_FAILED} -eq 1 && -f "${BACKUP}/agent.db" ]]; then
        cp -p "${BACKUP}/agent.db" "${DB_FILE}" && chown "${PB_SERVICE_USER}:${PB_SERVICE_USER}" "${DB_FILE}" \
            && warn "database restored from the pre-migration backup"
        rm -f "${DB_FILE}-wal" "${DB_FILE}-shm"
    fi
    if [[ -n "${OLD_TARGET}" && -d "${OLD_TARGET}" ]]; then
        set_symlink "${OLD_TARGET}" "${PB_CURRENT}"
        [[ -e "${PB_PREVIOUS}" && "$(readlink -f "${PB_PREVIOUS}")" == "$(readlink -f "${NEW_DIR}")" ]] && rm -f "${PB_PREVIOUS}"
        bash "${OLD_TARGET}/install.sh" --units-only >/dev/null 2>&1 || warn "could not re-render units for the old release"
        for f in "${BACKUP}"/*.env; do   # config is never modified by an update; restore only if it changed
            [[ -e "${f}" ]] && ! cmp -s "${f}" "${PB_CONFIG_DIR}/$(basename "${f}")" && cp -p "${f}" "${PB_CONFIG_DIR}/"
        done
    fi
    rm -f "${PB_DRAIN_FILE}"; DRAIN_SET=0
    if [[ ${AGENT_WAS_ACTIVE} -eq 1 ]]; then
        systemctl start printbar-agent.service || true
        sleep 5
        if systemctl is-active --quiet printbar-agent.service; then
            pass "previous release ${CURRENT_VERSION:-?} is running again"
        else
            fail "previous release did not start either. Inspect: journalctl -u printbar-agent -n 50 ; then: sudo printbar repair"
        fi
    fi
    new_release_cleanup
    fail "Update to ${TARGET_VERSION} FAILED and was rolled back. Backup kept in ${BACKUP}"
    exit 1
}

info "Migrating the database with the new code..."
if ! PB_CURRENT="${NEW_DIR}" pb_python_user -c "import db; db.init_db(); print('db schema ok')"; then
    MIGRATION_FAILED=1
    rollback "database migration failed"
fi

# Switch: previous <- old, current <- new (atomic symlink swaps).
[[ -n "${OLD_TARGET}" ]] && set_symlink "${OLD_TARGET}" "${PB_PREVIOUS}"
set_symlink "${NEW_DIR}" "${PB_CURRENT}"
if ! bash "${NEW_DIR}/install.sh" --units-only; then
    rollback "could not render systemd units"
fi
install -d -m 0755 /etc/systemd/system/cups.service.d
for pair in "packaging/50-printbar-cups.rules:/etc/polkit-1/rules.d/50-printbar-cups.rules" \
            "packaging/cups-printbar.conf:/etc/systemd/system/cups.service.d/printbar.conf" \
            "packaging/printbar.logrotate:/etc/logrotate.d/printbar" \
            "packaging/journald-printbar.conf:/etc/systemd/journald.conf.d/printbar.conf"; do
    src="${NEW_DIR}/${pair%%:*}"; dst="${pair#*:}"
    if [[ -f "${src}" && -d "$(dirname "${dst}")" ]]; then install -m 0644 -o root -g root "${src}" "${dst}" || warn "could not refresh ${dst}"; fi
done
systemctl daemon-reload || true
# The Chromium policy was rendered by install.sh --units-only above. Never copy the template over it: its
# placeholders are not web addresses, so the browser would block PrintBar itself.

# --- 7. start + health check ---------------------------------------------------------------------------------
rm -f "${PB_DRAIN_FILE}"; DRAIN_SET=0
START_TS="$(date +%s)"
if [[ ${AGENT_WAS_ACTIVE} -eq 1 ]] || systemctl is-enabled --quiet printbar-agent.service 2>/dev/null; then
    systemctl start printbar-agent.service || rollback "agent failed to start"
    info "Health check (up to 120 s)..."
    HEALTHY=0
    for _ in $(seq 1 60); do
        if systemctl is-active --quiet printbar-agent.service \
           && [[ "$(state_field version)" == "${TARGET_VERSION}" ]]; then
            ts="$(state_field ts)"; ts="${ts%.*}"
            if [[ "${ts}" =~ ^[0-9]+$ && ${ts} -ge ${START_TS} ]]; then HEALTHY=1; break; fi
        fi
        sleep 2
    done
    [[ ${HEALTHY} -eq 1 ]] || rollback "agent did not report healthy ${TARGET_VERSION} within 120 s"
    # Guard against a crash-loop that looks healthy for one instant.
    sleep 8
    systemctl is-active --quiet printbar-agent.service || rollback "agent crashed shortly after starting"
    pass "agent ${TARGET_VERSION} is healthy"
else
    warn "agent service was not running before the update: it was not started."
fi

if systemctl is-enabled --quiet printbar-kiosk.service 2>/dev/null; then
    # install.sh --units-only (step above) installed the .path unit; make sure it is enabled on hosts upgraded from older releases.
    [[ -e "${PB_SYSTEMD_DIR}/printbar-kiosk-maintenance.path" ]] \
        && { systemctl enable --now printbar-kiosk-maintenance.path >/dev/null 2>&1 || warn "could not enable printbar-kiosk-maintenance.path"; }
    systemctl restart printbar-kiosk.service || warn "kiosk restart failed (check: printbar logs kiosk)"
fi

# --- 8. housekeeping ---------------------------------------------------------------------------------------------
KEEP_A="$(readlink -f "${PB_CURRENT}")"; KEEP_B="$(readlink -f "${PB_PREVIOUS}" 2>/dev/null || true)"
for d in "${PB_RELEASES}"/*/; do
    d="${d%/}"; r="$(readlink -f "${d}")"
    [[ "${r}" == "${KEEP_A}" || "${r}" == "${KEEP_B}" ]] || rm -rf "${d}"
done
# keep the 5 newest backups
# shellcheck disable=SC2012
ls -1dt "${PB_BACKUP_DIR}"/*/ 2>/dev/null | tail -n +6 | while read -r old; do rm -rf "${old}"; done

pass "Update ${CURRENT_VERSION:-none} -> ${TARGET_VERSION} complete. Roll back manually with: sudo printbar repair (or point ${PB_CURRENT} at ${PB_PREVIOUS})"
