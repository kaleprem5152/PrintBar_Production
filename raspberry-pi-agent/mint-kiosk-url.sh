#!/usr/bin/env bash
# ==============================================================================
# Runs as ROOT (systemd ExecStartPre=+). Mints a one-time kiosk launch URL through
# kiosk_session.py and hands it to the kiosk user via /run/printbar-kiosk/url.
# The device secret is read here only; it never reaches the browser or the kiosk user.
# ==============================================================================
set -euo pipefail

SELF_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ENV_FILE="${PB_ENV_FILE:-/etc/printbar/printbar.env}"
KIOSK_ENV="${PB_KIOSK_ENV_FILE:-/etc/printbar/kiosk.env}"
OUT_DIR="${PB_KIOSK_RUN_DIR:-/run/printbar-kiosk}"
OUT="${OUT_DIR}/url"
PY="${SELF_DIR}/venv/bin/python"
[[ -x "${PY}" ]] || PY="$(command -v python3)"

KIOSK_USER="${KIOSK_USER:-}"
if [[ -z "${KIOSK_USER}" && -r "${KIOSK_ENV}" ]]; then
    KIOSK_USER="$(sed -n 's/^KIOSK_USER=//p' "${KIOSK_ENV}" | tail -n1 | tr -d "\"'" || true)"
fi
[[ -n "${KIOSK_USER}" ]] || { echo "[FAIL] KIOSK_USER is not set in ${KIOSK_ENV}" >&2; exit 1; }
[[ -r "${ENV_FILE}" ]] || { echo "[FAIL] ${ENV_FILE} missing: this kiosk is not paired (run: sudo printbar pair CODE --server URL)" >&2; exit 1; }
[[ -f "${SELF_DIR}/kiosk_session.py" ]] || { echo "[FAIL] kiosk_session.py missing in ${SELF_DIR}: incomplete release" >&2; exit 1; }

mkdir -p "${OUT_DIR}"
chmod 0700 "${OUT_DIR}"
chown "${KIOSK_USER}" "${OUT_DIR}" 2>/dev/null || true
rm -f "${OUT}"

# Non-secret liveness URL for start-kiosk.sh: while the offline page is shown it polls this to learn
# when the backend is back (the kiosk user cannot mint a token itself; it has no secret).
PROBE="${OUT_DIR}/probe-url"
rm -f "${PROBE}"
CLOUD_URL="$(sed -n 's/^CLOUD_API_URL=//p' "${ENV_FILE}" | tail -n1 | tr -d "\"'\r" || true)"
CLOUD_URL="${CLOUD_URL%/}"
case "${CLOUD_URL}" in
    http://*|https://*)
        printf '%s/api/health\n' "${CLOUD_URL}" > "${PROBE}"
        chown "${KIOSK_USER}" "${PROBE}" 2>/dev/null || true
        chmod 0600 "${PROBE}"
        ;;
esac

# config.py (imported via auth.py) creates data dirs: point it at throwaway locations.
TMPDATA="$(mktemp -d)"
trap 'rm -rf "${TMPDATA}"' EXIT
#
# A failed mint (backend unreachable, not paired, clock skew) is NOT fatal for the unit: start-kiosk.sh
# then finds no URL file, shows the local offline page and exits so systemd retries (re-minting).
# Failing here instead would leave the panel on a bare desktop.
set +e
PYTHONPATH="${SELF_DIR}" LOCAL_DATA_DIR="${TMPDATA}" DOCUMENT_STORAGE_DIR="${TMPDATA}/jobs" \
    "${PY}" "${SELF_DIR}/kiosk_session.py" --env-file "${ENV_FILE}" --out "${OUT}" --mode 600
MINT_RC=$?
set -e
if [[ ${MINT_RC} -ne 0 || ! -s "${OUT}" ]]; then
    rm -f "${OUT}"
    echo "[WARN] could not mint a kiosk launch URL (kiosk_session.py exit ${MINT_RC}): the offline page will be shown and the mint retried" >&2
    exit 0
fi

chown "${KIOSK_USER}" "${OUT}"
chmod 0600 "${OUT}"
echo "[OK] kiosk launch URL minted for ${KIOSK_USER} (valid about 60 s, single use)"
