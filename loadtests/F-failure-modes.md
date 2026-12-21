# Scenario F: failure-mode checklist (manual)

Run on **staging only**, one item at a time, with the app under light load (A at 10 VUs is enough), and record the result in the report. "Expected" is what the code is designed to do; mark anything else as a finding with evidence.

Preparation: note the staging commit, open Railway logs and metrics, have a SQL console for the staging DB.

| # | Fault to inject | How | Expected behaviour | Observed | Pass |
|---|---|---|---|---|---|
| F1 | Database down | Stop/pause the staging DB (or set a wrong `DATABASE_URL` on a throwaway deploy) | `/api/health` stays 200; `/api/ready` returns 503 within about 2 s with no connection details in the body; the user pages that need the DB show an error, not a hang; service recovers without redeploy when the DB returns | | |
| F2 | DB slow | In SQL: `select pg_sleep(20)` x pool max from several sessions, or throttle the pooler | Requests queue, then fail with a clean error after `DB_CONNECTION_TIMEOUT_MS`; no process crash | | |
| F3 | Pool exhaustion | Run B at 100 VUs with `DB_POOL_MAX=2` | Latency rises, no 5xx storm, connections stay at or below 2 per instance | | |
| F4 | Storage unreachable | Revoke the staging `SUPABASE_SERVICE_ROLE_KEY` or point `SUPABASE_URL` at a dead host | `/api/upload/authorize` returns 502 with a friendly message; no orphan `uploading` rows linger beyond 15 min | | |
| F5 | Object missing at finalize | Authorize, skip the PUT, call finalize | 409 "not finished uploading" (client retries), never a 200 | | |
| F6 | Wrong file at finalize | PUT a renamed `.exe` or a truncated PDF with a `.pdf` name | Rejected at finalize, object removed | | |
| F7 | Oversize | Authorize `size: 26214401` | 413 | | |
| F8 | Client drops mid-upload | Kill the browser during PUT | Row expires; cleanup removes it within 30 min (needs the cleanup worker) | | |
| F9 | Finalize queue overflow | B at 100 VUs, 25 MB files | Some 503 with `Retry-After`; retries succeed; no OOM | | |
| F10 | Cashfree unavailable | Wrong `CASHFREE_CLIENT_SECRET` on staging | `create-order` returns 502 with a message, order stays `pending_payment`, no PIN issued | | |
| F11 | Webhook: bad signature | `curl -X POST` the staging webhook with a wrong `x-webhook-signature` | 401 (after the payments agent's fix); order unchanged | | |
| F12 | Webhook: duplicate and replay | Send the same valid sandbox webhook twice | One PIN only, second is a no-op | | |
| F13 | Webhook: amount mismatch | Valid signature, different amount | Order not marked paid; audit event recorded | | |
| F14 | Instance restart under load | Railway redeploy during A at 50 VUs | New instance passes `/api/health` before traffic shifts; failed requests limited to in-flight ones | | |
| F15 | Bad config deploy | Deploy with `PIN_SALT` removed | Container exits at start with the "environment check failed" message; Railway keeps the previous deployment serving | | |
| F16 | Memory pressure | B with 25 MB files at 100 VUs | Peak memory under 75% of limit, no OOM | | |
| F17 | Rate limit | 60 authorize calls within a minute from one IP | 429 with `Retry-After` after 40 | | |
| F18 | Kiosk offline | Stop the Pi agent | Admin shows the kiosk offline within the heartbeat window; `create-order` refuses payment if the kiosk is unavailable (as coded) | | |

## SQL checks after any load run (staging DB only; read-only)

Table and column names are taken from `src/db/schema.ts` at the time of writing; confirm them before running.

```sql
-- Duplicate PINs on active orders (expect 0 rows)
select pin_hash, count(*) from orders where pin_hash is not null group by 1 having count(*) > 1;
-- Uploads finalized with no page count (expect 0)
select count(*) from uploads where status = 'ready' and (pages is null or pages < 1);
-- Orphan uploads older than 35 min, not attached to an order (expect 0 once cleanup runs)
select count(*) from uploads where order_id is null and created_at < now() - interval '35 minutes';
-- Connections right now (sample every 10 s during a run)
select count(*) from pg_stat_activity where datname = current_database();
```

If a table or column name differs (for example `uploads` is named differently), fix the query and note it in the report; do not skip the check.
