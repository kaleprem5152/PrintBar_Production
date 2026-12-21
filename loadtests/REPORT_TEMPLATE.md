# Load test report TEMPLATE

Copy this file to `loadtests/reports/<date>-<scenario>.md` and fill every cell. Write `not measured` rather than leaving a blank. Thresholds are in `THRESHOLDS.md`.

## Run

| Field | Value |
|---|---|
| Date / time (IST) | |
| Operator | |
| Git commit deployed to staging | |
| Scenario (A/B/C/D/E) | |
| Target URL | |
| Railway plan, region, instances | |
| Container memory limit / CPU limit | |
| DB host/plan and `max_connections` | |
| `DB_POOL_MAX` / idle / connection timeout / statement timeout | |
| Load generator (machine, network, k6 version) | |
| k6 command line (incl. VUS, HOLD, UPLOAD_MB) | |

## Load

| Metric | Value |
|---|---|
| Peak VUs | |
| Duration (ramp + hold + ramp down) | |
| Total HTTP requests | |
| Requests/s (avg, peak) | |
| Uploads started / ok / failed | |
| Upload sizes used (MB mix) | |
| Total bytes uploaded | |
| Orders created / payment sessions created | |

## Latency (ms)

| Metric | avg | P50 | P90 | P95 | P99 | max | Threshold | Pass? |
|---|---|---|---|---|---|---|---|---|
| All requests | | | | | | | P95 <800, P99 <2000 | |
| Page loads (`kind:page`) | | | | | | | same | |
| API reads (`kind:api`, `kind:status`) | | | | | | | same | |
| Upload authorize | | | | | | | same | |
| Storage PUT (by size: 1/5/10/20/25 MB) | | | | | | | report | |
| Upload finalize | | | | | | | P95 <5000 | |
| Upload total (authorize to finalize) | | | | | | | report | |
| Order create | | | | | | | same | |
| Payment init | | | | | | | P95 <2000, P99 <4000 | |

## Outcomes

| Metric | Value | Threshold | Pass? |
|---|---|---|---|
| Success count / fail count (all checks) | | | |
| Error % (`http_req_failed`) | | <1% | |
| 4xx by status (esp. 429 `rate_limited_429`, 409, 413) | | report | |
| 5xx count | | 0 | |
| Upload end-to-end success % | | >99% | |
| Storage success rate (PUT) | | >99% | |
| Finalize busy retries (503/409) | | report | |
| Order create success % | | >99% | |

## Server resources (Railway metrics, sampled during the hold)

| Metric | avg | peak | Limit | Pass? |
|---|---|---|---|---|
| Memory (RSS, MB) | | | | peak <75% of limit |
| CPU % | | | | report |
| OOM kills / restarts | | | | 0 |
| DB connections in use (`pg_stat_activity`) | | | pool max x instances = | within pool and <80% of `max_connections` |
| DB slow queries / lock waits | | | | report |
| Supabase Storage errors (dashboard) | | | | report |

## Data integrity (SQL checks from `F-failure-modes.md`)

| Check | Result |
|---|---|
| Orders with amount not equal to quote | |
| Uploads with `pages` null or 0 after finalize | |
| Duplicate PINs | |
| Orphan uploads after 35 min | |
| Orphan storage objects after 35 min | |

## Verdict

PASS / FAIL (gate numbers that failed: ...)

Bottleneck observed:

Findings and follow-ups (each with owner and evidence link):

Deviations from the plan (anything not run as written):
