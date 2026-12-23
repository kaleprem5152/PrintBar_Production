# Document cleanup worker

Customer documents live in Supabase Storage (bucket `printbar-documents`). This worker deletes them on a schedule that does not depend on any browser being open. State lives in the `orders` table; the worker is stateless, idempotent and safe to run concurrently.

## What gets deleted, and when

| Order state | Action |
|---|---|
| `created`, `pending_payment`, `payment_pending`, no payment session | After `CLEANUP_UNPAID_TTL_MIN` (default 20) from creation: conditionally set `cancelled` (or `payment_failed` from `payment_pending`), then delete + verify. If a webhook marked it paid in between, the conditional update fails and nothing is deleted. |
| Same states, **with** a Cashfree session | Asked of Cashfree (`order_status`). `EXPIRED` => treated as unpaid and expired as above. `PAID`, `ACTIVE`, gateway error, no answer => **kept** (uncertain; left for reconciliation). Counted as `skipped_uncertain`, and `held_uncertain_overdue` once older than 24 h. |
| `payment_failed`, `failed`, `cancelled`, `refunded` | After `CLEANUP_TERMINAL_GRACE_MIN` (default 15) since `updated_at`: delete + verify. |
| `completed` | Immediately on the next run (or right away via `cleanupOrderFiles`): delete + verify. |
| `paid`, `pin_accepted`, `queued`, `claimed`, `processing`, `printing`, `fallback_pending`, `fallback_printing` | **Never deleted.** |
| `requires_manual_review`, `refund_pending` | **Kept** for a human. |
| Pre-order uploads (`uploads` table: expired `uploading`, `rejected`, or `ready` never attached to an order and older than the unpaid TTL) | Objects deleted + verified, then the tracking row removed. |
| Storage objects with no order row and no `uploads` row | **Report only** by default. Deleted only when `CLEANUP_ORPHAN_DELETE=true` (or `?deleteOrphans=1`) and the object is older than `CLEANUP_ORPHAN_MIN_AGE_HOURS` (default 24, minimum 1) and unreferenced. If the reference lookup fails, nothing is deleted. Names that are not `<uuid>.<ext>` are never deleted. |

Never touched: payment transactions, refunds, audit events, and every other financial record. Only storage objects, the `cleanup_*` / `files_deleted*` columns, and the one-way unpaid expiry status change.

The web server also keeps the print-ready copy of a document in memory (never on disk) from order creation, so the kiosk does not wait for it. That copy is dropped when the document is deleted from storage, and after 20 minutes at the latest (`src/lib/server/print-cache.ts`).

Timing: the cron runs every 5 minutes and the unpaid TTL is 20 minutes, so unpaid documents are gone in under 30 minutes. Do not set `CLEANUP_UNPAID_TTL_MIN` above 25.

Verification: deletion lists the objects for the document id, deletes them, lists again, and only then records `files_deleted = true`, `files_deleted_at`, `cleanup_status = 'CLEANED'`. If any object remains, `cleanup_status = 'CLEANUP_FAILED'`, `cleanup_error` is set, and `cleanup_next_at` is pushed out with exponential backoff (30 s, 1 m, 2 m ... capped at 60 min). Failures never stop at a fixed attempt count; watch `failed` in the metrics.

Concurrency: each order is claimed with a conditional `UPDATE ... WHERE status = <seen status> AND lease free AND backoff due ... RETURNING`. The lease is 10 minutes; a crashed worker's lease simply expires.

## Database change (run by hand, once, before deploying)

`drizzle/manual/cleanup-001-worker-columns.sql` (additive, idempotent):

```sql
ALTER TABLE orders ADD COLUMN IF NOT EXISTS cleanup_next_at timestamp;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS cleanup_claimed_until timestamp;
CREATE INDEX IF NOT EXISTS orders_cleanup_idx ON orders (files_deleted, cleanup_next_at);
```

Run it in the Supabase SQL editor. It does not use `drizzle-kit push`. `cleanup_status`, `cleanup_attempts`, `cleanup_error`, `files_deleted`, `files_deleted_at` already exist. The two new columns are accessed with raw SQL and are intentionally not in `src/db/schema.ts` yet (adding them there breaks the in-memory order literals in `orders.ts`, owned by another stream). Once that file is stable, add `cleanupNextAt` / `cleanupClaimedUntil` to the schema and give those literals `null`.

The `uploads` table (`drizzle/manual/upload-001-uploads.sql`) must also be applied; if it is missing, the upload phase reports an error and the orphan scan deletes nothing, while order cleanup keeps working.

## Environment variables

| Name | Where | Required | Purpose | Example / how to generate |
|---|---|---|---|---|
| `CRON_SECRET` | web service **and** cron service | Yes (without it the endpoint returns 401 and cron deletes nothing) | Bearer secret for `POST /api/internal/cleanup`. Minimum 16 chars, compared in constant time. | `openssl rand -hex 32` |
| `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY` | web service | Already required | Storage access | existing |
| `DATABASE_URL` | web service | Already required | Order state | existing |
| `CLEANUP_URL` | cron service only (script option) | Only for `scripts/cleanup-worker.mjs` | Base URL of the web service | `https://printbar-web.up.railway.app` |
| `CLEANUP_ORPHAN_DELETE` | web service | No (default off) | `true` to delete clearly orphaned objects | `false` |
| `CLEANUP_UNPAID_TTL_MIN` | web service | No | default 20 | `20` |
| `CLEANUP_TERMINAL_GRACE_MIN` | web service | No | default 15 | `15` |
| `CLEANUP_ORPHAN_MIN_AGE_HOURS` | web service | No | default 24, floor 1 | `24` |
| `CLEANUP_BATCH` | web service | No | orders per run, default 100 | `100` |
| `CLEANUP_ORPHAN_SCAN_MAX` | web service | No | storage objects listed per scan, default 5000 | `5000` |

## Railway cron setup

The web service already runs on Railway. Add a second, tiny service that only calls it.

1. In the Railway project: **New** -> **Empty Service** (name it `printbar-cleanup-cron`). No repo is needed for option A.
2. On the **web** service, set `CRON_SECRET` (generate with `openssl rand -hex 32`). Redeploy it.
3. On the **cron** service, add variables: `CRON_SECRET` (same value; use a Railway shared variable or a `${{web.CRON_SECRET}}` reference) and `CLEANUP_URL` (the web service's public URL, or its private `http://<service>.railway.internal:3000`).
4. Cron service **Settings -> Deploy**:
   - Cron Schedule: `*/5 * * * *`
   - Option A (no code): Source image `curlimages/curl`, Custom Start Command:
     `sh -c 'curl -fsS -X POST -H "Authorization: Bearer $CRON_SECRET" "$CLEANUP_URL/api/internal/cleanup"'`
   - Option B (script): connect the same repo, root `/`, Custom Start Command: `node scripts/cleanup-worker.mjs` (the Dockerfile now copies `scripts/`; the image has Node, no `npm install` needed).
5. Railway cron services must exit when done; both options do (non-zero exit on HTTP error or unreachable app).
6. Deploy, then trigger once by hand: **Deployments -> Run now** (or `curl` locally with the secret). Expect HTTP 200 and a JSON `metrics` object. A missing/wrong secret returns 401.
7. Only after a real run has deleted a real test document, set `CLEANUP_WORKER_DEPLOYED = true` in `src/components/site/site-config.ts` so the landing page may claim deletion.

Note: Railway skips a cron run if the previous one is still running; the run is idempotent, so a skipped or doubled run is harmless.

## Selfies are not touched

Landing-page selfies live in their own private bucket, `printbar-selfies`, which is created on the first upload. The cleanup worker only works on
`printbar-documents`. Admins view, download and delete selfies in Admin -> Selfies. Together they may use 400 MB (`SELFIE_STORE_LIMIT` in
`src/lib/server/selfie-core.ts`), because Supabase counts them in the same storage quota as print files; after that new selfies are refused.

## Metrics and logs

Every run logs one JSON line per event (`cleanup.deleted`, `cleanup.failed`, `cleanup.hold`, `cleanup.orphan`, `cleanup.summary`, ...) with order ids, never PINs, tokens, file names or payment details. The endpoint returns the same summary:

`scanned, deleted, retried, failed, expired_unpaid, skipped_active, skipped_review, skipped_uncertain, skipped_young, skipped_claimed, held_uncertain_overdue, uploads{stale_found,deleted,failed}, orphans{found,deleted,skipped_referenced,skipped_young,skipped_unrecognised,dryRun}, reconcile{ran,error}`.

Alert on: `failed > 0` for more than 1 hour, `held_uncertain_overdue > 0`, no `cleanup.summary` line for 15 minutes.

Admin: Settings -> System health -> "Document cleanup" shows real counts (`GET /api/admin/cleanup`). `POST /api/admin/cleanup` runs a pass manually (orphans dry-run unless `?deleteOrphans=1`).

## Call order and dependencies

1. `reconcilePendingPayments` (or the existing `reconcilePendingOrders`) from `src/lib/server/reconciliation.ts` runs first, imported dynamically; if absent or failing it is logged and the run continues (uncertain orders stay held).
2. Orders, then pre-order uploads, then the orphan scan.

For abandoned checkouts to be deleted, the payments stream should create Cashfree orders with `order_expiry_time` of about 20 minutes (currently not set in `createCashfreeOrder`, so Cashfree sessions stay `ACTIVE` and those orders are held, not deleted). Alternatively reconciliation can mark expired sessions `payment_failed`; the worker then deletes them after the grace period.

## What was only tested with mocks

The unit tests import the real `src/lib/server/cleanup.ts` but use an in-memory repo and storage fake. The raw SQL, the Supabase list/delete calls (including the `search` filter and `id` null check for folders), the Cashfree status check, and the Railway cron itself have **not** been run against real services.
