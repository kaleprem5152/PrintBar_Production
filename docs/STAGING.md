# Staging environment setup

There is no staging environment today. Load tests (`loadtests/`) and failure drills must not run against production. This guide describes the smallest setup that gives honest results. Nothing here has been executed yet; steps that need dashboards are marked **verify**.

## Principles

- Staging mirrors production in code path and resource size (same Railway plan, region, instance count, same `DB_POOL_MAX`), but shares **no** data or secrets with it.
- Staging uses Cashfree **sandbox** credentials only and a separate Supabase project.
- The hostname must contain `staging` (for example `printbar-staging.up.railway.app`). The load-test scripts refuse other hosts.

## 1. Railway

1. In the Railway project, create a new **environment** named `staging` (Project > Environments > New > Duplicate from production is fine for service settings, but then **replace every variable**; do not keep copied production values).
2. Service settings: same Dockerfile build, same plan and replica count as production. Healthcheck path `/api/health` comes from `railway.json`.
3. Generate a Railway domain; confirm it contains `staging` in the service or environment name, or add a custom domain such as `staging.<your-domain>`.
4. Do not attach the staging service to any production database variable reference (`${{...}}`). Check each variable by hand.

## 2. Database

Preferred: a separate Supabase project (free tier is fine for correctness, but **not** for load numbers if production is on a paid plan: use the same plan, **verify** `max_connections` in Supabase dashboard > Database > Settings).

1. Create the project, copy the connection string. Use the same connection type as production (direct or pooler) so pool behaviour matches.
2. Create the schema from the repo, not by copying production data:
   - Fresh database: apply `drizzle/0000_*.sql`, `drizzle/0001_*.sql`, then the hand-written files in `drizzle/manual/` in filename order. **Do not run `drizzle-kit push`** (the journal is behind the real production schema, see `docs/IMPLEMENTATION_MATRIX.md`).
   - Compare against production read-only (`pg_dump --schema-only`) before trusting staging as representative.
3. Seed: set `ADMIN_BOOTSTRAP_PASSWORD` once to create admin accounts, log in, change the passwords, then remove the variable.
4. Never restore a production data dump into staging unless personal data (names, phone numbers, documents) is scrubbed first.

## 3. Storage

1. Create a separate Supabase project (or at minimum a separate bucket) for staging. Use the bucket name the app expects (see `src/lib/server/upload-storage.ts`).
2. Bucket must be **private**. Set a file size limit of 25 MB in bucket settings. **Verify** by trying to open an object URL without a signed token (must fail).
3. Put the staging `SUPABASE_URL` and `SUPABASE_SERVICE_ROLE_KEY` in the staging environment only.

## 4. Payments

1. Cashfree sandbox account: use `CASHFREE_ENV=sandbox` with sandbox `CASHFREE_CLIENT_ID` / `CASHFREE_CLIENT_SECRET`.
2. Register the staging webhook URL `https://<staging-host>/api/payments/webhook` in the Cashfree **sandbox** dashboard (confirm the path against `src/app/api/payments/webhook/route.ts`; a second route exists at `/api/webhooks/cashfree`, see `docs/RAILWAY_DEPLOY.md`).
3. `ALLOW_PAYMENT_SIMULATION` has no effect in the Docker image (it runs with `NODE_ENV=production`). Payment tests use the sandbox, not a mock.

## 5. Variables for staging

Minimum (see the full inventory in the hotfix report and `src/lib/env.ts`):

| Variable | Staging value |
|---|---|
| `DATABASE_URL` | staging database |
| `PIN_SALT` | new random value (`openssl rand -hex 32`) |
| `APP_BASE_URL` | `https://<staging-host>` |
| `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY` | staging project |
| `CASHFREE_ENV` | `sandbox` |
| `CASHFREE_CLIENT_ID`, `CASHFREE_CLIENT_SECRET`, `CASHFREE_WEBHOOK_SECRET` | sandbox values |
| `DEVICE_AUTH_SECRET` | new random value (only if a test Pi or script talks to staging) |
| `DB_POOL_MAX` | same as production |
| `LOG_LEVEL` | `info` |

## 6. Smoke test before any load test

```
curl -fsS https://<staging-host>/api/health        # 200 {"ok":true,...}
curl -fsS https://<staging-host>/api/ready         # 200, db "ok"
curl -fsS https://<staging-host>/ | grep -c "Start Printing"
```

Then one manual order end to end with a sandbox payment, and check that the document appears and later disappears in the staging bucket.

## 7. Running the load tests

See `loadtests/THRESHOLDS.md` (read first), then:

```
node loadtests/scripts/make-files.js
BASE_URL=https://<staging-host> k6 run loadtests/A-website.js
```

k6 is not installed on the dev machine at the time of writing: install from the official k6 site or run it in Docker. Run the load generator from a machine whose network can sustain 100 parallel 25 MB uploads (roughly 2.5 GB in flight at the worst case); a home connection will be the bottleneck, not the app.

## 8. Teardown

Pause or delete the staging environment when not in use (cost). Delete the staging bucket contents after each run.
