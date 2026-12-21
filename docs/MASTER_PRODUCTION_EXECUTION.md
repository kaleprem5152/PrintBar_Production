# PrintBar master production execution

Base: `hotfix/security-critical` (worktree `PrintBar_hotfix`), which already contained `origin/main` `77e815c`.
Started 2026-12-11, last updated 2026-12-12. This file is the single source of truth for task status.
Nothing here is pushed. All commits are local.

Statuses: NOT_STARTED, IN_PROGRESS, IMPLEMENTED, AUTOMATED_TESTED, INTEGRATION_TESTED, HARDWARE_VERIFIED, BLOCKED_EXTERNAL.
No task is INTEGRATION_TESTED or HARDWARE_VERIFIED: nothing was run against a real Postgres, Cashfree sandbox, Pi, printer, relay or fan.

## Final checks (run by the coordinator on commit da5d35f)

| Check | Command | Result |
|---|---|---|
| Types | `npx tsc --noEmit` | exit 0, no errors |
| Node tests | `npm test` | 415 tests, 415 pass, 0 fail |
| Lint | `npx eslint .` | 0 errors, 21 warnings |
| Build | `npm run build` | compiled successfully |
| Schema drift | `node --experimental-strip-types scripts/gen-schema-sql.mjs --check` | exit 0 |
| Pi agent (unittest) | `cd raspberry-pi-agent/tests; python -m unittest test_hardening test_pair test_scripts test_thermal_controller test_lane_a_agent test_lane_a_kiosk` | 190 tests, OK, 2 skipped (no AF_UNIX on Windows) |
| Pi agent (pytest-style) | run through a throwaway shim outside the repo, NOT real pytest | test_completion_reconcile 39, test_auth 10, test_agent 5, test_config 9, test_cups_manager 7, test_db 5, test_printer_monitor 9, test_production_defects 16: all passed under the shim |
| Load tests | k6 | not run (k6 not installed). UNMEASURED. |
| `npm audit --omit=dev` | read-only | 4 vulnerabilities (2 critical, 2 high), mostly Next.js 16.2.6. Not upgraded. See SECURITY_AUDIT.md. |

Baseline before this work: tsc clean, 220 tests, lint 0 errors / 59 warnings, build passed.

## Commits (local, on hotfix/security-critical)

e3a3fa0 dead prototype route removed; 0528cad reconcile fix, backend/kiosk side; 6df8c86 payments + kiosk UI; c1fabdd admin redesign; f865c24 Pi fan/kiosk; b585a22 remaining admin pages; 2120e38 Pi reconcile port; ea0021c backend state machine, pricing, migrations; a4c0289 migration safety; 00dd326 review fixes; e7dc4e4 Pi review fixes; da5d35f device HMAC v3.

## Task register

| Part | Work | Status |
|---|---|---|
| 0 | Branch reconciliation: print-completion fix from `fix/print-completion-reconcile` ported (backend, kiosk, Pi agent). `origin/fix/cups-completion-reconciliation` was not merged: it overlaps the same route and the local fix is the superset. | AUTOMATED_TESTED |
| 1 | Audit and defect register | IMPLEMENTED (see register below) |
| 2 | Customer flow: server-side pricing from one source, upload limits | AUTOMATED_TESTED |
| 3 | Cashfree: one shared webhook handler, session reuse, create-order guard, expiry from `created_at`, refund sums, new PaymentSheet, UPI QR/intent behind `CASHFREE_ORDER_PAY_UPI` | AUTOMATED_TESTED. Sandbox BLOCKED_EXTERNAL. |
| 4 | Backend: central `transitionOrder`, stuck-order sweep, fallback guard, device binding, atomic paper deduction, document cleanup, migrations | AUTOMATED_TESTED. Real Postgres BLOCKED_EXTERNAL. |
| 5 | Admin dashboard redesign (all pages), fan override, manual-review resolve | AUTOMATED_TESTED. Not viewed in a browser. |
| 6 | Kiosk UI: state machine, PIN lockout, keyboard input, terminal lock; Chromium flags and policy | AUTOMATED_TESTED. Real 1280x800 display BLOCKED_EXTERNAL. |
| 7 | Fan automation (`thermal_controller.py`, `gpio_manager.py`, `fan_config.py`), heartbeat `thermal`, admin display and override | AUTOMATED_TESTED with a fake GPIO backend. Relay, wiring, fans BLOCKED_EXTERNAL. |
| 8 | Observability: thermal alert (>=75C or fault), existing alerts, `/api/ready` cleanup status | IMPLEMENTED. Alert routing/notification BLOCKED_EXTERNAL. |
| 9 | Performance: SQL-aggregated stats, paging, bounded sweeps; load scenarios G to K written | IMPLEMENTED. Load results UNMEASURED. |
| 10 | Tests | See final checks above |
| 11 | Deployment: env validation, `check-env.mjs`, health version, graceful shutdown, migration runner with locks, rollback docs | IMPLEMENTED. Real Railway BLOCKED_EXTERNAL. |
| 12 | Docs | FAN_CONTROL, HARDWARE_COMMISSIONING, KIOSK_OPERATIONS, PAYMENT_FLOW, DEPLOYMENT_AND_ROLLBACK, SECURITY_AUDIT, ORDER_STATE_MACHINE written. PRODUCTION_READINESS and TEST_RESULTS updated. |
| 13 | Device HMAC v3 (query string signed), staged rollout | AUTOMATED_TESTED. Real Pi BLOCKED_EXTERNAL. |

## Defect register (all items were read in code; fixed items are AUTOMATED_TESTED only)

Fixed: P0-1 pricing split; P0-2 create-order rewinding paid orders; P0-3 admin cancel/refund not reaching the order; P0-4 wrong Cashfree order id in refund/cleanup calls; P0-5 fallback reprint guard; P1-1 order token in admin mirror; P1-2 PIN brute force (reservation before lookup, per-device lock); P1-3 agent routes not bound to device; P1-4 stale status writes; P1-5 central transition table; P1-6 stuck-order sweep (with the review's R1/R2/R3 corrections); P1-7 cleanup Cashfree id; P1-8 cleanup scheduler and required `CRON_SECRET`; P1-9 refund ledgers summed with a cross-ledger block; P1-10 maintenance/pause flags in create-order; P2 items 2, 4 to 7, 9 to 19; review R1 to R26 except where listed below; webhook routes consolidated.

Known open or partial:
- Refund race: the local refund row is written after the Cashfree call, so a small cross-ledger race remains. Fix is to reserve the row before the gateway call.
- Legacy refund rows with status `PENDING`/`SUCCESS` are not covered by the one-active-refund unique index.
- `orders_active_pin_uidx` still lists `failed`: a harmless superset, documented.
- `create-order` kiosk readiness uses the configured `DEVICE_ID`: a multi-kiosk product decision.
- The `/track/...?k=` return URL given to Cashfree still carries the order token.
- Kiosk has no cancel/release call after the PIN is accepted (the agent claims the job at once); the UI says so honestly.
- Real-Postgres behaviour of every new SQL path is unverified (candidate query, `updated_at` guard, settings-row leases, advisory locks, `FOR UPDATE`, concurrent index file).
- Next.js 16.2.6 has open advisories; an upgrade needs a staging branch and smoke test.
- Pi side: the "job number recycled on another queue" guard from the original fix was not ported; real `lpstat`/IPP output is unchecked.
- Server does not use the heartbeat `activeJob` field as sweeper liveness.

## Owner decisions

- A partial refund that completes asynchronously moves the order to `failed` (matching the admin ledger). Confirm.
- Treat unknown public database hosts as remote (safer, may break an existing deploy)? Currently they are not.
- Whether to bump the Pi agent version for release.

## Owner actions before any deploy

1. Set on Railway: `CRON_SECRET` (16+ chars), `DEVICE_KEY_MASTER` (32+ chars), `DATABASE_CA_CERT` for a remote database. Check with `node --experimental-strip-types scripts/check-env.mjs`.
2. Back up the database. Run `migrate.mjs --plan` on staging first, then production in a maintenance window, then `drizzle/manual/fk-validate-001.sql` off-peak. Optional `unique-indexes-concurrent-001.sql` first.
3. Run the `customer_ref` backfill SQL (in the backend lane notes and ORDER_STATE_MACHINE.md).
4. Device signature rollout: deploy the server first, upgrade agents, then set `ALLOW_PATH_ONLY_DEVICE_SIGNATURE=false`. A v3 agent against an old server gets 401.
5. Upgrade Next.js on a staging branch.

## Blockers needing the owner (BLOCKED_EXTERNAL)

- Real `pytest` (an install; the owner has not approved one). Until then the pytest-style Pi suites are shim-run only.
- Cashfree sandbox credentials: UPI QR/intent shapes, termination endpoint on the pinned API version, webhook retry signing, real refund flows.
- Real Postgres and Supabase for migrations, cleanup and concurrency checks.
- Physical Pi, printers, relay, fans, 1280x800 display, keyboard or keypad input.
- k6 for load results.
- A browser pass over the admin and kiosk screens.

## Final readiness classification

READY FOR INTERNAL TESTING. Not ready for a supervised SGU pilot until the external verification above is done: real Postgres migration rehearsal, Cashfree sandbox payments and refunds, and a commissioned Pi with the fan relay signed off by an electrician. Not ready for public production.
