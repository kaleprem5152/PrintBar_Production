#!/usr/bin/env bash
# PrintBar — Pi checks for incident PB-2026-00045 (read-only except one held test job).
#
# Runs every check still unverified on the Pi and writes one report file to send back.
#
#   sudo bash pi_checks.sh                 # all checks
#   sudo bash pi_checks.sh --no-test-job   # skip the held-and-cancelled test job
#
# Options (env vars):
#   QUEUE=PRINTBAR_KYOCERA   CUPS queue to inspect
#   JOB=PRINTBAR_KYOCERA-38  the incident's CUPS job id
#   STAGING=/opt/printbar/agent-staging   folder holding the NEW agent files (for check 3)
#
# The only change it makes: with the test job enabled, it submits ONE job with
# job-hold-until=indefinite (CUPS never sends a held job to the printer, so no paper is
# used) and cancels it straight away. It does not touch the agent, its database, the
# cloud, or any payment.

set -u

QUEUE="${QUEUE:-PRINTBAR_KYOCERA}"
JOB="${JOB:-PRINTBAR_KYOCERA-38}"
STAGING="${STAGING:-/opt/printbar/agent-staging}"
# Versioned layout (install.sh): /opt/printbar/current -> releases/<version>, venv inside the release.
LIVE_AGENT="${LIVE_AGENT:-/opt/printbar/current}"
VENV_PY="${VENV_PY:-${LIVE_AGENT}/venv/bin/python}"
RUN_TEST_JOB=1
[[ "${1:-}" == "--no-test-job" ]] && RUN_TEST_JOB=0

if [[ $EUID -ne 0 ]]; then
    echo "Please run with sudo: sudo bash $0" >&2
    exit 1
fi

REPORT="/tmp/printbar-checks-$(date +%Y%m%d-%H%M%S).txt"
exec > >(tee "$REPORT") 2>&1
export LC_ALL=C LANG=C

section() { printf '\n==================== %s ====================\n' "$1"; }
run() { printf '\n$ %s\n' "$*"; "$@"; printf '[exit=%s]\n' "$?"; }

echo "PrintBar Pi checks — $(date -u '+%Y-%m-%d %H:%M:%S UTC') — host $(hostname)"
echo "QUEUE=$QUEUE  JOB=$JOB  STAGING=$STAGING"

# ---------------------------------------------------------------------------
section "1. Does 'lpstat -l <job>' return nothing for a finished job? (root cause)"
printf '\n$ lpstat -l %s\n' "$JOB"
OUT="$(lpstat -l "$JOB" 2>&1)"; RC=$?
printf '%s\n[exit=%s]\n' "$OUT" "$RC"
if [[ -z "$OUT" && $RC -eq 0 ]]; then
    echo "RESULT 1: CONFIRMED — empty output with exit 0 (old parser read this as 'processing')."
else
    echo "RESULT 1: NOT as assumed — send this output."
fi

# ---------------------------------------------------------------------------
section "2. Real lpstat output for a held (queued) job and a cancelled job"
TEST_JOB=""
if [[ $RUN_TEST_JOB -eq 1 ]]; then
    TESTFILE="$(mktemp /tmp/printbar-heldtest.XXXXXX.txt)"
    echo "PrintBar held test job — never released, cancelled immediately." > "$TESTFILE"
    printf '\n$ lp -d %s -o job-hold-until=indefinite -t printbar-held-test %s\n' "$QUEUE" "$TESTFILE"
    LP_OUT="$(lp -d "$QUEUE" -o job-hold-until=indefinite -t printbar-held-test "$TESTFILE" 2>&1)"; RC=$?
    printf '%s\n[exit=%s]\n' "$LP_OUT" "$RC"
    TEST_JOB="$(sed -n 's/.*request id is \([^ ]*\).*/\1/p' <<<"$LP_OUT")"

    if [[ -n "$TEST_JOB" ]]; then
        # Make sure the test job can never stay behind, even if the script is interrupted.
        trap 'cancel "$TEST_JOB" >/dev/null 2>&1' EXIT
        sleep 1
        run lpstat -W not-completed -l -o "$QUEUE"
        run cancel "$TEST_JOB"
        sleep 2
        run lpstat -W completed -l -o "$QUEUE"
        if lpstat -W not-completed -o "$QUEUE" 2>/dev/null | grep -q "^$TEST_JOB "; then
            echo "WARNING: test job $TEST_JOB still active — cancel it by hand: cancel $TEST_JOB"
        else
            echo "RESULT 2: test job $TEST_JOB held and cancelled (no paper used)."
        fi
    else
        echo "RESULT 2: could not submit the held test job (see output above)."
    fi
    rm -f "$TESTFILE"
else
    echo "Skipped (--no-test-job). Showing completed history only:"
    run lpstat -W completed -l -o "$QUEUE"
fi

# ---------------------------------------------------------------------------
section "3. Does the NEW parser read this Pi's real output?"
if [[ -f "$STAGING/cups_manager.py" ]] && grep -q "find_lpstat_job_block" "$STAGING/cups_manager.py"; then
    JOBS_TO_CHECK="$JOB${TEST_JOB:+ $TEST_JOB}"
    printf '\n$ (from %s) CupsManager().get_job_progress(...) for: %s\n' "$STAGING" "$JOBS_TO_CHECK"
    ( cd "$STAGING" && "$VENV_PY" -I -c '
import sys, json
sys.path.insert(0, ".")
from cups_manager import CupsManager
c = CupsManager()
for j in sys.argv[1:]:
    p = c.get_job_progress(j)
    p.pop("raw", None)
    print(j, json.dumps(p))
' $JOBS_TO_CHECK )
    echo "Expected: $JOB -> state 'completed', verified true${TEST_JOB:+; $TEST_JOB -> state 'canceled'}."
else
    echo "Skipped: new agent files not found in $STAGING."
    echo "Copy them first:  sudo mkdir -p $STAGING && sudo cp <repo>/raspberry-pi-agent/*.py $STAGING/"
    echo "(Or set STAGING=/opt/printbar/current once the new release is installed.)"
fi

# ---------------------------------------------------------------------------
section "4. How long CUPS keeps job history"
run grep -inE "^\s*(MaxJobs|PreserveJobHistory|PreserveJobFiles|MaxJobTime)" /etc/cups/cupsd.conf
echo "(No lines = CUPS defaults: MaxJobs 500, PreserveJobHistory Yes.)"

# ---------------------------------------------------------------------------
section "5. Is pycups installed in the agent's Python?"
printf '\n$ %s -c "import cups"\n' "$VENV_PY"
if "$VENV_PY" -c "import cups" 2>/dev/null; then
    echo "RESULT 5: pycups PRESENT — the agent will use IPP job attributes first."
else
    echo "RESULT 5: pycups not installed — the agent falls back to ipptool, then lpstat."
fi

# ---------------------------------------------------------------------------
section "6. File ownership for the agent and the recovery script"
run ls -l /var/lib/printbar/
run ls -l /etc/printbar/printbar.env
printf '\n$ systemctl cat printbar-agent | grep User/EnvironmentFile/ExecStart\n'
systemctl cat printbar-agent 2>/dev/null | grep -E "^(User|Group|EnvironmentFile|ExecStart)=" || echo "(printbar-agent unit not found)"
run grep -E "^(KYOCERA_QUEUE|CANON_QUEUE|LOCAL_DATA_DIR|DOCUMENT_STORAGE_DIR|PRODUCTION_MODE|CLOUD_API_URL)=" /etc/printbar/printbar.env
echo "(Secrets are not printed.)"

# ---------------------------------------------------------------------------
section "7. The live (patched) cups_manager.py"
if [[ -f "$LIVE_AGENT/cups_manager.py" ]]; then
    run sha256sum "$LIVE_AGENT/cups_manager.py"
    printf '\n----- BEGIN %s/cups_manager.py -----\n' "$LIVE_AGENT"
    cat "$LIVE_AGENT/cups_manager.py"
    printf '\n----- END cups_manager.py -----\n'
else
    echo "Not found: $LIVE_AGENT/cups_manager.py"
fi

# ---------------------------------------------------------------------------
section "Extra: CUPS page log for the incident job"
JOBNUM="${JOB##*-}"
printf '\n$ grep " %s " /var/log/cups/page_log\n' "$JOBNUM"
grep " $JOBNUM " /var/log/cups/page_log 2>/dev/null || echo "(no page_log entry, or page logging is off)"

section "Done"
echo "Report saved to: $REPORT"
echo "Send that file back."
