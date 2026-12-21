# Railway deploy guide and pre-deploy checklist

Host: Railway (Dockerfile build, `railway.json`). Database and file storage: Supabase. Payments: Cashfree. Status of every step below: **written, not yet executed**; nothing has been deployed from this branch.

## How a deploy behaves

- Build: `Dockerfile` (Node 22 Alpine, multi-stage, standalone Next.js output, runs as non-root user `nextjs`). No secrets are copied into the image; `.dockerignore` excludes `.env*`.
- Start: `node server.js`. On start, `src/instrumentation.ts` validates the environment (`src/lib/env.ts`). In production a missing/invalid **required** variable (`DATABASE_URL`, `PIN_SALT`) crashes the process with a clear message, so Railway never marks the deploy healthy and keeps the previous deployment serving.
- Health: `railway.json` sets `healthcheckPath: /api/health` (liveness, no DB) with a 60 s timeout. Railway only switches traffic after it returns 200.
- Readiness: `/api/ready` pings the DB (2 s limit, 503 on failure). It is for monitoring and smoke tests, not the Railway healthcheck, so a database blip does not restart a healthy web process.
- `next build` runs without any environment variables (validation is skipped when `NEXT_PHASE=phase-production-build`).

## Pre-deploy checklist

Tick each item; do not deploy with an unticked item unless you write down why.

### 1. Code
- [ ] CI is green on the commit being deployed (lint, typecheck, test, build). The `npm audit` step is non-blocking: read its output and record any high/critical advisory (Next.js currently has one, see `IMPLEMENTATION_MATRIX.md`).
- [ ] The commit is the one on the release branch (`git rev-parse HEAD` written in the deploy log).
- [ ] Migrations for this release are listed (files in `drizzle/` and `drizzle/manual/`), reviewed, and have been applied to **staging** first. Production schema was created by hand-run scripts: do **not** run `drizzle-kit push` against production.

### 2. Database backup and restore test (required before any schema change)
- [ ] Take a fresh backup immediately before the deploy:
  - Supabase dashboard > Database > Backups (note the timestamp), **and**
  - a logical dump you hold yourself: `pg_dump "$DATABASE_URL" --format=custom --no-owner --file printbar-$(date +%F-%H%M).dump`
- [ ] **Restore test**: restore that dump into a scratch database (never into production): `createdb printbar_restore_test && pg_restore --no-owner -d printbar_restore_test printbar-*.dump`, then `select count(*) from orders;` and compare with production. Record the row counts and the time the restore took (this is your real recovery time estimate). A backup that has not been restored is not a backup.
- [ ] Note the Supabase plan's point-in-time-recovery availability. **Unchecked**: whether the current plan includes PITR; read it from the Supabase billing page.

### 3. Supabase storage check
- [ ] Bucket `printbar-documents` exists, is **private**, has a 25 MB file size limit.
- [ ] `SUPABASE_URL` and `SUPABASE_SERVICE_ROLE_KEY` set on the Railway service (service-role key is server-only; it must never be in any `NEXT_PUBLIC_*` variable or client code).
- [ ] An unsigned request to an object URL is denied (try it in a private browser window).
- [ ] CORS: the signed upload URL is called from the browser with `PUT`. Confirm uploads work from the production origin in the staging rehearsal (**unchecked**: Supabase bucket CORS behaviour for the final domain).
- [ ] Storage retention: the cleanup worker (30-minute expiry of unpaid uploads, deletion after printing) is **not confirmed deployed**. Until it is, the landing page uses "designed to delete" wording (`CLEANUP_WORKER_DEPLOYED=false` in `src/components/site/site-config.ts`). Flip it only after verifying deletion in production.

### 4. Variables (Railway > Service > Variables)
- [ ] Required in production: `DATABASE_URL`, `PIN_SALT` (32+ random chars; **changing it invalidates all stored PIN hashes**, so never rotate it with active orders).
- [ ] Recommended (the app starts without them but the feature is broken; startup logs a warning per missing item): `APP_BASE_URL` (https), `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY`, `CASHFREE_CLIENT_ID`, `CASHFREE_CLIENT_SECRET`, `CASHFREE_WEBHOOK_SECRET`, `DEVICE_AUTH_SECRET`.
- [ ] `DATABASE_CA_CERT` set so the DB server certificate is verified (otherwise the link is encrypted but not authenticated).
- [ ] `ALLOW_PAYMENT_SIMULATION` is **not** set. `ADMIN_BOOTSTRAP_PASSWORD` is removed once admin accounts exist.
- [ ] Pool sizing: `DB_POOL_MAX` x number of replicas stays under the database connection limit. Default 10 per instance. On the Supabase transaction pooler (port 6543) many clients share few server connections; on the direct connection (5432) the limit is the plan's `max_connections` (**verify** in the Supabase dashboard). Optional `DB_STATEMENT_TIMEOUT_MS` is off by default because some poolers reject startup parameters (**unchecked** for your pooler: try it on staging first).

### 5. Cashfree configuration
- [ ] `CASHFREE_ENV=production` only on the production service, with production keys; sandbox keys on staging.
- [ ] Webhook URL in the Cashfree dashboard: `https://<production-host>/api/payments/webhook` (this is the `notify_url` the app sends, see `src/lib/server/cashfree.ts`). A second route `/api/webhooks/cashfree` also exists and uses a different secret fallback; do not register it unless the payments owner says so.
- [ ] Webhook secret in Railway equals the one in the dashboard (`CASHFREE_WEBHOOK_SECRET`).
- [ ] The merchant account is enabled for production orders, and the `return_url`/`notify_url` host is https (Cashfree enforces it).
- [ ] After deploy: one real small-value order, refunded afterwards, to confirm webhook delivery. **Unverified** until done on the live account.

### 6. Hardware and kiosk
- [ ] The Pi agent's `DEVICE_AUTH_SECRET` matches Railway (or the per-device pairing from the kiosk workstream is complete).
- [ ] Kiosk is online in the admin dashboard after deploy.

### 7. Rollback prepared
- [ ] Previous deployment is visible in Railway > Deployments and its commit is noted.
- [ ] `docs/ROLLBACK.md` read by the person deploying; any migration in this release has a written reverse step.

## Deploy steps

1. Announce a short window (the kiosk is unattended; prefer a low-traffic time such as late evening).
2. Merge/push the release commit; Railway builds and runs the healthcheck.
3. Watch Railway deploy logs for `env.validated` (JSON line) and any `env.warning` lines. A crash with "environment check failed" means a variable is missing; fix it and redeploy, the old deployment keeps serving meanwhile.
4. Smoke test:
   ```
   curl -fsS https://<host>/api/health
   curl -fsS https://<host>/api/ready
   curl -fsS https://<host>/ | grep "Start Printing"
   ```
5. Place one test order through to the kiosk if hardware is available.
6. Watch error rate and memory in Railway metrics for 30 minutes.

## After deploy
- [ ] Record: commit, time, who deployed, backup file name, smoke test results.
- [ ] If anything is off, roll back first (see `docs/ROLLBACK.md`), investigate second.
