# Security audit notes (lane E2 scope: database, cleanup, pricing, env, deployment, dependencies)

## 1. Findings fixed in this lane

| Id | Finding | Fix | Evidence |
|---|---|---|---|
| P0-1 | Customers charged from `pricing_config`; admin published `pricing_versions` | `POST /api/orders` now charges from the active `pricing_versions` row (read-only `readChargePricing`, defaults Rs2/Rs8, 503 if unreadable). `/print` page and `/api/config` use the same card. One formula (`priceSheets`) for charge, public quote and admin preview | `tests/pricing_single_source.test.js` |
| P1-7/12 | Cleanup asked Cashfree with the numeric cf id | lookup by merchant `orderId`; ACTIVE/PAID/404/unreachable are kept | `tests/e2_cleanup_upload.test.js` |
| P1-8 | Deletion depended on an external cron; `CRON_SECRET` optional | required in production; in-process leased sweep; ready reports last run | `tests/e2_platform.test.js` |
| P2-2 | `cashfree_payment_id` uniqueness | `pt_cf_payment_uidx` (guarded) | `tests/e2_migrations.test.js` |
| P2-7 | `device_nonces` never pruned | 60 min TTL purge, bounded | cleanup test |
| P2-9 | `DEVICE_KEY_MASTER` optional | required in production | env tests |
| P2-10 | draft token client generated: cap bypass | server-side per-client cap (40 live docs, hashed address, DB advisory-locked); doc/docx estimates flagged + rounded up | upload tests |
| P2-11 | signed URL (~2 h) outlives 15 min row; shared doc ids | 130 min tombstone; reference check across orders | cleanup test (fake repo) |
| P2-13/14 | migration drift, missing FKs / uniques | generated additive migrations, verify-schema, NOT VALID FKs | migration tests (pg-mem only) |
| P2-15 | `.env.example` out of date | complete, test-enforced | platform test |
| P2-16 | DB TLS `rejectUnauthorized:false`, localhost fallback | fail closed in production (not during `next build`) | platform test |
| P2-19 | `/api/admin/stats` loaded all orders | one grouped SQL query, same response shape | source test; SQL unverified on real Postgres |
| P3-2 | `/demo` reachable in production | `notFound()` in production | source test |
| P3-3 | CSP | left alone (report-only rollout via `CSP_ENFORCE`) | n/a |
| DEV-1 | Device HMAC (v1/v2) signed only METHOD:path:ts:nonce:bodySha[:deviceId]; the query string was stripped, yet `POST /api/device/jobs/[orderId]?action=complete\|fail\|fallback\|reconcile\|...` (and `GET /api/agent/commands?kioskId=`) pick behaviour from it. A party able to modify a signed request in transit could swap `?action=` (low likelihood: TLS; real integrity gap) | **v3** canonical format (`X-Auth-Version: 3`) signs the canonical query: `v3:` + v2 message + `:` + canonical query (sorted, byte-level percent normalisation, empty keys dropped). Pi `auth.py` always signs v3 when paired. Server accepts v2 only while `ALLOW_PATH_ONLY_DEVICE_SIGNATURE` is not `false`; when `false`, v2 is refused (401, generic message, nonce not consumed) for any request that has a query and for routes that declare `queryDependent` (the two above). Staged rollout: DEPLOYMENT_AND_ROLLBACK.md section 8 | `tests/kiosk_identity.test.js` (8 shared vectors asserted byte for byte against `raspberry-pi-agent/tests/test_auth.py`; `?action=complete` signature fails for `?action=fail`; v2 refused with flag false; replay still rejected) |

## 2. Known residual risks (not fixed here)
- Cashfree payment expiry is measured from payment initiation (lane B). See DEPLOYMENT_AND_ROLLBACK.md section 3.
- `orders.rate_applied` is an integer of rupees; a non-whole-rupee admin price is rounded there (exact paise are in `amount_paise` and `pricing_snapshot`). `refunds.ts` (lane B) prorates from `rateApplied`: it should use the snapshot / `amount_paise` instead.
- Enforcing the price card's limits (default max 50 copies, 200 pages per job) is a behaviour change from the previous hard-coded 1-99 copies / unlimited pages: review the active card's limits before release.
- `.doc` / some `.docx` page counts are estimates (flagged `estimated`, rounded up). UNMEASURED against real documents.
- Legacy `src/db/apply-*.js` scripts use `rejectUnauthorized:false` and pre-date the migrations; they are historical and should not be run.
- The per-client upload cap shares one counter for everyone behind a campus NAT (40 live documents): generous on purpose; tune `LIMITS.maxLiveDocsPerClient`.

- DEV-1 is only fully closed once `ALLOW_PATH_ONLY_DEVICE_SIGNATURE=false` (default is `true` for one release so unpaired-upgrade Pis keep working). While the flag is `true` the original gap remains for any request a client signs as v2 (the signature does not cover `?action=`); an attacker cannot downgrade a v3-signed request to v2 without the device key, so the exposure is limited to v2-signing (not yet upgraded) agents. Unpaired Pis on the legacy shared secret (v1) never signed the query and still do not; they are disabled in production by `ALLOW_LEGACY_GLOBAL_DEVICE_SECRET=false`. `pair.py` and `kiosk_session.py` still sign v2 for `POST /api/device/session` (no query, unaffected by the flag). Not tested against a real Pi.

## 3. Dependency audit (`npm audit --omit=dev`, run 2026-12-12, read-only)

Result: **4 vulnerabilities (2 critical, 2 high)**. No `npm audit fix` was run; nothing was upgraded.
Installed: `next@16.2.6`, `sharp@0.34.5` (via next), `cross-spawn@7.0.6` (dev tooling chain), `postcss` (bundled in next).
`npm audit` proposes `next@16.5.1`, which is outside the declared range (`16.2.6` pinned) and must be tested on staging first.

| Package | npm audit says | Applicability to this app (from code + official advisory text) |
|---|---|---|
| next 9.3.4-canary.0 - 16.4.4 (critical) | ~27 advisories, patched in 16.2.11 / 16.4.5 / 16.5.x depending on the advisory | see below |
| postcss <= 8.5.22 (high) | XSS in stringify output; source-map file read (4 advisories). The copy is the one bundled under `next/node_modules` | build-time CSS tooling; attacker-controlled CSS is not processed at runtime. Low practical risk, fixed by the same next upgrade |
| sharp <= 0.35.5-rc.1 (high) | libvips / libheif / librsvg CVEs | the app does not use `next/image` or image optimisation (grep: no `next/image`, no `images` config), so the vulnerable image path is not reachable. Still fixed by the next upgrade |
| cross-spawn 7.0.0 - 7.1.0 (critical) | Windows command injection | installed `cross-spawn` is **7.0.6**; npm's range text is shown for the package family. Dev/Windows only, not in the production image. **Unchecked**: why audit still lists it (npm ls shows 7.0.6 deduped); re-run `npm audit` after the next upgrade |

Official advisory pages consulted (GitHub Advisory Database, fetched 2026-12-12):
- GHSA-6gpp-xcg3-4w24 - middleware/proxy bypass: affects `>=16.0.0 <16.2.11`; needs App Router **and** Turbopack **and** `i18n.locales` with a single entry. This app has no `i18n` config, so it is **not applicable**, but it has a `src/proxy.ts`, so upgrade anyway. High, CVSS 4.0 8.3.
- GHSA-68g3-v927-f742 - cache confusion for requests with bodies: affects `>=16.0.0 <16.2.11`; needs a server `fetch(new Request(init), differentInit)` pattern. `grep -rn "new Request(" src` finds nothing, so the precondition is **not met** in this codebase. Moderate.
- GHSA-pc58-hwjq-p385 - cross-client response injection: affects `16.0.0 - 16.4.4`, patched 16.4.5; needs self-hosting behind an HTTP/1.1 proxy allowing pipelined response queueing and a route that returns a crafted upstream response unmodified. Railway is a managed edge; applicability **unverified**. Moderate.
- Other listed advisories concern Server Actions (none used: no `"use server"`), image optimisation (unused), `next/og` (unused), `use cache` (unused), rewrites (none configured), the dev-server MCP endpoint (dev only) and Windows-hosted servers (deploy is Linux). These were assessed from the advisory titles and a code grep only, **not** by reading each advisory page: **unchecked**.

Recommendation (with cost/risk): upgrade `next` to the latest patched 16.x (audit suggests 16.5.1) on a staging branch, run `npm test`, `npm run build` and the kiosk/pay flow smoke test, then promote. Benefit: removes all 4 audit findings. Cost/risk: minor-version change of the framework (proxy, headers and Turbopack behaviour), not yet tested. CI runs the audit as non-blocking; make it blocking once the upgrade is done.
