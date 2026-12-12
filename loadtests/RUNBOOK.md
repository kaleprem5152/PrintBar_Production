# Load test runbook

1. Read `THRESHOLDS.md` (the pass/fail numbers were fixed before any run).
2. Have a staging environment (`docs/STAGING.md`). The scripts refuse any host that is not localhost or a name containing staging/stage/test/dev/qa/sandbox/preview. Optionally set `LOADTEST_PROD_HOSTS=<prod-host>` as a second lock. `LOADTEST_ALLOW_PROD=true` overrides both; do not use it.
3. Generate test files (git-ignored): `node loadtests/scripts/make-files.js`
4. Run one scenario at a time with k6 (not installed on the dev machine when this was written):

| Scenario | Command |
|---|---|
| A website | `BASE_URL=https://STAGING k6 run loadtests/A-website.js` |
| B uploads | `BASE_URL=https://STAGING UPLOAD_MB=25 VUS=100 k6 run loadtests/B-uploads.js` (repeat for 1, 5, 10, 20, mix) |
| C orders | `BASE_URL=https://STAGING VUS=50 k6 run loadtests/C-order-creation.js` |
| D payment init | `BASE_URL=https://STAGING LOADTEST_PAYMENT_ENV=sandbox VUS=30 k6 run loadtests/D-payment-initiation.js` |
| E polling | `BASE_URL=https://STAGING VUS=100 k6 run loadtests/E-order-status-polling.js` |
| F failure modes | manual, `F-failure-modes.md` |
| G PIN verify (wrong PINs only; 4xx expected) | `BASE_URL=https://STAGING KIOSK_COOKIE='name=value' ORDER_ID=PB-... VUS=20 k6 run loadtests/G-pin-verify.js` |
| H device job polling (signed) | `BASE_URL=https://STAGING DEVICE_ID=PB-K01 DEVICE_SECRET=<staging derived secret> VUS=20 k6 run loadtests/H-job-polling.js` |
| I admin queries (read-only) | `BASE_URL=https://STAGING ADMIN_COOKIE='name=value' VUS=10 k6 run loadtests/I-admin-queries.js` |
| J webhook burst (sandbox) | `BASE_URL=https://STAGING WEBHOOK_SECRET=<staging secret> VUS=50 k6 run loadtests/J-webhook-burst.js` |
| K heartbeat burst (signed) | `BASE_URL=https://STAGING DEVICE_ID=PB-K01 DEVICE_SECRET=<staging derived secret> VUS=50 k6 run loadtests/K-heartbeat-burst.js` |

G-K were added by lane E2 and are UNVERIFIED (k6 is not installed, nothing was run). Run each with 1 VU first and confirm
the happy path before raising load. Concurrent uploads from one IP now hit the server-side per-client cap of 40 live
documents (HTTP 429): use several source IPs or clean up between runs.

5. Add `--summary-export=loadtests/reports/<name>.json` to keep numbers; copy `REPORT_TEMPLATE.md` and fill it in. While the run is going, record Railway memory/CPU and sample DB connections (SQL in `F-failure-modes.md`).
6. Overrides: `VUS`, `HOLD` (hold duration, e.g. `5m`), `POOL` (scenario E order pool size).

Known limits of these scripts (unverified until first run): the PUT step assumes Supabase accepts a raw `PUT` body with the `Content-Type` returned by authorize (this is what `src/lib/upload-client.ts` does); one source IP triggers the 40/min authorize limiter.
