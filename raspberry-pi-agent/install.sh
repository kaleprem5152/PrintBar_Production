#!/usr/bin/env bash
# ==============================================================================
# PrintBar Raspberry Pi installer. Idempotent: safe to re-run on a working install.
#
#   sudo ./install.sh --server https://YOUR-PRINTBAR-HOST --pairing-code ABCD-EFGH-JKLM [options]
#
# Run it from an extracted release tarball (or the raspberry-pi-agent/ source directory).
#
# Options
#   --server URL            PrintBar backend URL (or env PRINTBAR_SERVER_URL). No default.
#   --pairing-code CODE     Admin-issued single-use pairing code (or env PRINTBAR_PAIRING_CODE;
#                           prompted for on a terminal if absent). Not needed if already paired.
#   --kiosk-user USER       Desktop user that runs the kiosk browser (default: $SUDO_USER or "pi").
#   --kyocera-ip IP         Kyocera (B&W) printer address (else discovered; warns if not found).
#   --canon-ip IP           Canon (colour) printer address (else discovered; warns if not found).
#   --skip-kiosk            Do not install the kiosk browser unit.
#   --skip-pairing          Install without pairing (agent starts DEGRADED until `printbar pair`).
#   --skip-printers         Do not touch CUPS queues.
#   --allow-insecure        Allow pairing over plain http (LAN test only).
#   --cabinet-sensor TYPE   Cabinet temperature sensor: ds18b20 (default) or dht11. Saved as FAN_TEMP_SOURCE.
#   --skip-onewire          Do not touch the cabinet sensor overlay (1-Wire / DHT11) in config.txt.
#   --units-only            Re-render and reload the systemd units only (used by `printbar repair`).
#   -y, --yes               Never prompt.
#   -h, --help              This text.
#
# Hardware-dependent steps (CUPS queues, USB/network printers, raspi-config autologin, Chromium on the
# Pi desktop) are UNVERIFIED until run on a real Pi: see "Real-Pi verification checklist" in README.md.
# ==============================================================================
set -euo pipefail

SELF_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=lib/common.sh
source "${SELF_DIR}/lib/common.sh"

SERVER_URL="${PRINTBAR_SERVER_URL:-}"
PAIRING_CODE="${PRINTBAR_PAIRING_CODE:-}"
KIOSK_USER_ARG="${KIOSK_USER:-}"
K_IP="${KYOCERA_IP:-}"; C_IP="${CANON_IP:-}"
SKIP_KIOSK=0; SKIP_PAIRING=0; SKIP_PRINTERS=0; ALLOW_INSECURE=0; UNITS_ONLY=0; ASSUME_YES=0; SKIP_ONEWIRE=0
ONEWIRE_REBOOT=0
CABINET_SENSOR=""

usage() { sed -n '2,31p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'; }

while [[ $# -gt 0 ]]; do
    case "$1" in
        --server)         shift; SERVER_URL="${1:-}" ;;
        --pairing-code)   shift; PAIRING_CODE="${1:-}" ;;
        --kiosk-user)     shift; KIOSK_USER_ARG="${1:-}" ;;
        --kyocera-ip)     shift; K_IP="${1:-}" ;;
        --canon-ip)       shift; C_IP="${1:-}" ;;
        --skip-kiosk)     SKIP_KIOSK=1 ;;
        --skip-pairing)   SKIP_PAIRING=1 ;;
        --skip-printers)  SKIP_PRINTERS=1 ;;
        --allow-insecure) ALLOW_INSECURE=1 ;;
        --cabinet-sensor) shift; CABINET_SENSOR="${1:-}" ;;
        --skip-onewire)   SKIP_ONEWIRE=1 ;;
        --units-only)     UNITS_ONLY=1 ;;
        -y|--yes)         ASSUME_YES=1 ;;
        -h|--help)        usage; exit 0 ;;
        *) die "unknown option: $1 (see --help)" ;;
    esac
    shift
done

case "${CABINET_SENSOR}" in ""|ds18b20|dht11) ;; *) die "--cabinet-sensor must be ds18b20 or dht11" ;; esac

VERSION_STR="$(release_version "${SELF_DIR}")"
valid_version "${VERSION_STR}" || die "VERSION file missing or malformed in ${SELF_DIR} (expected X.Y.Z): incomplete release"

# --- rendering helpers (also used by --units-only) ------------------------------

render_template() {  # render_template SRC DEST AGENT_DIR
    local src="$1" dest="$2" agent_dir="$3" tmp
    tmp="$(mktemp "${dest}.XXXXXX")"
    sed \
        -e "s|@SERVICE_USER@|${PB_SERVICE_USER}|g" \
        -e "s|@AGENT_DIR@|${agent_dir}|g" \
        -e "s|@DATA_DIR@|${PB_DATA_DIR}|g" \
        -e "s|@LOG_DIR@|${PB_LOG_DIR}|g" \
        -e "s|@KIOSK_USER@|${KIOSK_USER_RESOLVED:-pi}|g" \
        -e "s|@KIOSK_HOME@|${KIOSK_HOME_RESOLVED:-/home/pi}|g" \
        -e "s|@KIOSK_UID@|${KIOSK_UID_RESOLVED:-1000}|g" \
        "${src}" > "${tmp}"
    chmod 0644 "${tmp}"
    mv -f "${tmp}" "${dest}"
}

resolve_kiosk_user() {
    KIOSK_USER_RESOLVED="${KIOSK_USER_ARG:-$(env_get "${PB_KIOSK_ENV_FILE}" KIOSK_USER)}"
    [[ -n "${KIOSK_USER_RESOLVED}" ]] || KIOSK_USER_RESOLVED="${SUDO_USER:-}"
    [[ -n "${KIOSK_USER_RESOLVED}" && "${KIOSK_USER_RESOLVED}" != "root" ]] || KIOSK_USER_RESOLVED="pi"
    if id "${KIOSK_USER_RESOLVED}" >/dev/null 2>&1; then
        KIOSK_UID_RESOLVED="$(id -u "${KIOSK_USER_RESOLVED}")"
        KIOSK_HOME_RESOLVED="$(getent passwd "${KIOSK_USER_RESOLVED}" | cut -d: -f6)"
    else
        KIOSK_UID_RESOLVED=1000; KIOSK_HOME_RESOLVED="/home/${KIOSK_USER_RESOLVED}"
    fi
}

install_chromium_policy() {
    # Renders packaging/chromium-policy-printbar.json: the URL allowlist is the PrintBar origin (from
    # CLOUD_API_URL) plus the payment origins already listed in the template, plus optional extras from
    # PB_KIOSK_EXTRA_ORIGINS (space separated https origins). Everything else is blocked by the policy.
    local src="${SELF_DIR}/packaging/chromium-policy-printbar.json" url origin="" extra="" o tmp offline
    [[ -e "${PB_CURRENT}/packaging/chromium-policy-printbar.json" ]] && src="${PB_CURRENT}/packaging/chromium-policy-printbar.json"
    offline="file:///usr/share/printbar/kiosk/offline.html"
    url="${SERVER_URL:-}"
    [[ -n "${url}" ]] || url="$(env_get "${PB_ENV_FILE}" CLOUD_API_URL)"
    if [[ "${url}" =~ ^(https?://[A-Za-z0-9.-]+(:[0-9]+)?)(/.*)?$ ]]; then
        origin="${BASH_REMATCH[1]}"
    else
        warn "CLOUD_API_URL is empty or malformed: the kiosk browser policy will block EVERY site until you re-run 'sudo printbar repair'"
    fi
    for o in ${PB_KIOSK_EXTRA_ORIGINS:-}; do
        if [[ "${o}" =~ ^https://[A-Za-z0-9.-]+(:[0-9]+)?$ ]]; then
            extra="${extra:+${extra}\", \"}${o}"
        else
            warn "ignoring malformed PB_KIOSK_EXTRA_ORIGINS entry '${o}' (expected https://host[:port])"
        fi
    done
    tmp="$(mktemp)"
    sed -e "s|@KIOSK_ORIGIN@|${origin:-${offline}}|g" \
        -e "s|@KIOSK_EXTRA_ORIGINS@|${extra:-${offline}}|g" "${src}" > "${tmp}"
    install -d -m 0755 /etc/chromium/policies/managed /usr/share/printbar/kiosk
    install -m 0644 -o root -g root "${tmp}" /etc/chromium/policies/managed/printbar.json
    # Snap/other layouts read /etc/chromium-browser/policies too.
    if [[ -d /etc/chromium-browser ]]; then
        install -d -m 0755 /etc/chromium-browser/policies/managed
        install -m 0644 -o root -g root "${tmp}" /etc/chromium-browser/policies/managed/printbar.json
    fi
    rm -f "${tmp}"
    if [[ -r "$(dirname "${src}")/offline.html" ]]; then
        install -m 0644 -o root -g root "$(dirname "${src}")/offline.html" /usr/share/printbar/kiosk/offline.html
    fi
}

# Cabinet cooling: the sensor's DATA line is GPIO4 (physical pin 7, 4.7k pull-up to 3.3V) for both supported
# sensors, and each needs its own kernel overlay: ds18b20 -> w1-gpio, dht11 -> dht11. Two overlays cannot share
# the pin, so an overlay of the OTHER sensor on GPIO4 is commented out. Idempotent, after a timestamped backup.
# Takes effect after a reboot. Never fails the install.
configure_onewire() {
    local src cfg="" c want other label line conflict have
    src="$(env_get "${PB_ENV_FILE}" FAN_TEMP_SOURCE)"; src="${src:-ds18b20}"; src="${src,,}"
    case "${src}" in
        ds18b20) want="w1-gpio"; other="dht11";   label="1-Wire" ;;
        dht11)   want="dht11";   other="w1-gpio"; label="DHT11 driver" ;;
        *) info "FAN_TEMP_SOURCE=${src}: no cabinet sensor overlay needed (not enabling 1-Wire)"; return 0 ;;
    esac
    for c in ${PB_BOOT_CONFIG:-} /boot/firmware/config.txt /boot/config.txt; do
        if [[ -f "${c}" ]]; then cfg="${c}"; break; fi
    done
    if [[ -z "${cfg}" ]]; then
        warn "config.txt not found: add 'dtoverlay=${want},gpiopin=4' to it by hand, then reboot"
        return 0
    fi
    # Both overlays default to GPIO4 when no gpiopin is given.
    conflict="^[[:space:]]*dtoverlay=${other}([[:space:]]*|,gpiopin=4([^0-9].*)?)\$"
    have="$(grep -E "^[[:space:]]*dtoverlay=${want}(,|[[:space:]]|\$)" "${cfg}" | head -n1 | tr -d '[:space:]' || true)"
    if [[ -n "${have}" ]] && ! grep -Eq "${conflict}" "${cfg}"; then
        if [[ "${have}" == "dtoverlay=${want}" || "${have}" =~ gpiopin=4(,|$) ]]; then
            pass "${label} already enabled in ${cfg} (${have})"
        else
            warn "${label} is enabled on a different pin in ${cfg} (${have}); the PrintBar wiring uses GPIO4 (physical pin 7)"
        fi
        return 0
    fi
    cp -a "${cfg}" "${cfg}.printbar-bak.$(date +%Y%m%d%H%M%S)" || { warn "could not back up ${cfg}; ${label} NOT enabled"; return 0; }
    if grep -Eq "${conflict}" "${cfg}"; then
        sed -i -E "s/${conflict}/# disabled by PrintBar (GPIO4 is used by ${src}): &/" "${cfg}" \
            || { warn "could not edit ${cfg}; ${label} NOT enabled"; return 0; }
        ONEWIRE_REBOOT=1
        info "disabled the ${other} overlay on GPIO4 in ${cfg}"
    fi
    [[ -z "${have}" ]] || { pass "${label} already enabled in ${cfg} (${have})"; return 0; }
    line="dtoverlay=${want},gpiopin=4"
    if printf '\n[all]\n# PrintBar: %s cabinet temperature sensor, DATA on GPIO4 (physical pin 7)\n%s\n' "${src^^}" "${line}" >> "${cfg}"; then
        ONEWIRE_REBOOT=1
        pass "${label} enabled in ${cfg} (${line}): REBOOT REQUIRED before the cabinet sensor appears"
    else
        warn "could not write ${cfg}; add '${line}' to it by hand"
    fi
}

install_units() {
    local agent_dir="${PB_CURRENT}"
    # --units-only from a source checkout (no /opt/printbar yet) renders against this directory.
    [[ -e "${PB_CURRENT}" ]] || agent_dir="${SELF_DIR}"
    render_template "${SELF_DIR}/printbar-agent.service" "${PB_SYSTEMD_DIR}/printbar-agent.service" "${agent_dir}"
    if [[ ${SKIP_KIOSK} -eq 0 ]]; then
        resolve_kiosk_user
        render_template "${SELF_DIR}/printbar-kiosk.service" "${PB_SYSTEMD_DIR}/printbar-kiosk.service" "${agent_dir}"
        # Starts the kiosk again when /etc/printbar/kiosk-maintenance is removed (no placeholders: plain copy).
        install -m 0644 -o root -g root "${SELF_DIR}/printbar-kiosk-maintenance.path" "${PB_SYSTEMD_DIR}/printbar-kiosk-maintenance.path"
        install_chromium_policy
    fi
    systemctl daemon-reload
    if [[ ${SKIP_KIOSK} -eq 0 ]]; then
        systemctl enable --now printbar-kiosk-maintenance.path >/dev/null 2>&1 \
            || warn "could not enable printbar-kiosk-maintenance.path: after maintenance run 'sudo systemctl start printbar-kiosk'"
    fi
    pass "systemd units rendered"
}

if [[ ${UNITS_ONLY} -eq 1 ]]; then
    require_root "$@"
    [[ -e "${PB_SYSTEMD_DIR}/printbar-kiosk.service" ]] || SKIP_KIOSK=1
    install_units
    exit 0
fi

require_root "$@"

# --- logging: everything goes to the install log too ------------------------------
mkdir -p "${PB_LOG_DIR}"
INSTALL_LOG="${PB_LOG_DIR}/install.log"
exec > >(tee -a "${INSTALL_LOG}") 2>&1
info "PrintBar installer ${VERSION_STR} (log: ${INSTALL_LOG})"

# --- 0. preflight: decide everything that can fail EARLY, before changing the system --------
command -v apt-get >/dev/null 2>&1 || die "apt-get not found: this installer supports Raspberry Pi OS / Debian only"
command -v systemctl >/dev/null 2>&1 || die "systemd not found"

ALREADY_PAIRED=0
if [[ -n "$(env_get "${PB_ENV_FILE}" DEVICE_AUTH_SECRET)" && "$(env_get "${PB_ENV_FILE}" PRINTBAR_AUTH_VERSION)" == "2" ]]; then
    ALREADY_PAIRED=1
fi

if [[ -z "${SERVER_URL}" ]]; then
    SERVER_URL="$(env_get "${PB_ENV_FILE}" CLOUD_API_URL)"
fi

NEED_PAIRING=0
if [[ ${ALREADY_PAIRED} -eq 0 && ${SKIP_PAIRING} -eq 0 ]]; then
    NEED_PAIRING=1
    [[ -n "${SERVER_URL}" ]] || die "No backend URL. Pass --server https://YOUR-PRINTBAR-HOST or set PRINTBAR_SERVER_URL (there is deliberately no default)."
    if [[ -z "${PAIRING_CODE}" ]]; then
        if [[ -t 0 && ${ASSUME_YES} -eq 0 ]]; then
            read -r -s -p "Pairing code (issued by an admin in the PrintBar dashboard): " PAIRING_CODE
            echo
        fi
    fi
    [[ -n "${PAIRING_CODE}" ]] || die "No pairing code. Ask an admin to issue one, then pass --pairing-code CODE or set PRINTBAR_PAIRING_CODE. (Use --skip-pairing to install now and run 'sudo printbar pair CODE --server URL' later.)"
fi
[[ ${ALREADY_PAIRED} -eq 1 ]] && info "Device already paired: keeping existing credentials (no re-pair)."
[[ ${SKIP_PAIRING} -eq 1 && ${ALREADY_PAIRED} -eq 0 ]] && warn "Skipping pairing: the agent will run DEGRADED (no cloud calls) until you run: sudo printbar pair CODE --server URL"

resolve_kiosk_user
if [[ ${SKIP_KIOSK} -eq 0 ]] && ! id "${KIOSK_USER_RESOLVED}" >/dev/null 2>&1; then
    die "Kiosk user '${KIOSK_USER_RESOLVED}' does not exist. Pass --kiosk-user USER (the desktop login user) or --skip-kiosk."
fi

# --- 1. packages ----------------------------------------------------------------------------------
info "Installing system packages (apt)..."
export DEBIAN_FRONTEND=noninteractive
apt-get update -y
PKGS=(python3 python3-venv python3-pip python3-cups cups cups-client cups-ipp-utils cups-filters
      usbutils avahi-daemon curl ca-certificates sqlite3 polkitd)
# polkitd is named policykit-1 on older releases: install whichever exists.
if ! apt-cache show polkitd >/dev/null 2>&1; then
    PKGS=("${PKGS[@]/polkitd/policykit-1}")
fi
# Cooling hardware: lgpio drives the fan relay on the Pi 5; gpiod provides `gpiodetect` for commissioning.
for p in python3-lgpio gpiod; do
    if apt-cache show "${p}" >/dev/null 2>&1; then PKGS+=("${p}"); else warn "apt package ${p} not available (fan relay control needs python3-lgpio on a Pi 5)"; fi
done
if [[ ${SKIP_KIOSK} -eq 0 ]]; then
    PKGS+=(unclutter)
    if apt-cache show chromium >/dev/null 2>&1; then PKGS+=(chromium); else PKGS+=(chromium-browser); fi
fi
apt-get install -y --no-install-recommends "${PKGS[@]}"
pass "packages installed"

# --- 2. service user, directories, permissions --------------------------------------------------
if ! id "${PB_SERVICE_USER}" >/dev/null 2>&1; then
    useradd --system --home-dir "${PB_DATA_DIR}" --shell /usr/sbin/nologin "${PB_SERVICE_USER}"
fi
# lp group: submit/cancel jobs and read CUPS state.
usermod -aG lp "${PB_SERVICE_USER}"
getent group lpadmin >/dev/null 2>&1 && usermod -aG lpadmin "${PB_SERVICE_USER}"

install -d -m 0755 -o root -g root "${PB_PREFIX}" "${PB_RELEASES}"
install -d -m 0755 -o root -g root "${PB_CONFIG_DIR}"
install -d -m 0750 -o "${PB_SERVICE_USER}" -g "${PB_SERVICE_USER}" "${PB_DATA_DIR}"
install -d -m 0750 -o "${PB_SERVICE_USER}" -g "${PB_SERVICE_USER}" "${PB_LOG_DIR}"
install -d -m 0700 -o root -g root "${PB_BACKUP_DIR}"
pass "user and directories ready"

# --- 3. release: copy, venv, dependencies, import check ----------------------------------------
REL_DIR="${PB_RELEASES}/${VERSION_STR}"
RESOLVED_SELF="$(readlink -f "${SELF_DIR}")"
RESOLVED_REL="$(readlink -f "${REL_DIR}" 2>/dev/null || echo "${REL_DIR}")"
if [[ "${RESOLVED_SELF}" != "${RESOLVED_REL}" ]]; then
    info "Copying agent ${VERSION_STR} to ${REL_DIR}"
    STAGE="${REL_DIR}.staging.$$"
    rm -rf "${STAGE}"
    mkdir -p "${STAGE}"
    # Copy only runtime files: never tests, local data, caches, virtualenvs, or env files.
    ( cd "${SELF_DIR}" && tar --exclude='./tests' --exclude='./data' --exclude='./venv' \
          --exclude='__pycache__' --exclude='*.pyc' --exclude='./.env' --exclude='./.pytest_cache' \
          --exclude='./release/out' -cf - . ) | tar -xf - -C "${STAGE}"
    # Keep an existing venv of the same version (re-run) to avoid a pointless rebuild.
    if [[ -d "${REL_DIR}/venv" ]]; then mv "${REL_DIR}/venv" "${STAGE}/venv"; fi
    rm -rf "${REL_DIR}.old" 2>/dev/null || true
    [[ -e "${REL_DIR}" ]] && mv "${REL_DIR}" "${REL_DIR}.old"
    mv "${STAGE}" "${REL_DIR}"
    rm -rf "${REL_DIR}.old"
fi
chown -R root:root "${REL_DIR}"
# Skip the kept venv (re-run): resetting its files to 0644 would strip the exec bit from venv/bin/pip and friends.
find "${REL_DIR}" -path "${REL_DIR}/venv" -prune -o -type d -exec chmod 0755 {} +
find "${REL_DIR}" -path "${REL_DIR}/venv" -prune -o -type f -exec chmod 0644 {} +
find "${REL_DIR}" -path "${REL_DIR}/venv" -prune -o -type f \( -name '*.sh' -o -name 'pair.py' -o -name 'kiosk_session.py' -o -path "${REL_DIR}/bin/printbar" \) -exec chmod 0755 {} +

if [[ ! -x "${REL_DIR}/venv/bin/python" ]]; then
    info "Creating virtualenv (with system site-packages so python3-cups is visible)..."
    python3 -m venv --system-site-packages "${REL_DIR}/venv"
fi
info "Installing Python dependencies..."
"${REL_DIR}/venv/bin/pip" install --quiet --upgrade pip
if ! "${REL_DIR}/venv/bin/pip" install --quiet -r "${REL_DIR}/requirements.txt"; then
    warn "pip install failed (often pycups needing a compiler). Installing build dependencies and retrying..."
    apt-get install -y --no-install-recommends libcups2-dev python3-dev gcc
    "${REL_DIR}/venv/bin/pip" install --quiet -r "${REL_DIR}/requirements.txt"         || die "Python dependencies could not be installed (see pip output above)."
fi

if ! "${REL_DIR}/venv/bin/python" -c "import cups" >/dev/null 2>&1; then
    warn "'import cups' failed. Trying to build pycups from source (needs a compiler and libcups2-dev)..."
    apt-get install -y --no-install-recommends libcups2-dev python3-dev gcc
    "${REL_DIR}/venv/bin/pip" install --quiet "pycups>=2.0.1" \
        || die "pycups could not be installed. Install the OS package: sudo apt-get install python3-cups"
fi
"${REL_DIR}/venv/bin/python" - <<'PY' || die "Dependency check failed: a required Python module cannot be imported (see message above)"
import importlib, sys
missing = []
for m in ("requests", "psutil", "dotenv", "cups"):
    try:
        importlib.import_module(m)
    except Exception as e:  # noqa
        missing.append(f"{m}: {e}")
if missing:
    print("missing modules:\n  " + "\n  ".join(missing), file=sys.stderr)
    sys.exit(1)
PY
pass "release ${VERSION_STR} installed in ${REL_DIR}"

# --- 4. config files (no secrets are ever invented) --------------------------------------------
[[ -e "${PB_ENV_FILE}" ]] || install -m 0600 -o root -g root /dev/null "${PB_ENV_FILE}"
chmod 0600 "${PB_ENV_FILE}"; chown root:root "${PB_ENV_FILE}"
env_set_default "${PB_ENV_FILE}" KYOCERA_QUEUE "${PB_KYOCERA_QUEUE_DEFAULT}"
env_set_default "${PB_ENV_FILE}" CANON_QUEUE "${PB_CANON_QUEUE_DEFAULT}"
env_set_default "${PB_ENV_FILE}" LOCAL_DATA_DIR "${PB_DATA_DIR}"
env_set_default "${PB_ENV_FILE}" DOCUMENT_STORAGE_DIR "/run/printbar/jobs"
# Legacy installs stored customer documents on the SD card: move them to tmpfs.
if [[ "$(env_get "${PB_ENV_FILE}" DOCUMENT_STORAGE_DIR)" == "${PB_DATA_DIR}/jobs" ]]; then
    env_set "${PB_ENV_FILE}" DOCUMENT_STORAGE_DIR "/run/printbar/jobs"
    warn "DOCUMENT_STORAGE_DIR moved from ${PB_DATA_DIR}/jobs to /run/printbar/jobs (tmpfs)."
fi
env_set_default "${PB_ENV_FILE}" PRODUCTION_MODE "true"
[[ -n "${SERVER_URL}" ]] && env_set "${PB_ENV_FILE}" CLOUD_API_URL "${SERVER_URL%/}"
[[ -n "${K_IP}" ]] && env_set "${PB_ENV_FILE}" KYOCERA_IP "${K_IP}"
[[ -n "${C_IP}" ]] && env_set "${PB_ENV_FILE}" CANON_IP "${C_IP}"
[[ -n "${CABINET_SENSOR}" ]] && env_set "${PB_ENV_FILE}" FAN_TEMP_SOURCE "${CABINET_SENSOR}"

# kiosk.env is readable by the kiosk user and holds NO secret.
[[ -e "${PB_KIOSK_ENV_FILE}" ]] || install -m 0644 -o root -g root /dev/null "${PB_KIOSK_ENV_FILE}"
chmod 0644 "${PB_KIOSK_ENV_FILE}"
env_set "${PB_KIOSK_ENV_FILE}" KIOSK_USER "${KIOSK_USER_RESOLVED}"
# update.env: where `printbar update` fetches releases. Never defaulted to a real-looking URL.
[[ -e "${PB_UPDATE_ENV_FILE}" ]] || install -m 0600 -o root -g root /dev/null "${PB_UPDATE_ENV_FILE}"
chmod 0600 "${PB_UPDATE_ENV_FILE}"
if [[ -n "${PRINTBAR_RELEASE_BASE_URL:-}" ]]; then env_set "${PB_UPDATE_ENV_FILE}" PRINTBAR_RELEASE_BASE_URL "${PRINTBAR_RELEASE_BASE_URL}"; fi
pass "config files ready (${PB_ENV_FILE} is 0600 root:root)"

# --- 5. activate release (atomic), database init ---------------------------------------------------
OLD_TARGET=""
[[ -L "${PB_CURRENT}" ]] && OLD_TARGET="$(readlink -f "${PB_CURRENT}")"
if [[ -n "${OLD_TARGET}" && "${OLD_TARGET}" != "$(readlink -f "${REL_DIR}")" ]]; then
    set_symlink "${OLD_TARGET}" "${PB_PREVIOUS}"
fi
set_symlink "${REL_DIR}" "${PB_CURRENT}"

info "Initialising / migrating the local database..."
pb_python_user -c "import db; db.init_db(); print('db schema ok')" \
    || die "Database initialisation failed (see message above)"

# Install the CLI (launcher falls back to the previous release if current is broken).
cat > /usr/local/bin/printbar <<'LAUNCHER'
#!/usr/bin/env bash
for d in /opt/printbar/current /opt/printbar/previous; do
    if [[ -x "$d/bin/printbar" ]]; then exec "$d/bin/printbar" "$@"; fi
done
echo "printbar: no usable release under /opt/printbar (re-run install.sh)" >&2
exit 1
LAUNCHER
chmod 0755 /usr/local/bin/printbar
pass "CLI installed: /usr/local/bin/printbar"

# --- 6. pairing (fail clearly) ---------------------------------------------------------------------
if [[ ${NEED_PAIRING} -eq 1 ]]; then
    info "Pairing this device with ${SERVER_URL} ..."
    PAIR_ARGS=(--server "${SERVER_URL}" --env-file "${PB_ENV_FILE}")
    [[ ${ALLOW_INSECURE} -eq 1 ]] && PAIR_ARGS+=(--allow-insecure)
    PAIR_TMP="$(mktemp -d)"
    set +e
    # The code is passed through the environment-free argv of a short-lived child; it is single use.
    PYTHONPATH="${PB_CURRENT}" LOCAL_DATA_DIR="${PAIR_TMP}" DOCUMENT_STORAGE_DIR="${PAIR_TMP}/jobs" \
        "${PB_CURRENT}/venv/bin/python" "${PB_CURRENT}/pair.py" "${PAIR_ARGS[@]}" --code "${PAIRING_CODE}"
    PAIR_RC=$?
    set -e
    rm -rf "${PAIR_TMP}"
    PAIRING_CODE=""
    case "${PAIR_RC}" in
        0) pass "paired: credentials saved to ${PB_ENV_FILE} (0600)" ;;
        2) die "Pairing was REFUSED by the server (wrong, expired or already used code). Ask an admin for a new code and re-run this installer." ;;
        3) die "The credential was saved but the authenticated test call failed (server unreachable or clock skew?). Fix connectivity, then run: sudo printbar repair" ;;
        *) die "Pairing failed (exit ${PAIR_RC}): check the URL, network and the message above, then re-run." ;;
    esac
fi
chmod 0600 "${PB_ENV_FILE}"; chown root:root "${PB_ENV_FILE}"

# --- 7. CUPS and printers ---------------------------------------------------------------------------
if [[ ${SKIP_PRINTERS} -eq 0 ]]; then
    systemctl enable --now cups >/dev/null 2>&1 || warn "could not enable/start cups"
    # Job files must not linger on the SD card, and the Pi must not be an open print server.
    cupsctl PreserveJobFiles=No --no-share-printers --no-remote-admin --no-remote-any \
        || warn "cupsctl failed: check /etc/cups/cupsd.conf manually (UNVERIFIED on this OS release)"
    CP_ARGS=(--auto)
    [[ -n "${K_IP}" ]] && CP_ARGS+=(--kyocera-ip "${K_IP}")
    [[ -n "${C_IP}" ]] && CP_ARGS+=(--canon-ip "${C_IP}")
    if ! bash "${PB_CURRENT}/configure-printers.sh" "${CP_ARGS[@]}"; then
        warn "Printer configuration did not complete. The agent still starts; run 'sudo printbar repair' once the printers are online."
    fi
else
    info "Skipping printer configuration (--skip-printers)"
fi

# The agent restarts CUPS through polkit (NoNewPrivileges blocks sudo). Remove the old sudoers rule.
install -d -m 0755 /etc/polkit-1/rules.d
install -m 0644 -o root -g root "${PB_CURRENT}/packaging/50-printbar-cups.rules" /etc/polkit-1/rules.d/50-printbar-cups.rules
rm -f /etc/sudoers.d/printbar-cups /etc/sudoers.d/printbar

# --- 8. logging config ------------------------------------------------------------------------------
install -m 0644 -o root -g root "${PB_CURRENT}/packaging/printbar.logrotate" /etc/logrotate.d/printbar
install -d -m 0755 /etc/systemd/journald.conf.d
install -m 0644 -o root -g root "${PB_CURRENT}/packaging/journald-printbar.conf" /etc/systemd/journald.conf.d/printbar.conf
systemctl restart systemd-journald >/dev/null 2>&1 || true

# --- 8b. cooling: kernel overlay for the cabinet sensor (DS18B20 or DHT11) ------------------------
if [[ ${SKIP_ONEWIRE} -eq 0 ]]; then
    configure_onewire
else
    info "Skipping cabinet sensor overlay (--skip-onewire)"
fi

# --- 9. systemd units, start agent -----------------------------------------------------------------------
# Fan relay GPIO (Pi 5, lgpio): the agent user needs the 'gpio' group. Only when the group exists (Pi OS);
# a missing group must never break the install. Takes effect when the agent restarts just below.
if getent group gpio >/dev/null 2>&1; then
    usermod -aG gpio "${PB_SERVICE_USER}" 2>/dev/null || warn "could not add ${PB_SERVICE_USER} to group gpio (fan relay control needs it)"
fi
# Control board on USB (/dev/ttyACM*): owned by group dialout.
if getent group dialout >/dev/null 2>&1; then
    usermod -aG dialout "${PB_SERVICE_USER}" 2>/dev/null || warn "could not add ${PB_SERVICE_USER} to group dialout (the control board needs it)"
fi
install_units
systemctl enable printbar-agent.service >/dev/null
START_TS="$(date +%s)"
systemctl restart printbar-agent.service
info "Waiting for the agent to report healthy (up to 90 s)..."
HEALTHY=0
for _ in $(seq 1 45); do
    if systemctl is-active --quiet printbar-agent.service \
       && [[ "$(state_field version)" == "${VERSION_STR}" ]]; then
        ts="$(state_field ts)"; ts="${ts%.*}"
        if [[ "${ts}" =~ ^[0-9]+$ && ${ts} -ge ${START_TS} ]]; then HEALTHY=1; break; fi
    fi
    sleep 2
done
if [[ ${HEALTHY} -eq 1 ]]; then
    pass "agent ${VERSION_STR} is running"
    [[ "$(state_field degraded)" == "True" || "$(state_field degraded)" == "true" ]] && warn "agent is DEGRADED (see: printbar status). Usually: not paired, or weak secret."
else
    fail "agent did not become healthy. Last log lines:"
    journalctl -u printbar-agent -n 25 --no-pager || true
    die "Installation incomplete. Fix the error above, then re-run this installer (it is safe to re-run)."
fi

# --- 10. kiosk -----------------------------------------------------------------------------------------------
if [[ ${SKIP_KIOSK} -eq 0 ]]; then
    install_chromium_policy
    if command -v raspi-config >/dev/null 2>&1; then
        # B4 = Desktop Autologin (so the kiosk survives a power cut). UNVERIFIED on this Pi OS release.
        raspi-config nonint do_boot_behaviour B4 >/dev/null 2>&1 \
            || warn "could not enable desktop autologin: run 'sudo raspi-config' -> System -> Boot -> Desktop Autologin"
    else
        warn "raspi-config not found: enable desktop autologin for '${KIOSK_USER_RESOLVED}' manually, or the kiosk will not appear after a reboot."
    fi
    systemctl set-default graphical.target >/dev/null 2>&1 || true
    systemctl enable printbar-kiosk.service >/dev/null
    systemctl restart printbar-kiosk.service || warn "kiosk unit did not start now (no desktop session yet?). It will start after a reboot: sudo reboot"
    pass "kiosk unit installed for user ${KIOSK_USER_RESOLVED}"
else
    info "Skipping kiosk (--skip-kiosk)"
fi

echo
pass "PrintBar ${VERSION_STR} installation finished"
info "Check:  printbar status      Detail: printbar diagnose      Logs: printbar logs"
info "Printers missing? Connect/power them, then: sudo printbar repair"
info "Cooling: 'sudo printbar diagnose' (section Cooling) shows the cabinet sensor. Fan relay control stays disabled until commissioning (FAN_CONTROL_ENABLED=false)."
if [[ ${ONEWIRE_REBOOT} -eq 1 ]]; then
    warn "The cabinet sensor setup changed: run 'sudo reboot' so the sensor appears."
fi
