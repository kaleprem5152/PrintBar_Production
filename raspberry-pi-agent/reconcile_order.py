#!/usr/bin/env python3
"""
PrintBar — reconcile ONE order that was flagged for manual review only because the
agent could not confirm that CUPS finished printing it.

This script NEVER submits a print job, never touches payments, and never edits the
cloud database directly. It:

  1. reads the local agent database (/var/lib/printbar/agent.db by default),
  2. checks the attempt's bound CUPS job id in CUPS (active list + completed history),
  3. with --apply, and only if CUPS shows "job-completed-successfully" for that exact
     job id, sends one signed `?action=reconcile` request to the cloud. The cloud
     re-checks attempt ownership, the bound CUPS job id, the order state and that no
     refund exists before moving the order to completed.

The request uses the deterministic eventId rec_<attemptId>, so running it twice is safe.

Usage on the Pi, from the installed release (dry run first, then apply).
Run with sudo: the env file is root-only; the script then drops to the agent.db owner.

  cd /opt/printbar/current
  sudo ./venv/bin/python reconcile_order.py \\
       --order PB-2026-00045 --expect-cups-job PRINTBAR_KYOCERA-38
  sudo ./venv/bin/python reconcile_order.py \\
       --order PB-2026-00045 --expect-cups-job PRINTBAR_KYOCERA-38 --apply
"""
import argparse
import json
import os
import sys

DEFAULT_ENV_FILE = "/etc/printbar/printbar.env"


def _load_env(path: str) -> None:
    if not path or not os.path.exists(path):
        return
    try:
        from dotenv import load_dotenv
        load_dotenv(path, override=False)
    except ImportError:
        with open(path, encoding="utf-8") as fh:
            for line in fh:
                line = line.strip()
                if not line or line.startswith("#") or "=" not in line:
                    continue
                k, v = line.split("=", 1)
                os.environ.setdefault(k.strip(), v.strip().strip('"').strip("'"))


def _drop_root_to_db_owner() -> None:
    """
    The env file is root-only, so this script is started with sudo. Once the env is
    read, switch to the owner of agent.db so SQLite never creates root-owned
    -wal/-shm files that the agent service (user 'printbar') could not open.
    """
    if not hasattr(os, "geteuid") or os.geteuid() != 0:
        return
    data_dir = os.environ.get("LOCAL_DATA_DIR", "/var/lib/printbar")
    db_file = os.path.join(data_dir, "agent.db")
    if not os.path.exists(db_file):
        raise SystemExit(f"ERROR: {db_file} not found; check LOCAL_DATA_DIR in the env file.")
    st = os.stat(db_file)
    if st.st_uid == 0:
        return
    os.setgroups([])  # drop root's supplementary groups too
    os.setgid(st.st_gid)
    os.setuid(st.st_uid)


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--order", required=True, help="Order id, e.g. PB-2026-00045")
    ap.add_argument("--expect-cups-job", required=True, help="The CUPS job id you expect, e.g. PRINTBAR_KYOCERA-38")
    ap.add_argument("--attempt", help="Backend attempt id, if the order has more than one candidate attempt")
    ap.add_argument("--env-file", default=DEFAULT_ENV_FILE, help=f"Agent env file (default {DEFAULT_ENV_FILE})")
    ap.add_argument("--apply", action="store_true", help="Actually send the reconcile request (default: dry run)")
    ap.add_argument("--retry-rejected", action="store_true", help="Clear an earlier 'rejected' reconcile marker and try again")
    args = ap.parse_args(argv)

    _load_env(args.env_file)
    _drop_root_to_db_owner()

    # Imported after the env is loaded so config picks up the real paths and secret.
    import db
    from cups_manager import CupsManager
    from agent import PrintBarAgent

    db.init_db()  # applies the v8 columns if the new agent has not started yet

    job = db.get_job(args.order)
    if not job:
        print(f"ERROR: order {args.order} is not in the local agent database.")
        return 2

    attempts = db.get_attempts_for_order(args.order)
    print("Local job:")
    print(json.dumps({k: job.get(k) for k in ("order_id", "job_ref", "status", "printer_name", "cups_job_id", "pages_to_print", "pages_printed", "recovery_state")}, indent=2, default=str))
    print("Local attempts:")
    for a in attempts:
        print(json.dumps({k: a.get(k) for k in ("id", "attempt_id", "attempt_no", "printer_queue", "cups_job_id", "cups_state", "pages_expected", "result", "error_msg", "reconcile_state", "started_at")}, default=str))

    if job.get("status") != "manual_review":
        print(f"REFUSED: local job status is '{job.get('status')}', not 'manual_review'.")
        return 3

    candidates = [a for a in attempts if a.get("cups_job_id") and a.get("result") in ("failed", "manual_review")]
    if args.attempt:
        candidates = [a for a in candidates if a.get("attempt_id") == args.attempt]
    if len(candidates) != 1:
        print(f"REFUSED: expected exactly one flagged attempt with a CUPS job id, found {len(candidates)}. Use --attempt.")
        return 3
    att = candidates[0]

    if att.get("cups_job_id") != args.expect_cups_job:
        print(f"REFUSED: attempt is bound to CUPS job '{att.get('cups_job_id')}', not '{args.expect_cups_job}'.")
        return 3

    if att.get("reconcile_state"):
        if args.retry_rejected and str(att["reconcile_state"]).startswith("rejected:"):
            with db.get_connection() as conn:
                conn.execute("UPDATE print_attempts SET reconcile_state = NULL WHERE id = ?", (att["id"],))
                conn.commit()
            att["reconcile_state"] = None
        else:
            print(f"REFUSED: attempt already has reconcile state '{att['reconcile_state']}'.")
            return 3

    att["job_pages_to_print"] = job.get("pages_to_print")

    agent = PrintBarAgent.__new__(PrintBarAgent)  # no __init__: no startup recovery, no polling, no fan thread
    agent.cups = CupsManager()

    outcome = agent.reconcile_attempt_from_history(att, dry_run=not args.apply)
    print("Outcome:")
    print(json.dumps(outcome, indent=2, default=str))

    action = outcome.get("action")
    if action == "would_reconcile":
        print("\nDRY RUN: CUPS confirms a clean completion. Re-run with --apply to send the reconcile request.")
        return 0
    if action == "reconciled":
        print("\nDONE: cloud accepted the reconcile. Check the tracking page and the cloud rows.")
        return 0
    if action == "not_completed":
        print("\nNOT RECONCILED: CUPS does not show a clean completion for this job. Leave it for manual review.")
        return 4
    if action == "rejected":
        print("\nREJECTED by the cloud. Nothing was changed there. Read the error above.")
        return 5
    print("\nNo change. Try again later (network or server error).")
    return 6


if __name__ == "__main__":
    sys.exit(main())
