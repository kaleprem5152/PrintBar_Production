# Load test pass/fail thresholds

Defined 2026-12-05, **before any load test has been run**. Do not edit a threshold after seeing results to make a run pass; if a number is wrong, change it in a separate commit with the reason, then re-run.

A run PASSES only if every row marked **gate** passes. Rows marked **report** must be recorded in the report but do not decide pass/fail on their own.

## Target

- Peak concurrency: 100 virtual users (VUs) per scenario, held for the scenario's hold time (3 min default; 2 min for C, 90 s for D).
- Environment: staging only (see `docs/STAGING.md`), same Railway plan and region as production, same instance count. A run on a bigger or smaller box does not count.
- Source: one load generator. The upload authorize endpoint limits 40 requests/min per client IP (`LIMITS.authorizePerMinute`), so a single generator will see 429s on scenarios B, C, D, E setup. 429s are counted separately (`rate_limited_429`) and retried after `Retry-After`; if more than 5% of upload attempts still fail after 4 tries, that is a **gate** failure of B (it means real users behind one campus NAT would be blocked, which is a product finding, not a test artefact).

## Gates

| # | Metric | Scenario | Threshold | k6 key |
|---|---|---|---|---|
| G1 | HTTP failure rate | A, C, E | `< 1%` | `http_req_failed` |
| G2 | Page and API read latency | A, E, C (order create) | P95 `< 800 ms`, P99 `< 2000 ms` | `http_req_duration` (tag `kind`) |
| G3 | Upload authorize latency | B | P95 `< 800 ms`, P99 `< 2000 ms` | `upload_authorize_ms` |
| G4 | Upload finalize latency (server download + page count) | B | P95 `< 5000 ms` | `upload_finalize_ms` |
| G5 | Upload end-to-end success (authorize, PUT, finalize, with the client's retry rules) | B | `> 99%` | `upload_e2e_success_rate` |
| G6 | Storage PUT success | B | `> 99%` | `storage_put_success_rate` |
| G7 | Server errors (5xx) | all | `0` | `server_errors_5xx` |
| G8 | Out-of-memory / restarts during the run | all | `0` OOM kills, `0` restarts (Railway metrics + deploy log) | manual |
| G9 | Peak memory | B (25 MB, 100 VUs) | peak RSS `< 75%` of the container memory limit | Railway metrics |
| G10 | DB connections in use | all | `<= DB_POOL_MAX x instances` and `< 80%` of the database's `max_connections` | `select count(*) from pg_stat_activity`, sampled every 10 s |
| G11 | Order creation success | C | `> 99%` | `order_create_success_rate` |
| G12 | Payment session creation success | D | `> 99%`; latency P95 `< 2000 ms`, P99 `< 4000 ms` (includes a call to Cashfree sandbox) | `payment_init_success_rate`, `payment_init_ms` |
| G13 | Data integrity after the run | B, C | 0 orders with a wrong amount, 0 uploads with `pages = 0`, no duplicate PINs (SQL checks in `F-failure-modes.md`) | manual |
| G14 | Cleanup | B, C | after waiting 35 min, `uploads` rows older than 30 min and not attached to an order are gone, and their storage objects too | manual (only meaningful once the cleanup worker is deployed) |

Why these numbers (no measurements exist yet; these are targets, not observations):

- 1% failure / P95 800 ms / P99 2 s are generic interactive-web targets chosen by the owner's brief. They are not derived from PrintBar data.
- Finalize 5 s P95: the finalize step downloads up to 25 MB from Supabase and counts pages; the app caps it at 4 concurrent finalizes with a 15 s queue timeout (`LIMITS.maxConcurrentFinalizes`, `finalizeQueueTimeoutMs`). At 100 simultaneous 25 MB uploads that queue is the expected bottleneck. If G4 fails only at 25 MB, report it by size before changing the number.
- 75% memory: leaves headroom for GC and a second concurrent spike. The actual container limit is **unchecked** (read it from the Railway service settings and write it into the report).

## Report-only metrics

Requests total, uploads started/ok/failed, bytes uploaded, avg/P50/P90/P95/P99/max per metric, 429 count, finalize busy (503/409) count, CPU % (avg, peak), event-loop lag if available, Supabase Storage error counts.

## Abort conditions (stop the run immediately)

- Any 5xx burst above 5% for 30 s.
- Target host is not the staging host (the scripts also refuse non-staging hosts; do not override).
- Railway memory above 90% of limit.
- Database connections at `max_connections - 5`.
