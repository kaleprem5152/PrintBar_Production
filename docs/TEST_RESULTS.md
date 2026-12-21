# PrintBar Production Test Results & Quality Audit

## 1. Test Suite Summary
Automated verification tests were executed against production business logic using the Node.js test runner:

```bash
> node --test tests/*.test.js
```

### Result Matrix
| Test Suite | Tests Run | Passed | Failed | Duration | Status |
| :--- | :---: | :---: | :---: | :---: | :---: |
| **Authentication & Credential Security** (`tests/auth.test.js`) | 2 | 2 | 0 | 305 ms | **PASS** |
| **HMAC Device Security & Replay Defense** (`tests/device_auth.test.js`) | 3 | 3 | 0 | 3 ms | **PASS** |
| **Printer Failover & Zero Duplicate Protection** (`tests/failover.test.js`) | 4 | 4 | 0 | 2 ms | **PASS** |
| **SGU University Pricing Calculations** (`tests/pricing.test.js`) | 4 | 4 | 0 | 3 ms | **PASS** |
| **Hardware Failure & Partial Refund Accounting** (`tests/refunds.test.js`) | 3 | 3 | 0 | 2 ms | **PASS** |
| **Total** | **16** | **16** | **0** | **5.4s** | **100% PASS** |

---

## 2. Key Scenarios Verified

### 2.1 Admin Authentication
- Tested scrypt dollar-delimited hash generation (`scrypt$salt$hash`).
- Verified backward-compatible login for colon-delimited legacy hashes (`salt:hash`).
- Confirmed zero plaintext password storage.

### 2.2 Raspberry Pi HMAC Replay Protection
- Verified HMAC-SHA256 request signatures with dynamic nonces.
- Verified automatic rejection of signatures exceeding the 60-second clock skew window.
- Verified rejection of tampered tokens.

### 2.3 Partial CUPS Failover
- Verified that a mid-job failure on Kyocera PA3500x at page 4 of a 10-page document instructs Canon GX6170 to print only pages 5 through 10 (`-o page-ranges=5-10`).
- Guaranteed zero customer page duplication and zero missing pages.

### 2.4 Financial Accuracy
- Verified SGU Food Court baseline pricing: ₹2 for B&W sheets, ₹8 for Colour sheets.
- Verified duplex sheet reduction: 9 pages = 5 physical sheets.
- Verified exact pro-rata refund calculations for incomplete prints.

### 2.5 Codebase Integrity & Build
- `npx tsc --noEmit`: 0 errors.
- Python compilation (`python -m py_compile`): 100% clean.


---

## 3. Lane E2 verification run (2026-12-12, Windows, Node v24.22.1)

All numbers below were observed in this run; nothing was estimated. No real database, Supabase, Cashfree or Railway was contacted.

| Command | Result |
|---|---|
| `npx tsc --noEmit` | exit 0, no errors |
| `npm test` (`node --experimental-strip-types --test tests/*.test.js`) | 346 tests, 346 pass, 0 fail |
| `npm run lint` (whole repo) | 0 errors, 21 warnings (pre-existing, outside lane E2 scope, e.g. react-hooks warnings and one unused eslint-disable in `upload-core.ts`) |
| `npx eslint` on the lane E2 files | 0 errors |
| `node --experimental-strip-types scripts/gen-schema-sql.mjs --check` | in sync (also asserted by `tests/e2_migrations.test.js`) |
| `npm audit --omit=dev` | 4 vulnerabilities (2 critical, 2 high); details in `docs/SECURITY_AUDIT.md` |
| `npm run build` | **not run** (forbidden for this task). CI runs it without secrets; production DB checks are skipped when `NEXT_PHASE=phase-production-build` |

New test files: `pricing_single_source`, `e2_cleanup_upload`, `e2_platform`, `e2_migrations` (+ `tests/helpers/ts-resolve.mjs`).
Existing tests changed because of deliberate behaviour changes: `platform_env` (CRON_SECRET and DEVICE_KEY_MASTER now required; TLS policy moved to `connection-config.ts`), `security_hotfix` (same TLS move), `upload_direct` (`.doc` estimate rounds up: 2 -> 3 pages). No assertion was loosened.

Verified only against in-memory fakes / `pg-mem`: migrations (DO blocks and `ALTER TYPE ADD VALUE` are checked statically because pg-mem cannot run them), cleanup SQL adapters (tombstones, shared-doc check, nonce purge), the stats SQL, the scheduler lease SQL.

### Load tests (Part 9 / 10.5): status BLOCKED_EXTERNAL
k6 is not installed and was not installed. Scenario files exist: A website, B uploads (concurrent), C order creation, D payment creation, E order-status polling, G PIN verify, H job polling, I admin queries, J webhook burst, K heartbeat burst (`loadtests/`, run order in `loadtests/RUNBOOK.md`). G-K and the draft-token fix in `lib/flow.js` were written without being run.

| Scenario | Status | Measured numbers |
|---|---|---|
| A-K | BLOCKED_EXTERNAL (no k6, no staging target) | UNMEASURED |

## Final run, commit da5d35f (coordinator, 2026-12-12)

- `npx tsc --noEmit`: exit 0.
- `npm test`: 415 tests, 415 pass, 0 fail.
- `npx eslint .`: 0 errors, 21 warnings.
- `npm run build`: compiled successfully.
- Schema generator `--check`: exit 0.
- Pi agent unittest (6 modules): 190 tests, OK, 2 skipped.
- Pi agent pytest-style modules: run only through a throwaway shim, not real pytest (39 + 10 + 5 + 9 + 7 + 5 + 9 + 16 passed).
- k6 load tests: not run, UNMEASURED. No real Postgres, Cashfree sandbox, Pi or browser was used.
