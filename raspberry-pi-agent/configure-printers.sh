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
# The agent moves a queue to the printer's new address by itself (printer_finder.py), so without a flag the
# queue's own address wins over the saved one. Either counts only while the right printer model answers there;
# otherwise the network is searched. A queue is never set to the address of the other PrintBar printer.
# A printer that cannot be found or reached is a WARNING: the script continues, creates the other
# queue and exits 0 (exit 3 with --strict). Nothing is ever deleted: an existing queue is only
# modified in place, never removed first.
#
# Connection: the address the queue already uses is kept while it answers; otherwise plain IPP
# (ipp://IP:631) is tried first, then secure IPP (ipps://IP:443, ipps://IP:631). The Kyocera PA3500x
# accepts secure IPP only (631 redirects to https). CUPS hangs on its TLS 1.3, so when a printer
# answers only with TLS capped at 1.2, "SSLOptions MaxTLS1.2" is added to client.conf and cupsd.conf in /etc/cups.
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
        -h|--help) sed -n '2,25p' "$0"; exit 0 ;;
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

# --- how does this printer accept IPP? --------------------------------------------------------------
CUPS_DIR="${PB_CUPS_DIR:-/etc/cups}"
PROBE_TIMEOUT="${PB_PROBE_TIMEOUT:-12}"      # seconds per attempt; ipptool can hang inside TLS
LPADMIN_TIMEOUT="${PB_LPADMIN_TIMEOUT:-90}"  # lpadmin -m everywhere talks to the printer and can hang too
WORK_DIR="$(mktemp -d)" || die "cannot create a temporary directory"
trap 'rm -rf "${WORK_DIR}"' EXIT
mkdir -p "${WORK_DIR}/tls12/.cups"
echo "SSLOptions MaxTLS1.2" > "${WORK_DIR}/tls12/.cups/client.conf"
cat > "${WORK_DIR}/probe.test" <<'IPP'
{
  NAME "printbar probe"
  OPERATION Get-Printer-Attributes
  GROUP operation-attributes-tag
  ATTR charset attributes-charset utf-8
  ATTR language attributes-natural-language en
  ATTR uri printer-uri $uri
  ATTR keyword requested-attributes printer-state,printer-make-and-model
}
IPP

# ipp_answers URI [HOME]: true when the printer really returns its state over this address. Sets MODEL.
ipp_answers() {
    local out
    out="$(HOME="${2:-${HOME:-/root}}" timeout -k 2 "${PROBE_TIMEOUT}" ipptool -tv "$1" "${WORK_DIR}/probe.test" 2>/dev/null)"
    MODEL="$(sed -n -E 's/^[[:space:]]*printer-make-and-model \([^)]*\) = (.*)$/\1/p' <<<"${out}" | head -n1)"
    [[ "${out}" =~ printer-state[[:space:]]*\(enum\) ]]
}

# is_foreign: the printer that just answered is the OTHER PrintBar printer (addresses can change hands).
is_foreign() {
    [[ -n "${FOREIGN_RE:-}" && "${MODEL}" =~ ${FOREIGN_RE} ]] || return 1
    WHY="${ip} belongs to another printer (${MODEL})."
    FOUND_URI=""; WRONG_PRINTER=1
}

# find_uri IP CURRENT_URI: sets FOUND_URI, FOUND_TLS12 (1 = only works with TLS capped at 1.2) and WHY.
find_uri() {
    local ip="$1" current="$2" uri port open=0 candidates=()
    FOUND_URI=""; FOUND_TLS12=0; WHY=""; WRONG_PRINTER=0; MODEL=""
    [[ ${FORCE} -eq 0 && "${current}" =~ ^ipps?://${ip//./\\.}[:/] ]] && candidates+=("${current}")
    candidates+=("ipp://${ip}:631/ipp/print" "ipps://${ip}:443/ipp/print" "ipps://${ip}:631/ipp/print")
    for uri in "${candidates[@]}"; do
        port=443; [[ "${uri}" =~ ^ipp:// ]] && port=631
        [[ "${uri}" =~ ://[^/]*:([0-9]+) ]] && port="${BASH_REMATCH[1]}"
        tcp_open "${ip}" "${port}" || continue
        open=1
        if ! command -v ipptool >/dev/null 2>&1; then   # cannot verify: keep the plain address
            FOUND_URI="${uri}"; return 0
        fi
        if ipp_answers "${uri}"; then is_foreign && return 1; FOUND_URI="${uri}"; return 0; fi
        if [[ "${uri}" == ipps://* ]] && ipp_answers "${uri}" "${WORK_DIR}/tls12"; then
            is_foreign && return 1
            FOUND_URI="${uri}"; FOUND_TLS12=1; return 0
        fi
    done
    if [[ ${open} -eq 0 ]]; then
        WHY="${ip} does not answer on the IPP ports (631, 443). Check cable/IP, then re-run."
    else
        WHY="${ip} is on the network but refuses IPP, both plain and secure. Turn on IPP or 'IPP over TLS' in the printer's network menu, then re-run."
    fi
    return 1
}

# add_tls_cap FILE: add MaxTLS1.2 to the SSLOptions line of FILE, or append that line. 0 = changed, 1 = nothing to do.
add_tls_cap() {
    local f="$1"
    grep -Eiq '^[[:space:]]*SSLOptions.*MaxTLS1\.[0-2]' "${f}" 2>/dev/null && return 1
    if grep -Eiq '^[[:space:]]*SSLOptions' "${f}" 2>/dev/null; then
        sed -i -E '/^[[:space:]]*SSLOptions/I { s/[[:space:]]+MaxTLS1\.3//I; s/[[:space:]]*$/ MaxTLS1.2/ }' "${f}"
    else
        [[ -s "${f}" && -n "$(tail -c1 "${f}")" ]] && echo >> "${f}"
        echo "SSLOptions MaxTLS1.2" >> "${f}"
    fi
    return 0
}

# Cap TLS at 1.2 for every CUPS connection from this Pi. Two files, because they are read by different
# programs: client.conf by the ipp backend (printing) and the agent's ipptool; cupsd.conf by the CUPS
# service, which fetches the printer's details itself during "lpadmin -m everywhere".
cap_tls12() {
    local changed=0 i
    add_tls_cap "${CUPS_DIR}/client.conf" && { chmod 0644 "${CUPS_DIR}/client.conf"; changed=1; }
    add_tls_cap "${CUPS_DIR}/cupsd.conf" && changed=1
    grep -Eiq '^[[:space:]]*SSLOptions.*MaxTLS1\.[0-2]' "${CUPS_DIR}/client.conf" || return 1
    grep -Eiq '^[[:space:]]*SSLOptions.*MaxTLS1\.[0-2]' "${CUPS_DIR}/cupsd.conf" || return 1
    [[ ${changed} -eq 0 ]] && return 0
    info "capped CUPS connections at TLS 1.2 (${CUPS_DIR}/client.conf and cupsd.conf): this printer hangs with TLS 1.3"
    systemctl restart cups || return 1      # both are read only when CUPS starts
    # shellcheck disable=SC2034
    for i in {1..20}; do lpstat -r 2>/dev/null | grep -q "is running" && return 0; sleep 0.5; done
    return 1
}

# tls12_needed URI: true when this secure address works only with the cap, or the cap is already in place
# for it (then the probe cannot tell, and the second file may still be missing).
tls12_needed() {
    [[ "$1" == ipps://* ]] || return 1
    [[ ${FOUND_TLS12} -eq 1 ]] || grep -Eiq '^[[:space:]]*SSLOptions.*MaxTLS1\.[0-2]' "${CUPS_DIR}/client.conf" 2>/dev/null
}

# Take paper from the main cassette, not the multipurpose tray, which "auto" may pick when it has paper.
# "-default" matters: it adds the tray to every job. A plain "-o InputSlot=" only changes the PPD, which
# the ipp backend never sends to the printer.
prefer_main_tray() {
    local queue="$1" label="$2" slot
    slot="$(sed -n -E 's/^\*InputSlot (Tray1|Main)[/:].*/\1/p' "${CUPS_DIR}/ppd/${queue}.ppd" 2>/dev/null | head -n1)"
    if [[ -z "${slot}" ]]; then
        warn "${label}: main tray not found in the printer's tray list; the printer picks the tray itself"
    elif timeout -k 5 20 lpadmin -p "${queue}" -o "InputSlot-default=${slot}" 2>/dev/null; then
        pass "${label}: paper comes from the main tray (${slot})"
    else
        warn "${label}: could not set the main tray as the paper source"
    fi
}

# ensure_queue QUEUE IP LABEL
ensure_queue() {
    local queue="$1" ip="$2" label="$3" uri current rc
    current=$(lpstat -v "${queue}" 2>/dev/null | sed -n 's/^device for [^:]*: *//p')
    if ! find_uri "${ip}" "${current}"; then
        warn "${label}: ${WHY} Queue '${queue}' NOT (re)configured."
        return 1
    fi
    uri="${FOUND_URI}"
    # The printer was just identified. A certificate that CUPS remembers from an earlier device at this address
    # would make it pause the queue at the next job.
    [[ "${uri}" != ipps://* ]] || rm -f "${PB_CUPS_TMP:-/var/spool/cups/tmp}/.cups/ssl/${ip}.crt" "/tmp/.cups/ssl/${ip}.crt"
    if tls12_needed "${uri}" && ! cap_tls12; then
        warn "${label}: could not apply the TLS 1.2 cap (files in ${CUPS_DIR}, cups restart) - queue '${queue}' NOT (re)configured."
        return 1
    fi
    # A setup that failed half way leaves a queue with the right address but no PPD: redo that one.
    if [[ "${current}" == "${uri}" && -s "${CUPS_DIR}/ppd/${queue}.ppd" && ${FORCE} -eq 0 ]]; then
        cupsenable "${queue}" 2>/dev/null || true
        cupsaccept "${queue}" 2>/dev/null || true
        pass "${label}: queue '${queue}' already points at ${uri}"
        return 0
    fi
    # lpadmin modifies an existing queue in place.
    # printer-error-policy=abort-job: a failed job is aborted instead of stopping the whole queue and
    # leaving the customer's job pending to print later (after the order was refunded).
    timeout -k 5 "${LPADMIN_TIMEOUT}" lpadmin -p "${queue}" -E -v "${uri}" -m everywhere \
        -o printer-error-policy=abort-job 2>"${WORK_DIR}/lpadmin.err"
    rc=$?
    if [[ ${rc} -eq 0 ]]; then
        cupsenable "${queue}" 2>/dev/null || true
        cupsaccept "${queue}" 2>/dev/null || true
        pass "${label}: queue '${queue}' -> ${uri}"
        return 0
    fi
    # Not half: the new address with the options of the printer before it would look finished to the next run.
    [[ -z "${current}" || "${current}" == "${uri}" ]] || lpadmin -p "${queue}" -v "${current}" 2>/dev/null || true
    if [[ ${rc} -eq 124 || ${rc} -eq 137 ]]; then
        warn "${label}: setting up '${queue}' at ${uri} took longer than ${LPADMIN_TIMEOUT}s and was stopped. Re-run: sudo printbar repair"
    else
        warn "${label}: lpadmin failed for '${queue}' at ${uri}: $(head -c 300 "${WORK_DIR}/lpadmin.err" 2>/dev/null)"
        warn "  (driverless IPP Everywhere must be enabled on the printer's web page)"
    fi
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

# current_ip LABEL QUEUE ENVKEY REGEX: the address when none was given on the command line; empty = unknown.
# An address counts only when the printer there is of the right model; otherwise the network is searched. A
# printer that cannot be identified keeps its old address: setup then says what is wrong with it.
current_ip() {
    local queue_ip saved found
    queue_ip="$(queue_host "$2")"; [[ "${queue_ip}" =~ ^[0-9.]+$ ]] || queue_ip=""
    saved="$(env_get "${PB_ENV_FILE}" "$3")"
    [[ -n "${saved}${queue_ip}" ]] || return 0
    info "$1: checking its address..." >&2
    # HOME: with the TLS cap, which some printers need (see find_uri).
    # shellcheck disable=SC2086
    found="$(HOME="${WORK_DIR}/tls12" timeout 90 python3 "${SELF_DIR}/printer_finder.py" "$4" ${queue_ip} ${saved} 2>/dev/null)"
    [[ -z "${found}" || "${found}" == "${saved}" ]] || info "$1: found at ${found}" >&2
    printf '%s' "${found:-${queue_ip:-${saved}}}"
}
[[ -n "${K_IP}" ]] || K_IP="$(current_ip Kyocera "${K_Q}" KYOCERA_IP 'Kyocera|ECOSYS|PA3500')"
[[ -n "${C_IP}" ]] || C_IP="$(current_ip Canon "${C_Q}" CANON_IP 'Canon|MAXIFY|GX6[0-9]{3}')"

[[ "${K_IP}" =~ ^[0-9.]*$ && "${C_IP}" =~ ^[0-9.]*$ ]] || die "printer IPs must be IPv4 addresses (use a DHCP reservation)"

K_IP="$(resolve_ip 'Kyocera ECOSYS PA3500x' KYOCERA_IP "${K_IP}" '[Kk]yocera|ECOSYS|PA3500')"
C_IP="$(resolve_ip 'Canon MAXIFY GX6170' CANON_IP "${C_IP}" '[Cc]anon|MAXIFY|GX6170|GX6000')"

if [[ -n "${K_IP}" ]]; then
    FOREIGN_RE='[Cc]anon|MAXIFY'
    if ensure_queue "${K_Q}" "${K_IP}" "Kyocera"; then
        prefer_main_tray "${K_Q}" "Kyocera"
    else
        MISSING=$((MISSING+1))
    fi
    [[ -f "${PB_ENV_FILE}" && ${WRONG_PRINTER} -eq 0 ]] && env_set "${PB_ENV_FILE}" KYOCERA_IP "${K_IP}"
else
    warn "Kyocera not found: B&W jobs will fall back to Canon only if Canon is ready. Set it later: printbar repair  (or configure-printers.sh --kyocera-ip IP)"
    MISSING=$((MISSING+1))
fi
if [[ -n "${C_IP}" ]]; then
    FOREIGN_RE='[Kk]yocera|ECOSYS'
    ensure_queue "${C_Q}" "${C_IP}" "Canon" || MISSING=$((MISSING+1))
    [[ -f "${PB_ENV_FILE}" && ${WRONG_PRINTER} -eq 0 ]] && env_set "${PB_ENV_FILE}" CANON_IP "${C_IP}"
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
