# PrintBar master production execution

Base: `hotfix/security-critical` (worktree `PrintBar_hotfix`), which already contains `origin/main` `77e815c`.
Started: 2026-12-11. This file is the single source of truth for task status.

Statuses: NOT_STARTED, IN_PROGRESS, IMPLEMENTED, AUTOMATED_TESTED, INTEGRATION_TESTED, HARDWARE_VERIFIED, BLOCKED_EXTERNAL.

## Baseline (measured 2026-12-11, before any change in this assignment)

| Check | Command | Result |
|---|---|---|
| Types | `npx tsc --noEmit` | clean |
| Node tests | `npm test` | 220 pass, 0 fail |
| Lint | `npx eslint .` | 0 errors, 59 warnings |
| Pi agent tests | `python -m unittest discover -s raspberry-pi-agent/tests` | not run: `pytest` is not installed on this machine (6 import errors, all `No module named 'pytest'`). Needs owner OK to install, see Blockers. |
| Build | `npm run build` | not yet run |
| Load tests | `loadtests/` | not yet run |

## Branch situation (must be resolved before merge)

Three branches change the same print-completion code, mainly `src/app/api/device/jobs/[orderId]/route.ts`:

- `origin/fix/cups-completion-reconciliation` (3 commits ahead of main): touches `device/jobs/[orderId]/route.ts`, `OrderView.tsx`, `orders.ts`.
- local `fix/print-completion-reconcile` in `PrintBar_Production` (1 commit, not pushed, 19 files): touches the same route, kiosk screens, adds `src/lib/server/print-reconcile.ts` and `tests/print_reconcile.test.js`.
- `hotfix/security-critical` (this base): has its own version of the route.

Task R1: diff the three, pick one reconciliation design, port the rest. Status: NOT_STARTED. Do not merge any of them blind.

## Defect register (only items verified in the current code)

| ID | Sev | Finding | Status |
|---|---|---|---|
| D1 | P1 | `POST /api/payments/prototype` signed a payment id with HMAC for any pending order and fell back to the secret `"printbar-test-secret"`. No caller existed. Removed the route and `signPayment`. | AUTOMATED_TESTED (tsc clean, 220 pass) |
| D2 | P3 | 59 lint warnings, including `react-hooks/set-state-in-effect` and unused disable directives. | NOT_STARTED |

More entries will be added as each area of Part 1 is reviewed. Nothing is listed here that has not been read in the code.

## Task register

Parts of the assignment, each with its first concrete step. Everything is NOT_STARTED unless marked.

| # | Part | First step | Status |
|---|---|---|---|
| 0 | Branch reconciliation (R1) | diff three branches | NOT_STARTED |
| 1 | Full audit and defect register | routes, schema, migrations, workers, env vars | IN_PROGRESS (D1 found) |
| 2 | Customer flow limits (25 MB, 5 docs, formats, pricing server-side) | read `upload-core.ts`, `pricing.ts`, `quote.ts` | NOT_STARTED |
| 3 | Cashfree payment sheet upgrade | read current Cashfree docs, then `PaymentSheet.tsx`, `payments-core.ts`, webhook routes (`payments/webhook` and `webhooks/cashfree` both exist: check for duplication) | NOT_STARTED |
| 4 | Backend state machine, idempotency, inventory, deletion | read `orders.ts` `ALLOWED_TRANSITIONS`, `reconciliation.ts`, `cleanup` | NOT_STARTED |
| 5 | Admin dashboard redesign | inventory existing `src/app/admin` modules | NOT_STARTED |
| 6 | Kiosk lockdown and navigation | read `start-kiosk.sh`, Chromium policy, `KioskApp.tsx`; confirm real display resolution and input device | NOT_STARTED |
| 7 | Fan control | `agent.py` mentions fan/thermal/gpio; no `thermal_controller.py` yet | NOT_STARTED |
| 8 | Observability and alerts | `admin/alerts` exists; map to the alert list in Part 8 | NOT_STARTED |
| 9 | Performance | run `loadtests/` against a local build | NOT_STARTED |
| 10 | Tests (tsc, lint, build, Node, Python, k6, security) | baseline recorded above | IN_PROGRESS |
| 11 | Deployment and rollback docs | `docs/ROLLBACK.md`, `RAILWAY_DEPLOY.md` exist; update | NOT_STARTED |
| 12 | Required docs (9 files) | `PRODUCTION_READINESS.md`, `TEST_RESULTS.md`, `ROLLBACK.md` exist; the rest are missing | NOT_STARTED |

## Blockers needing the owner

- Installing `pytest` (dev dependency, `raspberry-pi-agent/requirements-dev.txt`) to run the Pi agent tests.
- Real Cashfree sandbox credentials for payment integration tests.
- Physical Pi, printers, relay and fans for HARDWARE_VERIFIED items.
- The actual kiosk display resolution and input device (keyboard, keypad or GPIO buttons).
