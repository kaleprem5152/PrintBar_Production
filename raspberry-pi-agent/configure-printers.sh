#!/usr/bin/env bash
# ==============================================================================
# PrintBar printer queue configuration (idempotent, safe to re-run).
#
#   configure-printers.sh [--auto] [--interactive] [--kyocera-ip IP] [--canon-ip IP]
#                         [--force] [--strict] [--list]
#
# Queue names (canonical): PRINTBAR_KYOCERA, PRINTBAR_CANON. Legacy lowercase queues
# (printbar-kyocera / printbar-canon) are left untouched and still accepted by the agent.
#
# Printer address, in priority order: flag > environment (KYOCERA_IP/CANON_IP) > value already in
# /etc/printbar/printbar.env > network discovery (ippfind / lpinfo) > prompt (--interactive only).
# A printer that cannot be found or reached is a WARNING: the script continues, creates the other
# queue and exits 0 (exit 3 with --strict). Nothing is ever deleted: an existing queue is only
# modified in place, never removed first.
# ==============================================================================
set -uo pipefail

SELF_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=lib/common.sh
source "${SELF_DIR}/lib/common.sh"

AUTO=0; INTERACTIVE=0; FORCE=0; STRICT=0; LIST=0
K_IP="${KYOCERA_IP:-}"; C_IP="${CANON_IP:-}"
while [[ $# -gt 0 ]]; do
    case "$1" in
        --auto) AUTO=1 ;;
        --interactive) INTERACTIVE=1 ;;
        --force) FORCE=1 ;;
        --strict) STRICT=1 ;;
        --list) LIST=1 ;;
        --kyocera-ip) shift; K_IP="${1:-}" ;;
        --canon-ip) shift; C_IP="${1:-}" ;;
        -h|--help) sed -n '2,17p' "$0"; exit 0 ;;
        *) die "unknown option: $1" ;;
    esac
    shift
done

require_root "$@"
command -v lpadmin >/dev/null || die "CUPS is not installed (apt-get install cups cups-client)"
systemctl enable --now cups >/dev/null 2>&1 || true

K_Q="$(env_get "${PB_ENV_FILE}" KYOCERA_QUEUE)"; K_Q="${K_Q:-${PB_KYOCERA_QUEUE_DEFAULT}}"
C_Q="$(env_get "${PB_ENV_FILE}" CANON_QUEUE)";   C_Q="${C_Q:-${PB_CANON_QUEUE_DEFAULT}}"
# Normalise legacy names found in an old env file.
case "${K_Q,,}" in printbar-kyocera|printbar_kyocera) K_Q="${PB_KYOCERA_QUEUE_DEFAULT}";; esac
case "${C_Q,,}" in printbar-canon|printbar_canon) C_Q="${PB_CANON_QUEUE_DEFAULT}";; esac

MISSING=0

tcp_open() { timeout 3 bash -c "exec 3<>/dev/tcp/$1/$2" 2>/dev/null; }

# discover ROLE REGEX -> prints "ip" or nothing. Never fails the script.
discover() {
    local regex="$1" line name host port ip found=""
    if command -v ippfind >/dev/null 2>&1; then
        while IFS='|' read -r name host port; do
            [[ -n "${name}" ]] || continue
            if [[ "${name}" =~ ${regex} ]]; then
                ip=$(getent ahostsv4 "${host}" 2>/dev/null | awk 'NR==1{print $1}')
                [[ -n "${ip}" ]] && { found="${ip}"; break; }
            fi
        done < <(ippfind -T 5 _ipp._tcp --exec printf '%s|%s|%s\n' '{service_name}' '{service_hostname}' '{service_port}' \; 2>/dev/null)
    fi
    if [[ -z "${found}" ]] && command -v lpinfo >/dev/null 2>&1; then
        # dnssd URIs carry the printer name; resolve via the same ippfind-less route when possible
        while IFS= read -r line; do
            if [[ "${line}" =~ ${regex} && "${line}" =~ (ipp|socket)://([0-9]+\.[0-9]+\.[0-9]+\.[0-9]+) ]]; then
                found="${BASH_REMATCH[2]}"; break
            fi
        done < <(lpinfo -v 2>/dev/null)
    fi
    printf '%s' "${found}"
}

list_devices() {
    echo "--- ippfind (_ipp._tcp) ---"
    ippfind -T 5 _ipp._tcp --exec printf '%s  %s:%s\n' '{service_name}' '{service_hostname}' '{service_port}' \; 2>&1 || echo "(ippfind unavailable: apt install cups-ipp-utils avahi-daemon)"
    echo "--- lpinfo -v ---"; lpinfo -v 2>&1 | head -n 40
    echo "--- lsusb ---"; lsusb 2>&1 | grep -iE 'kyocera|canon' || echo "(no Kyocera/Canon USB device)"
}
[[ ${LIST} -eq 1 ]] && { list_devices; exit 0; }

# ensure_queue QUEUE IP LABEL ROLE_REGEX
ensure_queue() {
    local queue="$1" ip="$2" label="$3" uri current
    uri="ipp://${ip}:631/ipp/print"
    if ! tcp_open "${ip}" 631; then
        warn "${label}: ${ip} does not answer on IPP port 631 - queue '${queue}' NOT (re)configured. Check cable/IP, then re-run."
        return 1
    fi
    current=$(lpstat -v "${queue}" 2>/dev/null | sed -n 's/^device for [^:]*: *//p')
    if [[ "${current}" == "${uri}" && ${FORCE} -eq 0 ]]; then
        cupsenable "${queue}" 2>/dev/null || true
        cupsaccept "${queue}" 2>/dev/null || true
        pass "${label}: queue '${queue}' already points at ${uri}"
        return 0
    fi
    # lpadmin modifies an existing queue in place; a failure leaves the old queue as it was.
    # printer-error-policy=abort-job: a failed job is aborted instead of stopping the whole queue and
    # leaving the customer's job pending to print later (after the order was refunded).
    if lpadmin -p "${queue}" -E -v "${uri}" -m everywhere -o printer-error-policy=abort-job 2>/tmp/pb-lpadmin.err; then
        cupsenable "${queue}" 2>/dev/null || true
        cupsaccept "${queue}" 2>/dev/null || true
        pass "${label}: queue '${queue}' -> ${uri}"
        return 0
    fi
    warn "${label}: lpadmin failed for '${queue}': $(head -c 300 /tmp/pb-lpadmin.err 2>/dev/null)"
    warn "  (driverless IPP Everywhere must be enabled on the printer's web page)"
    return 1
}

resolve_ip() {  # resolve_ip LABEL ENVKEY CURRENT REGEX
    local label="$1" envkey="$2" current="$3" regex="$4" ip="${3}"
    if [[ -z "${ip}" ]]; then ip="$(env_get "${PB_ENV_FILE}" "${envkey}")"; fi
    if [[ -z "${ip}" ]]; then
        info "${label}: no IP configured, trying network discovery..." >&2
        ip="$(discover "${regex}")"
        [[ -n "${ip}" ]] && info "${label}: discovered ${ip}" >&2
    fi
    if [[ -z "${ip}" && ${INTERACTIVE} -eq 1 && -t 0 ]]; then
        read -r -p "${label} IP address (blank to skip): " ip
    fi
    printf '%s' "${ip}"
}

[[ "${K_IP}" =~ ^[0-9.]*$ && "${C_IP}" =~ ^[0-9.]*$ ]] || die "printer IPs must be IPv4 addresses (use a DHCP reservation)"

K_IP="$(resolve_ip 'Kyocera ECOSYS PA3500x' KYOCERA_IP "${K_IP}" '[Kk]yocera|ECOSYS|PA3500')"
C_IP="$(resolve_ip 'Canon MAXIFY GX6170' CANON_IP "${C_IP}" '[Cc]anon|MAXIFY|GX6170|GX6000')"

if [[ -n "${K_IP}" ]]; then
    ensure_queue "${K_Q}" "${K_IP}" "Kyocera" || MISSING=$((MISSING+1))
    [[ -f "${PB_ENV_FILE}" ]] && env_set "${PB_ENV_FILE}" KYOCERA_IP "${K_IP}"
else
    warn "Kyocera not found: B&W jobs will fall back to Canon only if Canon is ready. Set it later: printbar repair  (or configure-printers.sh --kyocera-ip IP)"
    MISSING=$((MISSING+1))
fi
if [[ -n "${C_IP}" ]]; then
    ensure_queue "${C_Q}" "${C_IP}" "Canon" || MISSING=$((MISSING+1))
    [[ -f "${PB_ENV_FILE}" ]] && env_set "${PB_ENV_FILE}" CANON_IP "${C_IP}"
else
    warn "Canon not found: colour jobs cannot print until it is configured."
    MISSING=$((MISSING+1))
fi

if [[ -f "${PB_ENV_FILE}" ]]; then
    env_set "${PB_ENV_FILE}" KYOCERA_QUEUE "${K_Q}"
    env_set "${PB_ENV_FILE}" CANON_QUEUE "${C_Q}"
fi

echo
for q in "${K_Q}" "${C_Q}"; do lpstat -p "${q}" 2>&1 | head -n 2 || true; done
if [[ ${MISSING} -gt 0 ]]; then
    warn "${MISSING} printer(s) missing or unreachable: continuing (agent reports them as unavailable until fixed)."
    [[ ${STRICT} -eq 1 ]] && exit 3
fi
exit 0
