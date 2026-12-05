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

5. Add `--summary-export=loadtests/reports/<name>.json` to keep numbers; copy `REPORT_TEMPLATE.md` and fill it in. While the run is going, record Railway memory/CPU and sample DB connections (SQL in `F-failure-modes.md`).
6. Overrides: `VUS`, `HOLD` (hold duration, e.g. `5m`), `POOL` (scenario E order pool size).

Known limits of these scripts (unverified until first run): the PUT step assumes Supabase accepts a raw `PUT` body with the `Content-Type` returned by authorize (this is what `src/lib/upload-client.ts` does); one source IP triggers the 40/min authorize limiter.
