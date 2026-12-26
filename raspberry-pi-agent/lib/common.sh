#!/usr/bin/env bash
# ==============================================================================
# PrintBar shared shell helpers. Sourced (not executed) by install.sh, upgrade.sh,
# configure-printers.sh, doctor.sh and bin/printbar.
# Only functions and constants here: sourcing must have no side effects.
# ==============================================================================

PB_PREFIX="${PB_PREFIX:-/opt/printbar}"
PB_RELEASES="${PB_PREFIX}/releases"
PB_CURRENT="${PB_PREFIX}/current"
PB_PREVIOUS="${PB_PREFIX}/previous"
PB_CONFIG_DIR="${PB_CONFIG_DIR:-/etc/printbar}"
PB_ENV_FILE="${PB_ENV_FILE:-${PB_CONFIG_DIR}/printbar.env}"       # SECRETS, 0600 root:root
PB_KIOSK_ENV_FILE="${PB_KIOSK_ENV_FILE:-${PB_CONFIG_DIR}/kiosk.env}"  # non-secret, world-readable
PB_UPDATE_ENV_FILE="${PB_UPDATE_ENV_FILE:-${PB_CONFIG_DIR}/update.env}"
PB_DATA_DIR="${PB_DATA_DIR:-/var/lib/printbar}"
PB_LOG_DIR="${PB_LOG_DIR:-/var/log/printbar}"
PB_BACKUP_DIR="${PB_BACKUP_DIR:-/var/backups/printbar}"
PB_SERVICE_USER="${PB_SERVICE_USER:-printbar}"
PB_STATE_FILE="${PB_DATA_DIR}/agent.state.json"
PB_DRAIN_FILE="${PB_DATA_DIR}/drain"
PB_SYSTEMD_DIR="${PB_SYSTEMD_DIR:-/etc/systemd/system}"

# Canonical queue names. Legacy lowercase names are accepted as aliases by the agent.
PB_KYOCERA_QUEUE_DEFAULT="PRINTBAR_KYOCERA"
PB_CANON_QUEUE_DEFAULT="PRINTBAR_CANON"

if [[ -t 1 ]]; then
    _RED=$'\033[0;31m'; _GREEN=$'\033[0;32m'; _YELLOW=$'\033[1;33m'; _BLUE=$'\033[0;34m'; _NC=$'\033[0m'
else
    _RED=""; _GREEN=""; _YELLOW=""; _BLUE=""; _NC=""
fi

pass() { echo "${_GREEN}[PASS]${_NC} $*"; }
warn() { echo "${_YELLOW}[WARN]${_NC} $*" >&2; }
fail() { echo "${_RED}[FAIL]${_NC} $*" >&2; }
info() { echo "${_BLUE}[INFO]${_NC} $*"; }
die()  { fail "$*"; exit 1; }

require_root() {
    if [[ ${EUID} -ne 0 ]]; then
        die "Must be run as root: sudo $0 $*"
    fi
}

# --- env file helpers ---------------------------------------------------------

# env_get FILE KEY  -> prints the value (empty if missing). Never sources the file.
env_get() {
    local file="$1" key="$2" line
    [[ -r "${file}" ]] || return 0
    line=$(grep -E "^${key}=" "${file}" 2>/dev/null | tail -n1 || true)
    line="${line#*=}"
    line="${line%\"}"; line="${line#\"}"
    line="${line%\'}"; line="${line#\'}"
    printf '%s' "${line}"
}

# env_set FILE KEY VALUE  -> create/update KEY atomically, preserving mode and owner.
env_set() {
    local file="$1" key="$2" val="$3" tmp
    case "${val}" in *$'\n'*) die "env_set: refusing multi-line value for ${key}";; esac
    [[ -e "${file}" ]] || { install -m 0600 -o root -g root /dev/null "${file}"; }
    tmp=$(mktemp "${file}.XXXXXX")
    if grep -qE "^${key}=" "${file}"; then
        K="${key}" V="${val}" awk 'BEGIN{FS=OFS="="} $1==ENVIRON["K"]{print ENVIRON["K"] "=" ENVIRON["V"]; next} {print}' "${file}" > "${tmp}"
    else
        cat "${file}" > "${tmp}"
        printf '%s=%s\n' "${key}" "${val}" >> "${tmp}"
    fi
    chmod --reference="${file}" "${tmp}" 2>/dev/null || chmod 0600 "${tmp}"
    chown --reference="${file}" "${tmp}" 2>/dev/null || true
    mv -f "${tmp}" "${file}"
}

# env_set_default FILE KEY VALUE -> only if KEY is absent or empty (never clobbers operator edits).
env_set_default() {
    local file="$1" key="$2" val="$3"
    if [[ -z "$(env_get "${file}" "${key}")" ]]; then
        env_set "${file}" "${key}" "${val}"
    fi
}

# queue_host QUEUE -> host in the address a CUPS queue prints to (empty if none or USB).
queue_host() {
    lpstat -v "$1" 2>/dev/null | sed -n -E 's#^device for [^:]*: *(ipps?|socket|https?|lpd)://([^/:]+).*#\2#p' | head -n1
}

# --- validation helpers -------------------------------------------------------

valid_version() { [[ "${1:-}" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]; }

release_version() {  # release_version DIR -> contents of DIR/VERSION or empty
    local f="$1/VERSION"
    [[ -r "${f}" ]] && tr -d '[:space:]' < "${f}" || true
}

# verify_sha256 FILE SUMS_FILE NAME
# Succeeds only if SUMS_FILE has a line "<64 hex>  NAME" and FILE hashes to it. Anything else fails.
verify_sha256() {
    local file="$1" sums="$2" name="$3" expected actual
    [[ -r "${file}" && -r "${sums}" ]] || return 1
    expected=$(awk -v n="${name}" '{ f=$2; sub(/^\*/, "", f); if (f==n) { print tolower($1); exit } }' "${sums}")
    [[ "${expected}" =~ ^[0-9a-f]{64}$ ]] || return 1
    actual=$(sha256sum "${file}" | awk '{print tolower($1)}')
    [[ -n "${actual}" && "${actual}" == "${expected}" ]]
}

# tar_is_safe ARCHIVE -> no absolute paths, no '..' components, no device/link escapes.
tar_is_safe() {
    local archive="$1" listing
    listing=$(tar -tzf "${archive}" 2>/dev/null) || return 1
    [[ -n "${listing}" ]] || return 1
    if grep -qE '(^/|(^|/)\.\.(/|$))' <<<"${listing}"; then return 1; fi
    return 0
}

# --- agent state --------------------------------------------------------------

# state_field KEY -> value from agent.state.json (empty if unreadable). Uses python3 only.
state_field() {
    [[ -r "${PB_STATE_FILE}" ]] || return 0
    python3 - "${PB_STATE_FILE}" "$1" <<'PY' 2>/dev/null || true
import json, sys
try:
    v = json.load(open(sys.argv[1])).get(sys.argv[2])
except Exception:
    v = None
print("" if v is None else v)
PY
}

state_age_seconds() {  # age of agent.state.json "ts" in seconds, 999999 if unknown
    local ts now
    ts=$(state_field ts)
    now=$(date +%s)
    if [[ "${ts}" =~ ^[0-9]+(\.[0-9]+)?$ ]]; then
        echo $(( now - ${ts%.*} ))
    else
        echo 999999
    fi
}

agent_active_job() { state_field active_job; }

# Run a python snippet as the service user with NON-secret config only.
# pb_python_user ARGS...   (e.g. -c "code")
pb_python_user() {
    local py="${PB_CURRENT}/venv/bin/python"
    [[ -x "${py}" ]] || py=python3
    local kq cq kip cip
    kq=$(env_get "${PB_ENV_FILE}" KYOCERA_QUEUE); cq=$(env_get "${PB_ENV_FILE}" CANON_QUEUE)
    kip=$(env_get "${PB_ENV_FILE}" KYOCERA_IP);   cip=$(env_get "${PB_ENV_FILE}" CANON_IP)
    # Run from / : the caller's working directory (e.g. a 0700 home directory on Raspberry Pi OS Trixie)
    # may be unreadable for the service user, and python-dotenv's find_dotenv() then fails at import.
    ( cd / && runuser -u "${PB_SERVICE_USER}" -- env \
        PYTHONPATH="${PB_CURRENT}" \
        LOCAL_DATA_DIR="${PB_DATA_DIR}" DOCUMENT_STORAGE_DIR="${PB_DATA_DIR}/jobs" \
        KYOCERA_QUEUE="${kq:-${PB_KYOCERA_QUEUE_DEFAULT}}" CANON_QUEUE="${cq:-${PB_CANON_QUEUE_DEFAULT}}" \
        KYOCERA_IP="${kip}" CANON_IP="${cip}" \
        BOARD_ENABLED="$(env_get "${PB_ENV_FILE}" BOARD_ENABLED)" \
        FLAP_ENABLED="$(env_get "${PB_ENV_FILE}" FLAP_ENABLED)" \
        "${py}" "$@" )
}

# Atomic symlink switch: set_symlink TARGET LINK
set_symlink() {
    local target="$1" link="$2" tmp
    tmp="${link}.tmp.$$"
    ln -sfn "${target}" "${tmp}"
    mv -Tf "${tmp}" "${link}"
}
