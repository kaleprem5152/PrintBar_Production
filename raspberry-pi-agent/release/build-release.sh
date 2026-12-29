#!/usr/bin/env bash
# ==============================================================================
# Build a PrintBar Pi release: printbar-pi-<VERSION>.tar.gz + SHA256SUMS + LATEST.
#
#   release/build-release.sh [--out DIR]        (default DIR: release/out)
#
# Publish the three files from DIR at PRINTBAR_RELEASE_BASE_URL (HTTPS). Devices then run
# `sudo printbar update`. The tarball holds one top directory printbar-pi-<VERSION>/ containing the
# agent runtime only: no tests, no local data, no virtualenv, no env files, no caches.
# Line endings are forced to LF and modes are set explicitly (Windows checkouts are safe).
# SHA256SUMS next to the tarball proves integrity, not authenticity: host it where you trust it.
# ==============================================================================
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SRC="$(cd "${HERE}/.." && pwd)"
OUT="${HERE}/out"
while [[ $# -gt 0 ]]; do
    case "$1" in
        --out) shift; OUT="$(mkdir -p "${1:?--out needs a directory}" && cd "$1" && pwd)" ;;
        -h|--help) sed -n '2,12p' "$0"; exit 0 ;;
        *) echo "unknown option: $1" >&2; exit 2 ;;
    esac
    shift
done

VERSION="$(tr -d '[:space:]' < "${SRC}/VERSION")"
[[ "${VERSION}" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || { echo "VERSION '${VERSION}' is not X.Y.Z" >&2; exit 1; }

NAME="printbar-pi-${VERSION}"
STAGE="$(mktemp -d)"
trap 'rm -rf "${STAGE}"' EXIT
ROOT="${STAGE}/${NAME}"
mkdir -p "${ROOT}" "${OUT}"

# Runtime files only (explicit allow-list: a new file must be added here on purpose).
PY_FILES=(agent.py auth.py cloud_http.py config.py cups_manager.py db.py ipp_query.py kiosk_session.py pair.py
          printer_finder.py printer_job.py printer_monitor.py sdnotify.py version.py fan_config.py gpio_manager.py thermal_controller.py temp_sensors.py
          reconcile_order.py board_link.py board_tool.py pi_flap.py)
SH_FILES=(install.sh upgrade.sh uninstall.sh doctor.sh configure-printers.sh mint-kiosk-url.sh start-kiosk.sh pi_checks.sh
          kiosk-screen.sh packaging/kiosk-session/start-session.sh)
[[ -f "${SRC}/setup.sh" ]] && SH_FILES+=(setup.sh)
DATA_FILES=(VERSION requirements.txt printbar-agent.service printbar-kiosk.service printbar-kiosk-maintenance.path .env.example README.md)

for f in "${PY_FILES[@]}" "${SH_FILES[@]}" "${DATA_FILES[@]}" lib/common.sh bin/printbar \
         packaging/50-printbar-cups.rules packaging/cups-printbar.conf packaging/chromium-policy-printbar.json \
         packaging/journald-printbar.conf packaging/printbar.logrotate packaging/offline.html \
         packaging/kiosk-session/{rc.xml,menu.xml,environment,autostart,printbar-kiosk.desktop,blank_cursors.py}; do
    [[ -f "${SRC}/${f}" ]] || { echo "missing required file: ${f}" >&2; exit 1; }
    mkdir -p "${ROOT}/$(dirname "${f}")"
    sed 's/\r$//' "${SRC}/${f}" > "${ROOT}/${f}"      # force LF
done

# Modes: scripts 0755, everything else 0644, directories 0755.
find "${ROOT}" -type d -exec chmod 0755 {} +
find "${ROOT}" -type f -exec chmod 0644 {} +
for f in "${SH_FILES[@]}" bin/printbar lib/common.sh pair.py kiosk_session.py; do chmod 0755 "${ROOT}/${f}"; done

# Syntax gate: never ship a script that does not parse, or a python file that does not compile.
# Binary: copied as it is.
mkdir -p "${ROOT}/board"
install -m 0644 "${SRC}/board/printbar-board.uf2" "${ROOT}/board/printbar-board.uf2"
install -m 0644 "${SRC}/packaging/kiosk-session/splash.png" "${ROOT}/packaging/kiosk-session/splash.png"

for f in "${SH_FILES[@]}" bin/printbar lib/common.sh; do bash -n "${ROOT}/${f}" || { echo "bash -n failed: ${f}" >&2; exit 1; }; done
PYBIN=""
for c in python3 python; do if "$c" -c "import ast" >/dev/null 2>&1; then PYBIN="$c"; break; fi; done
[[ -n "${PYBIN}" ]] || { echo "no working python found for the syntax gate" >&2; exit 1; }
for f in "${PY_FILES[@]}"; do "${PYBIN}" -c "import ast,sys; ast.parse(open(sys.argv[1],encoding='utf-8').read())" "${ROOT}/${f}" || { echo "python syntax error: ${f}" >&2; exit 1; }; done

TARBALL="${OUT}/${NAME}.tar.gz"
# Deterministic archive (same inputs -> same bytes): sorted names, fixed mtime, root owner, gzip -n.
( cd "${STAGE}" && tar --sort=name --mtime='2020-01-01 00:00:00 UTC' --owner=0 --group=0 --numeric-owner \
      -cf - "${NAME}" | gzip -n -9 > "${TARBALL}" )

( cd "${OUT}" && { [[ -f SHA256SUMS ]] && grep -v "  ${NAME}.tar.gz\$" SHA256SUMS || true; sha256sum "${NAME}.tar.gz"; } > SHA256SUMS.new && mv SHA256SUMS.new SHA256SUMS )
printf '%s\n' "${VERSION}" > "${OUT}/LATEST"

( cd "${OUT}" && sha256sum -c SHA256SUMS )
echo "Built ${TARBALL}"
echo "Publish: ${NAME}.tar.gz, SHA256SUMS, LATEST  ->  \$PRINTBAR_RELEASE_BASE_URL/"
