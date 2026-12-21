#!/usr/bin/env bash
# ==============================================================================
# PrintBar doctor: read-only health checks (also the first section of `printbar diagnose`).
# Exit 0: no FAIL. Exit 1: at least one FAIL. Never prints secrets.
# ==============================================================================
set -uo pipefail
SELF_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=lib/common.sh
source "${SELF_DIR}/lib/common.sh"

PASS_N=0; WARN_N=0; FAIL_N=0
ok()   { pass "$*"; PASS_N=$((PASS_N+1)); }
wn()   { warn "$*" 2>&1; WARN_N=$((WARN_N+1)); }
bad()  { fail "$*" 2>&1; FAIL_N=$((FAIL_N+1)); }
section() { echo; echo "-- $* --"; }

KQ="$(env_get "${PB_ENV_FILE}" KYOCERA_QUEUE)"; KQ="${KQ:-${PB_KYOCERA_QUEUE_DEFAULT}}"
CQ="$(env_get "${PB_ENV_FILE}" CANON_QUEUE)";   CQ="${CQ:-${PB_CANON_QUEUE_DEFAULT}}"
K_IP="$(env_get "${PB_ENV_FILE}" KYOCERA_IP)";  C_IP="$(env_get "${PB_ENV_FILE}" CANON_IP)"
SERVER="$(env_get "${PB_ENV_FILE}" CLOUD_API_URL)"

tcp_ok() { timeout 3 bash -c "echo >/dev/tcp/$1/$2" 2>/dev/null; }

echo "PrintBar doctor  $(date -Is)  release $(release_version "${PB_CURRENT}")"

section "Install layout"
[[ -L "${PB_CURRENT}" ]] && ok "current -> $(readlink -f "${PB_CURRENT}")" || bad "${PB_CURRENT} missing (run install.sh)"
[[ -x "${PB_CURRENT}/venv/bin/python" ]] && ok "virtualenv present" || bad "virtualenv missing in ${PB_CURRENT}"
if [[ -x "${PB_CURRENT}/venv/bin/python" ]]; then
    "${PB_CURRENT}/venv/bin/python" -c "import cups, requests, psutil" 2>/dev/null \
        && ok "python modules import (cups, requests, psutil)" || bad "python import failed: sudo printbar repair"
fi
id "${PB_SERVICE_USER}" >/dev/null 2>&1 && ok "service user '${PB_SERVICE_USER}' exists" || bad "service user '${PB_SERVICE_USER}' missing"

section "Config and secrets"
if [[ -f "${PB_ENV_FILE}" ]]; then
    mode="$(stat -c '%a %U:%G' "${PB_ENV_FILE}" 2>/dev/null || true)"
    [[ "${mode}" == "600 root:root" ]] && ok "${PB_ENV_FILE} is ${mode}" || bad "${PB_ENV_FILE} is '${mode}' (want 600 root:root): sudo printbar repair"
    secret="$(env_get "${PB_ENV_FILE}" DEVICE_AUTH_SECRET)"
    if [[ -z "${secret}" ]]; then bad "device is NOT paired (no DEVICE_AUTH_SECRET): sudo printbar pair CODE --server URL"
    elif [[ ${#secret} -lt 32 ]]; then bad "DEVICE_AUTH_SECRET is too short (${#secret} chars): re-pair"
    else ok "device credential present (${#secret} chars, not shown)"; fi
    [[ "$(env_get "${PB_ENV_FILE}" PRINTBAR_AUTH_VERSION)" == "2" ]] || wn "PRINTBAR_AUTH_VERSION is not 2 (legacy auth)"
else
    bad "${PB_ENV_FILE} missing"
fi
[[ -n "${SERVER}" ]] && ok "backend URL: ${SERVER}" || bad "CLOUD_API_URL not set"

section "Network"
if [[ -n "${SERVER}" ]]; then
    code="$(curl -s -o /dev/null -w '%{http_code}' --max-time 8 "${SERVER}/api/health" 2>/dev/null || echo 000)"
    [[ "${code}" == "200" ]] && ok "backend /api/health -> 200" || wn "backend /api/health -> ${code}"
fi

section "CUPS and printers"
systemctl is-active --quiet cups && ok "cups running" || bad "cups not running: sudo systemctl start cups"
for pair in "Kyocera:${KQ}:${K_IP}" "Canon:${CQ}:${C_IP}"; do
    IFS=: read -r label queue ip <<<"${pair}"
    out="$(lpstat -p "${queue}" 2>/dev/null || true)"
    if [[ -z "${out}" ]]; then
        wn "${label}: queue '${queue}' not found (printer not set up yet): sudo printbar repair"
    elif grep -q "disabled" <<<"${out}"; then
        bad "${label}: queue '${queue}' is disabled: sudo cupsenable ${queue}"
    else
        ok "${label}: queue '${queue}' exists (a queue alone does not mean the printer is ready: see 'printbar printers')"
    fi
    if [[ -n "${ip}" ]]; then
        if tcp_ok "${ip}" 631; then ok "${label} ${ip}:631 reachable"
        elif tcp_ok "${ip}" 9100; then wn "${label} ${ip}: 631 closed, 9100 open"
        else wn "${label} ${ip}: not reachable on 631/9100"; fi
    fi
done

section "Services"
systemctl is-active --quiet printbar-agent && ok "printbar-agent active" || bad "printbar-agent not active: printbar logs"
age="$(state_age_seconds)"
if [[ "${age}" -lt 120 ]]; then ok "agent state file fresh (${age}s)"; else wn "agent state file stale or missing (${age}s)"; fi
[[ "$(state_field degraded)" =~ ^[Tt]rue$ ]] && wn "agent reports DEGRADED: $(state_field config_errors)"
parked="$(state_field parked_outbox)"
[[ "${parked:-0}" =~ ^[0-9]+$ && "${parked:-0}" -gt 0 ]] && wn "${parked} parked outbox event(s): sudo printbar repair --requeue-parked (after fixing the cause)"
if systemctl is-enabled --quiet printbar-kiosk 2>/dev/null; then
    systemctl is-active --quiet printbar-kiosk && ok "printbar-kiosk active" || wn "printbar-kiosk not active (no desktop session yet?)"
else
    info "kiosk unit not installed (headless install)"
fi
[[ -e /etc/sudoers.d/printbar ]] && wn "old /etc/sudoers.d/printbar still present: run install.sh to replace it with the polkit rule"
[[ -f /etc/polkit-1/rules.d/50-printbar-cups.rules ]] && ok "polkit rule for cups restart present" || wn "polkit rule missing (cups restart command will fail)"

section "Summary"
echo "PASS: ${PASS_N}  WARN: ${WARN_N}  FAIL: ${FAIL_N}"
[[ ${FAIL_N} -eq 0 ]]
