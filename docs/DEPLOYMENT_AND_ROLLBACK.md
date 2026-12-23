# Deployment, migrations, backup and rollback (lane E2)

Status labels: **verified** = exercised by tests in this repo (no real database/Supabase/Railway was contacted);
**unverified** = written from code reading or docs, needs a staging run.

## 1. Before the first deploy of this release (OWNER ACTION)

Production start now **fails fast** (src/instrumentation.ts -> `enforceEnvAtStartup`) unless these are set in Railway:

| Variable | Why | Notes |
|---|---|---|
| `CRON_SECRET` (>= 16 chars) | authenticates `POST /api/internal/cleanup` (30-minute deletion guarantee) | now REQUIRED |
| `DEVICE_KEY_MASTER` (>= 32 chars) | derives per-kiosk secrets | now REQUIRED. Changing it invalidates every paired kiosk |
| `DATABASE_CA_CERT` | verifies the Supabase TLS certificate | production now refuses a remote DB without it. Temporary escape hatch: `DATABASE_ALLOW_UNVERIFIED_TLS=true` (not recommended) |
| `DATABASE_URL`, `PIN_SALT` | already required | no localhost fallback in production any more |

If the first deploy restart-loops, read the deploy log: it lists ALL missing/invalid variables in one message (names only, never values).
Full list with placeholders: `.env.example`. Registry: `src/lib/env.ts`.

**Check before you deploy (no app boot, no database, prints names only):**
```
railway variables --kv > railway-vars.env        # contains secrets: delete the file afterwards
node --experimental-strip-types scripts/check-env.mjs --file railway-vars.env
```
Exit code 0 = the app would start; 1 = it would refuse (the output lists every missing/weak variable, and a remote database without
`DATABASE_CA_CERT`). Without `--file` it checks the current process environment; `--mode development` relaxes the production-only rules.
The failure mode itself is deliberately NOT weakened (there is no "warn only" switch): a production server without `CRON_SECRET`
cannot honour the 30-minute deletion promise, and without `DEVICE_KEY_MASTER` kiosks cannot authenticate.

### OWNER ACTION LIST for this release (in order)
1. In Railway set `CRON_SECRET` (`openssl rand -hex 32`), `DEVICE_KEY_MASTER` (`openssl rand -hex 32`; never on a Pi), `DATABASE_CA_CERT`, confirm `DATABASE_URL`, `PIN_SALT`.
2. Run `scripts/check-env.mjs` (above) until it prints `OK`.
3. Take a backup (section 6). On **staging** with a copy of production data run `node --experimental-strip-types src/db/migrate.mjs --plan`, then the real migration, then `verify-schema.mjs`.
4. Production: pick a **maintenance window** (section 4), run `migrate.mjs --plan`, then `migrate.mjs`, then `verify-schema.mjs`, then deploy the app.
5. Off-peak afterwards: `drizzle/manual/fk-validate-001.sql` (section 4, step 6).

## 2. Release tracking

`GET /api/health` returns `{ ok, status:"live", version, uptimeSeconds }`. `version` = `RELEASE_VERSION`, else Railway's
`RAILWAY_GIT_COMMIT_SHA`, else `"unknown"`. Record the version in the incident log before and after each deploy.
`GET /api/ready` checks env + DB (2 s timeout, 503 on failure) and reports `cleanup.lastFinishedAt` for monitoring only.

## 3. Document-deletion trigger (P1-8): in-process fallback + external cron

Decision: **both**. The in-process sweep is safe on Next standalone because the web service is one long-lived Node process:
`src/lib/server/cleanup-scheduler.ts`, started from `src/instrumentation.ts`.
- single-flight per process; first run 20-40 s after boot, then every `CLEANUP_INTERVAL_SEC` (default 300, min 60);
- cross-replica coordination = one atomic upsert on the `settings` row `cleanup.scheduler` (claim only if the last claim is older than 80 % of the interval).
  No session advisory locks (they are unsafe behind Supabase's transaction pooler); the lease is an efficiency measure only -
  `runCleanup` is idempotent and each order is claimed per row, so an accidental double run cannot double-delete;
- bounded work per run (`CLEANUP_BATCH`), timers are `unref`'d and stop on SIGTERM, failures only log and retry next tick;
- on by default in production; `CLEANUP_SCHEDULER=off` disables it.
Keep the external cron too (`scripts/cleanup-worker.mjs`, needs `CLEANUP_URL` + `CRON_SECRET`): it is independent of the web process.
**Alarm**: alert if `/api/ready` `cleanup.lastFinishedAt` is older than ~15 minutes or `lastOk` is false. (unverified: no alerting integration exists in this repo.)

What the 30-minute rule does and does not guarantee:
- unpaid orders with no gateway session, and uploads that never became an order, are deleted at the unpaid TTL (default 20 min) plus up to one sweep interval - **verified in tests**;
- an unpaid order WITH a Cashfree session is deleted only when the gateway says EXPIRED/TERMINATED (lookup uses our merchant order id `PB-...`, fixed from the numeric cf id). Gateway ACTIVE (still payable), PAID, 404 or unreachable gateway = **kept** (uncertain payment is never deleted). Metric `held_gateway_active`.
- **Gap that cleanup cannot close**: Cashfree order expiry is 20 min after payment *initiation* (`createCashfreeOrder`), not after order creation, so an order whose payment was started late can stay payable past 30 min. REQUEST TO LANE B: set `order_expiry_time = orders.created_at + 20 min` (and refuse initiation when that is already past) or add a terminate-order call; cleanup then needs no change. The Cashfree terminate endpoint and its minimum expiry are **unchecked**.
- Supabase signed upload URLs live ~2 h and cannot be shortened. Upload rows therefore keep a name-less "tombstone" for 130 min after creation and the objects are re-swept at the end of the window (`SIGNED_URL_WINDOW_MS`). The tombstone SQL is **unverified** on real Postgres.
- Shared uploads: before deleting by doc id, cleanup skips any id still listed by another order whose files are not yet deleted (`docIdsHeldByOtherOrders`). **Verified** with a fake repo; the SQL is unverified.
- `device_nonces` older than 60 min (replay window is 120 s) are purged, 5000 rows per run.
- `sweepStuckOrders()` (orders.ts, lane E1) is called at the start of every run when exported (it exists now). Errors are non-fatal.

## 4. Applying migrations

Files: `drizzle/0000_blue_boomerang.sql` (original), `0001_print_attempt_identity.sql` (now a no-op when `device_print_jobs` does not exist yet),
`0002_schema_convergence.sql` and `0003_constraints_guarded.sql` (**generated** from `src/db/schema.ts` by `scripts/gen-schema-sql.mjs`; CI fails if they drift),
`drizzle/manual/fk-validate-001.sql` (manual). All additive, idempotent, no DROP/DELETE/type change. The journal lists every file.

`0004_order_ratings.sql` (table for the kiosk star ratings) can also be pasted as it is into the Supabase SQL editor. Apply it **before** deploying the code
that uses it: without the table everything else works, but customers who tap a star see "Not saved". `migrate.mjs` later finds it in place.
Read the ratings with `SELECT stars, count(*) FROM order_ratings GROUP BY stars ORDER BY stars DESC;`

1. **Back up first** (section 6). Run on **staging** with a copy of production data before production.
2. Plan (read-only): `DATABASE_URL=... node --experimental-strip-types src/db/migrate.mjs --plan`
3. Apply: `DATABASE_URL=... node --experimental-strip-types src/db/migrate.mjs`
   - Existing production DB (built by 0000 + `apply-*.js`, no `drizzle.__drizzle_migrations`): the wrapper records 0000 as applied **without running it**, then runs 0001-0003.
   - Clean DB: runs 0000, 0001 (no-op), 0002, 0003. Legacy 0000-shaped `print_jobs` (no `customer_ref`) is renamed to `legacy_print_jobs`, never dropped.
   Do NOT use `drizzle-kit push` and do not run the stock migrator against production (it would replay 0000).
   **Live-database safety (read before production).** drizzle runs all pending migrations in ONE transaction. `migrate.mjs` therefore:
   - takes a session advisory lock around the whole run (one migrator at a time; a second one waits up to `MIGRATE_LOCK_WAIT_MS`, then aborts). Use a **direct or session-mode** connection (Supabase port 5432), NOT the transaction pooler (6543): it warns if the lock turns out not to be held;
   - sets `lock_timeout` (`MIGRATE_LOCK_TIMEOUT_MS`, default 5 s) and `statement_timeout` (`MIGRATE_STATEMENT_TIMEOUT_MS`, default 300 s). 0003 also starts with `SET LOCAL lock_timeout = '5s'`. DDL therefore fails fast instead of queueing behind a long transaction (and blocking every write queued behind it);
   - on lock timeout / deadlock / serialization failure the transaction has rolled back completely, so it retries (`MIGRATE_MAX_ATTEMPTS`, default 4, backoff 2 s, 4 s, 8 s). A lock timeout inside a foreign-key block is re-raised, never silently turned into "skipped with a WARNING". Any other error (including statement timeout) stops at once;
   - **Recommendation: run it in a maintenance window** (low traffic, ideally kiosks idle; no long-running admin queries). ADD COLUMN / ADD CONSTRAINT ... NOT VALID are brief, but each takes a short exclusive lock, and the unique-index builds in 0003 take a SHARE lock that blocks writes for the build time of that table.
   - **Large tables:** `CREATE UNIQUE INDEX CONCURRENTLY` cannot run inside a transaction, so it cannot be part of a migration. Before `migrate.mjs`, optionally run `drizzle/manual/unique-indexes-concurrent-001.sql` with `psql` (autocommit, one statement at a time; each index has a duplicate check first). 0003 then finds those indexes and skips them. If a concurrent build fails it leaves an INVALID index: drop it (`DROP INDEX CONCURRENTLY`) before re-running, otherwise 0003 would skip it.
   - A rolled-back run leaves nothing half-applied; just re-run after fixing the cause. `--plan` takes no lock and changes nothing.
   **Unverified:** all of this was tested with fake clients and static checks only; the lock/timeout/retry behaviour against real Postgres (and Supabase's pooler) needs the staging run in step 1.
4. Verify: `DATABASE_URL=... node --experimental-strip-types src/db/verify-schema.mjs` (read-only SELECTs; exit 1 on errors; warnings = drift that cannot be fixed additively, e.g. `orders.printer_used` enum vs text, `timestamp` vs `timestamptz`, `cleanup_status` default `'CLEANUP_PENDING'` vs `'PENDING'`, `refundable_amount` nullable). Run it from CI or a workstation (it needs the TypeScript schema, which is not in the standalone image).
5. 0003 raises a `WARNING` (and skips) instead of failing when it meets duplicate rows or an incompatible FK. verify-schema reports each skipped item as an ERROR. Fix the data, then re-run that one statement (copy it from 0003) - never force.
6. FKs are added `NOT VALID` (enforced for new rows only). Off-peak, run each orphan check in `drizzle/manual/fk-validate-001.sql`, fix any orphans, then its `VALIDATE CONSTRAINT`.

New objects: columns `orders.cleanup_next_at`, `orders.cleanup_claimed_until`, `orders.gateway_order_id`, `devices.thermal`, `uploads.client_hash`;
unique `pt_cf_payment_uidx` (one row per Cashfree payment id; 0000 already had an equivalent index under another name, so verify-schema may report that as an "equivalent index" warning),
`rt_one_active_per_order_uidx` (one in-flight refund per order: statuses `REFUND_REQUESTED`, `REFUND_PROCESSING`, `REFUND_REQUIRES_REVIEW` - lane B must confirm this list), index `uploads_client_idx`,
FKs on `device_print_jobs.order_id`, `refund_transactions.order_id`, `uploads.order_id`, `device_events.order_id` -> `orders.order_id`; `payments.job_id`, `refunds.job_id` -> `print_jobs.id`; `refunds.payment_id` -> `payments.id`.
Application impact of the FKs (lane E1/B to confirm): an insert that references a non-existent order or job now fails. `src/db/purge-demo-to-sgu.js` deletes orders and must delete children first once FKs exist. The legacy `apply-*.js` scripts remain for history only; use the migrations above.

**Tested**: SQL generation, journal, additive-only, coverage, and `pg-mem` (clean DB and production-like DB; second run changes nothing; DO blocks and `ALTER TYPE ADD VALUE` are NOT runnable in pg-mem and are only checked statically). **Not tested**: any real PostgreSQL.

### Rollback of the schema (all objects are new, so rollback is a drop of new things)
Application rollback does not require a schema rollback: old code ignores the extra columns/indexes. The FKs are the only thing that can make *old* code fail (inserts against missing parents); drop them first if that happens:
```sql
ALTER TABLE device_print_jobs DROP CONSTRAINT IF EXISTS device_print_jobs_order_id_orders_order_id_fk;
ALTER TABLE refund_transactions DROP CONSTRAINT IF EXISTS refund_transactions_order_id_orders_order_id_fk;
ALTER TABLE uploads DROP CONSTRAINT IF EXISTS uploads_order_id_orders_order_id_fk;
ALTER TABLE device_events DROP CONSTRAINT IF EXISTS device_events_order_id_orders_order_id_fk;
ALTER TABLE payments DROP CONSTRAINT IF EXISTS payments_job_id_print_jobs_id_fk;
ALTER TABLE refunds DROP CONSTRAINT IF EXISTS refunds_payment_id_payments_id_fk;
ALTER TABLE refunds DROP CONSTRAINT IF EXISTS refunds_job_id_print_jobs_id_fk;
DROP INDEX IF EXISTS rt_one_active_per_order_uidx;   -- if a legitimate second refund is blocked
DROP INDEX IF EXISTS pt_cf_payment_uidx;
DROP INDEX IF EXISTS uploads_client_idx;
-- columns (only if you must; data in them is disposable):
ALTER TABLE orders DROP COLUMN IF EXISTS gateway_order_id;
ALTER TABLE uploads DROP COLUMN IF EXISTS client_hash;
ALTER TABLE devices DROP COLUMN IF EXISTS thermal;
```
Do not drop `cleanup_next_at` / `cleanup_claimed_until` (the cleanup worker needs them; they pre-existed via `drizzle/manual/cleanup-001`). Other tables/columns created by 0002 hold no data on a database that already had them; on a clean database they are simply empty. To undo the migration tracking row: `DELETE FROM drizzle.__drizzle_migrations WHERE created_at >= 1794100001000;` (only after the objects are gone).

## 5. Deploy, readiness and shutdown
- Railway builds the Dockerfile (multi-stage, non-root `nextjs`, no secrets baked in). `railway.json` probes `/api/health` (liveness, no DB) with a 60 s timeout; restart on failure, max 10 retries. The image also has a Docker `HEALTHCHECK` on the same endpoint.
- Use `/api/ready` for external uptime monitoring and for "is the DB reachable" (it is deliberately not the Railway probe: a DB outage must not restart healthy web processes).
- Env validation runs at server start (`register()`), skipped during `next build` (CI builds with no secrets).
- SIGTERM: Next's own handler (`start-server.js`) exits with code 143; the cleanup scheduler stops its timer. In-flight requests are not drained by Next in standalone mode; keep Railway's deploy overlap/draining configured (**unchecked**: exact Railway settings, verify in the dashboard).
- CI (`.github/workflows/ci.yml`): lint, `tsc`, tests, **schema-drift check**, build, non-blocking `npm audit`.
- Release steps: (1) set/verify env, (2) backup, (3) migrate on staging then production, (4) `verify-schema`, (5) deploy, (6) check `/api/health` version and `/api/ready`, (7) one cleanup run: `node scripts/cleanup-worker.mjs`.
- Deploy code that reads new columns only **after** 0002/0003 are applied (additive migrations are backwards compatible, so migrate first).

## 6. Backup and restore (unverified: nothing here was run)
- Supabase: enable daily backups / PITR in the dashboard (plan-dependent). Before any migration take a manual dump:
  `pg_dump "$DATABASE_URL" --format=custom --no-owner --file printbar-$(date +%F).dump`
- Restore into a NEW empty database first, never over production:
  `createdb printbar_restore && pg_restore --no-owner --dbname printbar_restore printbar-<date>.dump`, then run `verify-schema` against it and spot-check counts (`orders`, `payment_transactions`, `refund_transactions`).
- Customer documents live in Supabase Storage (`printbar-documents`) and are deliberately short-lived; they are NOT part of backups and must not be restored.
- Never restore a dump that contains PINs/tokens into a shared environment (orders hold hashed PINs and session tokens).
- Do a restore drill on staging at least once before launch and record the time it took.

## 7. Application rollback
1. Railway > Deployments > redeploy the previous successful deployment (code rollback). Note the `version` from `/api/health` before and after.
2. Schema stays as is (section 4: additive, old code compatible). Drop FKs only if old code errors on them.
3. Env: do not delete `CRON_SECRET`/`DEVICE_KEY_MASTER` when rolling back; the previous version simply ignores a stricter env.
4. If pricing looks wrong after release: the active price card is the `pricing_versions` row with `active = true`; publish a corrected card in the admin UI (audit-logged). The legacy `pricing_config` table is no longer read.
5. If cleanup misbehaves: set `CLEANUP_SCHEDULER=off` (in-process sweep) and/or stop the cron; deletion by the single-order path after a print still runs. Never disable it for long: it is a privacy promise.

## 8. Device signature v3 (query string signed) - staged rollout
Device HMAC v1/v2 did not sign the query string; `?action=` on `POST /api/device/jobs/[orderId]` selects the operation. v3 (`X-Auth-Version: 3`) signs it. Spec: message = `v3:` + v2 message + `:` + canonical query (sort by key then value bytes, `+`/`%XX` decoded then re-encoded with uppercase `%XX`, empty keys/segments dropped, empty values kept). Shared vectors: `tests/kiosk_identity.test.js` and `raspberry-pi-agent/tests/test_auth.py`.

Order matters (a v3 agent against an old server gets 401 on every request):
1. **Deploy the server first** with `ALLOW_PATH_ONLY_DEVICE_SIGNATURE=true` (or unset; default is true). Existing Pis (v2) keep working; v3 is also accepted.
2. **Upgrade every Pi agent** (`git pull`, restart `printbar-agent`). After restart `heartbeat`/job calls carry `X-Auth-Version: 3`. Check Railway logs: no `[device-auth] rejected: bad_signature` bursts from a kiosk after its upgrade. A Pi still on the legacy shared secret (never paired) cannot sign v3: pair it first (`raspberry-pi-agent/README.md`).
3. **Only when all kiosks are on v3**, set `ALLOW_PATH_ONLY_DEVICE_SIGNATURE=false` in Railway and redeploy. v2 requests with a query, and v2 calls to `POST /api/device/jobs/[orderId]` / `GET /api/agent/commands`, then get 401 `HMAC signature verification failed.` (reason `path_only_disabled` in the server log only). Non-query routes (heartbeat, session, job list) still accept v2 (pair.py / kiosk_session.py use it).

Rollback: set the flag back to `true` (instant, no redeploy of code needed beyond the env change). Rolling the server back below this release while Pis already sign v3 will 401 those Pis: roll the Pi agents back first (or keep the new server). Unverified: nothing here was run against a real Pi or Railway.
