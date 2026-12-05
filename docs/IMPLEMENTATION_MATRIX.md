# PrintBar — Implementation Matrix (2026-12-05)

> **Superseded in part.** This matrix was written before the first wave of fixes. For the current done/pending list see the "Project status" section of the top-level `README.md`. The rows below describe the state at the start of the session.

Basis: branch `hotfix/security-critical` at the commit that adds this file. Re-checked by hand against the source today; `npm test` 53/53, `tsc --noEmit` clean, `next build` OK (Next 16.2.6).
Status codes: **V** implemented and verified · **U** implemented, not verified · **P** partial · **N** not implemented · **B** blocked by hardware/external service.
This is a first pass: sections not yet read line by line are marked **U** or **P** and need the full audit in Phase 0 before any claim of readiness.

## The ten named findings, re-checked

| # | Finding | Current state in code | Status | Required correction | Test |
|---|---|---|---|---|---|
| 1 | `/kiosk` has no device auth | `src/app/kiosk/page.tsx` renders `<KioskApp/>` for anyone; no middleware/proxy exists | N | Pairing + short-lived HttpOnly kiosk session minted by the Pi (localhost endpoint); gate page and every `/api/kiosk/*` | Laptop/mobile get 401/redirect; revoked device loses access |
| 2 | PIN verify does not authenticate the device | Only per-IP in-memory limiter + (new) global DB failure cap, no device check | P | Require kiosk session on `verify-pin`; per-order lockout; constant-time compare | Brute force from unauthenticated client rejected |
| 3 | `sweepOldFiles()` is a no-op | `files.ts:250` returns `{ swept: 0 }`; no scheduler exists | N | Durable worker (Railway cron/service): 30-min unpaid/failed expiry, post-print delete + verify, retry, orphan scan | Unpaid order's objects gone ≤30 min; failure retried |
| 4 | Upload buffers whole file | `upload/route.ts:63,85` `req.formData()` + `arrayBuffer()` | N | Signed direct-to-Supabase upload, then server finalise (download once, signature check, count pages) | 100 concurrent 25 MB uploads, bounded memory |
| 5 | Webhook returns 200 on bad signature | `webhook/route.ts:44` and 9 more `200` exits incl. processing errors | N | 401 on bad signature, 400 on bad JSON, 5xx on transient failure; keep idempotency | Invalid sig, duplicate, replay, amount mismatch |
| 6 | PaymentSheet launches Cashfree checkout | `PaymentSheet.tsx` loads `cashfree.js` SDK modal; also keeps an `instant` simulation mode | N | Custom UPI-intent screen. Needs Cashfree docs + sandbox check that the merchant account allows S2S/UPI link | Sandbox success/fail/pending/cancel |
| 7 | Pi installer needs printers + credentials | `install.sh` still generates/accepts a secret; no pairing; queue names differ from live Pi | P | Admin-issued single-use pairing code; per-device secret; discovery; idempotent re-run | Fresh Pi OS run (**B**) |
| 8 | Printer detection / progress need hardware | `pycups` missing from `requirements.txt` so progress falls back to `lpstat` | B | Add `pycups`; check `job-impressions-completed` with `ipptool` on the real printers | Real print on both printers |
| 9 | Landing page shows ₹2 / ₹8 | `src/app/page.tsx:43,47` | N | Remove from landing page only; keep backend + checkout pricing | Grep + visual check |
| 10 | Test totals disagree | 47 (audit) / 51 (hotfix PR) / 53 (today). Several tests copy logic instead of importing `src/` | P | Report one number from one command; convert copied-logic tests | `npm test` in CI |

## Rest of the requirement list

| Area | Requirement | Status | Note |
|---|---|---|---|
| Admin | scrypt, DB sessions, RBAC, no master password, revoke on logout | U | Fixed in hotfix by tests that read source; not run against a real DB. CSRF, password reset, idle timeout, per-IP login limit still **N** |
| Payments | PIN only after confirmed payment; atomic one-way paid | U | Guard added in hotfix; webhook still acks errors (finding 5); no amount check in verify; no poller for pending payments |
| Payments | Idempotent webhook, no duplicate PIN | P | Unique index on `cashfree_payment_id` exists in SQL but not in `schema.ts`; production state **unchecked** |
| Payments | Refunds | P | Admin engine is good; device refunds are not idempotent |
| Privacy | 30-minute deletion, retry, verification | N | See finding 3; deletion is verified by re-read only inside `cleanupOrderFiles` |
| Kiosk | Single global device secret → per-device | N | `devices.secretHash` unused |
| Printing | Attempt identity, durable outbox, reconciliation | U | Strong design per audit; Pi pytest **not run** here |
| Printing | Routing B&W→Kyocera, colour→Canon, safe fallback | U | Present in code; needs hardware |
| Printing | Printer states/paper inventory | P | Estimated vs measured values not separated |
| Pi | `printbar` CLI (status, diagnose, repair, update, …) | N | Audit found the CLI does not exist |
| Pi | Update with checksum + rollback | N | `upgrade.sh` has neither |
| Kiosk UX | Back/cancel confirmations, no dead ends, 10-inch scaling | U | `FitStage` exists; not reviewed or tested |
| Platform | 100-user load tests (A–F) | N | No k6/Artillery scripts yet; thresholds not defined |
| Platform | Migrations | P | Journal has only `0000`; production came from hand-run scripts; `drizzle-kit push` is unsafe until reconciled |
| Platform | Dependencies | P | Next 16.2.6 is flagged critical by `npm audit`; 16.5.0 install failed (network) |
| Platform | DB TLS | P | Verification opt-in via `DATABASE_CA_CERT` (new); off by default |
| Platform | Health check, structured logs, env validation | N | `railway.json` has no health check path |
| Docs | Pilot plan, SGU checklists, refund/jam/refill procedures | N | Not started |

## Cannot be proven from a laptop

Real printers/CUPS/Pi, real UPI payments, the production database schema, Railway resource limits, a fresh Raspberry Pi OS install, the SGU site. These stay **unverified** until run on site; nothing here should be called production-ready.

## Proposed order (each phase: tests, review, commit)

0. Finish audit: read every route/table/migration, run Pi pytest, get production schema dump (read-only) and compare to `schema.ts`.
1. Land the hotfix (merge, rotate admin passwords, set `PIN_SALT`), then Next 16.5.0.
2. Webhook correctness (finding 5) + payment state, amount checks, reconciliation poller.
3. Cleanup worker (finding 3).
4. Kiosk identity: pairing, per-device secrets, kiosk session, gate `/kiosk` (findings 1, 2, 7).
5. Direct upload (finding 4), then load tests A–F against staging with thresholds fixed beforehand.
6. UPI-intent UI (finding 6) after a sandbox check of what the account allows.
7. Pi: `pycups`, progress, CLI, installer, update/rollback; hardware test.
8. Landing/admin/kiosk UI cleanup (finding 9 is a one-line change and can go earlier).
9. Deployment package, pilot.
