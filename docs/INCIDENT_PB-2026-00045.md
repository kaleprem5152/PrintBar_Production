# Incident PB-2026-00045: printed, but reported as failed

**Order** PB-2026-00045 · **Attempt** ATT-DB11DB6651DEC2C7 · **CUPS job** PRINTBAR_KYOCERA-38 · **Kiosk** PB-K01

The Kyocera printed the page. The kiosk and tracking page stayed at 0%, and the cloud order ended in `requires_manual_review`.

## Root cause

1. **Agent missed the completion.** `get_job_progress` ran `lpstat -l PRINTBAR_KYOCERA-38`. That form lists only unfinished jobs. Once the job had printed, the output was empty and the exit code 0, which the old parser read as `processing` (verified).
   - The completed-history fallback only ran on a non-zero exit, so it never ran.
   - After 120 s the monitor raised a timeout. The except block marked the job `manual_review` and sent `?action=fail` with `manualReview: true`.
   - **Unchecked on the Pi:** that `lpstat -l <job>` really prints nothing with exit 0. Run `lpstat -l PRINTBAR_KYOCERA-38; echo "exit=$?"` to confirm.
2. **The cloud recorded a failure.** The `fail` action set:
   - the attempt to `manual_review`;
   - the order to `requires_manual_review`, with `refundStatus = REFUND_REQUIRES_REVIEW` and `pin = null`.

   No refund was issued (manual review is excluded from auto-refund), and the cloud copy of the document was deleted.
3. **The screens stayed at 0%.**
   - Progress is `pagesPrinted / pagesToPrint`. `pagesPrinted` only rises through impressions (never available from `lpstat`) or `complete`, which never came.
   - The kiosk poll only left the Printing screen on `completed` or `failed`.
   - The tracking page had no `requires_manual_review` state.
4. **The cloud cannot complete it as things stand.** `?action=complete` refuses with 409 for an attempt that isn't `queued`/`printing`, and for an order in `requires_manual_review`. Sending `complete` now would 409 forever in the outbox.

## What changed

| Area | Change |
|---|---|
| `raspberry-pi-agent/cups_manager.py` | `get_job_progress` reads the active list, then completed history, for the **exact** job id on its queue (`LC_ALL=C`). Only `job-completed-successfully` counts as printed. Canceled, aborted and with-errors jobs, and jobs CUPS has no record of, never do. Uses pycups when installed. |
| `raspberry-pi-agent/agent.py` | A monitor timeout no longer reports failure: one final history check, then the attempt is deferred (`awaiting_cups`). A background reconciler finishes it from CUPS: completed → `complete`; fault → manual review; still unknown after `DEFERRED_MONITOR_DEADLINE_SECONDS` (30 min) → manual review. |
| | Restart recovery re-sends completions for locally completed attempts instead of failing them, defers jobs still in CUPS, and always flags `manualReview: true`. |
| | Duplicate cloud claims of an order this kiosk already handled are never printed again. |
| | Completion events use the deterministic eventId `cmp_<attemptId>`. |
| | Manual-review attempts flagged **only** for unconfirmed completion are re-checked against CUPS history (72 h window) and reconciled. |
| `raspberry-pi-agent/db.py` | Schema v7 adds `pages_expected` and `reconcile_state` on attempts, and `last_status` on the outbox. The outbox stops retrying on 400 and 409 (`dead_letter`, logged as ERROR on the Pi and counted in the heartbeat's `outbox` stats, which the cloud does not store yet). 401, 403, 404, **422** (e.g. a completion that reached the cloud before its bind), 5xx and network errors still retry. |
| `raspberry-pi-agent/reconcile_order.py` | One-off, dry-run-by-default recovery for a single order. |
| `src/app/api/device/jobs/[orderId]/route.ts` | New `?action=reconcile` (device HMAC). Rules are in `src/lib/server/print-reconcile.ts` (see below). `fail` no longer overwrites a `completed` order. |
| `src/components/kiosk/*` | Kiosk leaves the Printing screen for `requires_manual_review`, `refund_pending`, `refunded` and `cancelled`, showing a "staff will check" screen that returns to idle after 60 s. |
| `src/components/print/OrderView.tsx` | Headings and tracker steps for those states, plus queued/processing/fallback. Polling stops only when the order is final. |

`reconcile` accepts the request only when **all** of these hold:
- the attempt belongs to this order and device;
- the printer and the bound CUPS job id match;
- the attempt is `manual_review` and the order is `requires_manual_review`;
- the CUPS evidence is `completed` with `job-completed-successfully`;
- there is no refund in either ledger, and `refundedAmount = 0`.

Inside one transaction it:
- moves the attempt (CAS) and the order (CAS) to completed;
- deducts paper once;
- writes a `device_events` row holding the evidence, the previous state and the original failure reason.

It also logs a `reconciliation_matched` audit event. The normal `complete` action is unchanged.

The refund check is repeated inside the transaction after locking the order row (`SELECT … FOR UPDATE`). The admin refund path locks `print_jobs`/`payments`, not `orders`, so a refund started in the same instant is narrowed down but not fully serialised. Making the admin refund lock `orders` too would close it.

## A. Recover PB-2026-00045

The procedure never submits a print job and never touches payments. The cloud document is already deleted, so a reprint is impossible anyway. **Until this is done, don't click Refund or Reconcile for this job in the admin dashboard.**

**0. Read-only checks** on the cloud DB:

```sql
SELECT order_id,status,device_id,pages_to_print,pages_printed,refund_status,refundable_amount,refunded_amount,failure_reason,cups_job_id FROM orders WHERE order_id='PB-2026-00045';
SELECT attempt_id,status,printer_name,cups_job_id,pages_attempted,failure_reason FROM device_print_jobs WHERE order_id='PB-2026-00045';
SELECT event_id,action,payload,created_at FROM device_events WHERE order_id='PB-2026-00045' ORDER BY created_at;
SELECT id,status,requested_amount FROM refund_transactions WHERE order_id='PB-2026-00045';
SELECT id,refund_ref,status,amount_paise FROM refunds WHERE job_id='PB-2026-00045';
SELECT unnest(enum_range(NULL::audit_event_type));
```

Expected:
- order `requires_manual_review`, with `REFUND_REQUIRES_REVIEW` and `refunded_amount = 0`;
- attempt `ATT-DB11DB6651DEC2C7` is `manual_review`, bound to `PRINTBAR_KYOCERA-38`, printer `kyocera_pa3500x`;
- there are no refund rows.

If anything differs, stop: the reconcile will refuse anyway, and the order needs a person. If `reconciliation_matched` is missing from the enum, the audit row is skipped (logged), but the `device_events` row still records everything.

On the Pi:

```bash
lpstat -l PRINTBAR_KYOCERA-38; echo "exit=$?"
lpstat -W completed -l -o PRINTBAR_KYOCERA
sudo grep ' 38 ' /var/log/cups/page_log
```

**1. Deploy the backend** (Railway). It's safe with the old agent, which never calls `reconcile`. Then restart the kiosk browser (`sudo systemctl restart printbar-kiosk`) so Chromium loads the new kiosk screens. The old screens already handle `completed`, so this doesn't affect this order's recovery.

**2. Stage the new agent files on the Pi without restarting the service:**

```bash
sudo mkdir -p /opt/printbar/agent-staging
sudo cp raspberry-pi-agent/*.py /opt/printbar/agent-staging/
cd /opt/printbar/agent-staging
```

**3. Dry run**, then apply. It refuses unless the local attempt is bound to exactly `PRINTBAR_KYOCERA-38`:

```bash
sudo /opt/printbar/venv/bin/python reconcile_order.py --order PB-2026-00045 --expect-cups-job PRINTBAR_KYOCERA-38
sudo /opt/printbar/venv/bin/python reconcile_order.py --order PB-2026-00045 --expect-cups-job PRINTBAR_KYOCERA-38 --apply
```

- The dry run must print `would_reconcile` with `cupsReason: job-completed-successfully`.
- Apply sends one request with eventId `rec_ATT-DB11DB6651DEC2C7`. Re-running it is harmless.
- The script runs `init_db()`, which adds the v7 columns. The running old agent ignores them.

**4. Verify.** Re-run the step 0 queries. Expect:
- order `completed`, with `pages_printed = 1`, `refund_status = NOT_REQUIRED` and `completed_at` set;
- attempt `completed`, with a `notes` entry holding the original failure;
- a `device_events` row with action `reconcile`.

The customer's tracking page shows 100% and Completed within about 8 s.

**5. Install the new agent permanently:** `sudo bash upgrade.sh`, then `sudo bash doctor.sh`.

If the backend wasn't deployed first, the agent may record `rejected:400`. In that case, re-run step 3 with `--retry-rejected`.

## B. Rollout notes

- **Order matters:** backend first, then agent.
- The Pi's current `cups_manager.py` has a local patch that this version replaces. Diff it before running `upgrade.sh`.
- **pycups** (python3-cups) is optional and is **not** installed by this change. Without it, completion still works from `lpstat`, but there are no live page counts, so progress goes from 0% to 100% at completion. Installing it needs an approval.
- New env knobs (defaults in `config.py`):
  - `DEFERRED_MONITOR_DEADLINE_SECONDS=1800`
  - `RECONCILE_INTERVAL_SECONDS=15`
  - `MANUAL_REVIEW_RECHECK_INTERVAL_SECONDS=300`
  - `MANUAL_REVIEW_RECHECK_WINDOW_HOURS=72`
- **CUPS history retention** decides how long a finished job can be reconciled (`MaxJobs`, `PreserveJobHistory` in `/etc/cups/cupsd.conf`). **Unchecked** on the Pi.

## Tests

- `raspberry-pi-agent/tests/test_completion_reconcile.py`: 37 cases (including a completion that reaches the cloud before its delayed bind). Parser cases use the real completed-history output from this incident; the canceled and aborted fixtures are **constructed** from CUPS keyword names and should be replaced with captured output. Also covers the timeout deferral, the reconciler, restart recovery, the duplicate-claim guard, the outbox, the reconcile path, and the recovery script.
- `tests/print_reconcile.test.js`: imports the real `print-reconcile.ts` rules.
- **Checks run (1 Dec 2026):** `npm run typecheck` clean; `npm run lint` 0 errors (57 warnings, none from this change); `npm test` 47/47; `npm run build` passes; agent suite 90/90 under pytest 9.2. The new kiosk screen was checked in `/kiosk/gallery`.
