# PrintBar — Self-Service Cloud-to-Hardware Printing ATM

[![Next.js 16](https://img.shields.io/badge/Next.js-16.2-black?style=flat&logo=next.js)](https://nextjs.org/)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.9-blue?style=flat&logo=typescript)](https://www.typescriptlang.org/)
[![Drizzle ORM](https://img.shields.io/badge/Drizzle-PostgreSQL-orange?style=flat)](https://orm.drizzle.team/)
[![Supabase](https://img.shields.io/badge/Supabase-Database-emerald?style=flat&logo=supabase)](https://supabase.com/)
[![Cashfree](https://img.shields.io/badge/Cashfree-Production%20PG-violet?style=flat)](https://www.cashfree.com/)
[![Raspberry Pi](https://img.shields.io/badge/Raspberry%20Pi-CUPS%20Kiosk-red?style=flat&logo=raspberry-pi)](https://www.raspberrypi.com/)

**PrintBar** is an end-to-end self-service physical printing kiosk system. Users upload documents via their smartphone or desktop, customize print settings (color, copies, simplex/duplex, orientation), pay securely through the Cashfree payment gateway (UPI, QR, Cards, NetBanking), and receive a **4-digit Collection PIN**. They then walk up to any physical PrintBar kiosk, enter their PIN on the touchscreen, and their documents are autonomously printed via dual enterprise printers (Kyocera monochrome laser and Canon color inkjet).

---

## ✅ Project status (branch `hotfix/security-critical`)

Verified by: `npm test` 220/220, `tsc --noEmit` clean, `next build` OK, Pi unit tests 97 OK. **Everything below was tested against mocks or in-memory databases only.** No real Postgres, Supabase, Cashfree sandbox, browser, Docker build, load test or Raspberry Pi has been used, so this branch is **not yet proven production-ready**. See `docs/IMPLEMENTATION_MATRIX.md` for the requirement-by-requirement table.

### Done (in code, mock-tested)

| Area | What changed |
|---|---|
| Admin auth | No password-less or master-password login, only scrypt hashes; DB sessions with 7 day idle / 30 day absolute timeout; CSRF checks; DB-backed login rate limit; temporary-password reset with forced change; password policy; RBAC enumeration test over every admin route; audit rows for sensitive actions; security headers (CSP is report-only until `CSP_ENFORCE=1`) |
| Order access | Order lookup needs the order token; admin order list hides PINs; demo data not seeded in production; documents must belong to the caller's upload session |
| PINs | `PIN_SALT` required, no salt in source; global DB-backed wrong-PIN cap (20 per 10 min); per-device rate key; optional per-order lockout; unique index script for active PINs |
| Payments | Webhook: bad signature 401, bad JSON 400, transient error 500 (so Cashfree retries), duplicates idempotent; exact-paise amount and currency check; one atomic settlement path, PIN only after confirmed payment; redirects never count as proof; refund ids are deterministic; Cashfree calls have timeouts, GET retries and backoff; stuck-payment reconciliation; 20 min order expiry |
| Uploads | Signed direct-to-Supabase upload; server-side finalize with file-signature check, size check and server page count; no client page hint; concurrency cap on finalize; delete needs ownership; old buffered route returns 410 |
| Privacy cleanup | Real worker: unpaid orders cleaned after about 20 min, failed/cancelled after 15 min, completed immediately, active and manual-review orders never deleted; Cashfree asked before deleting uncertain orders; deletion verified by re-listing; retry with backoff; orphan scan (report only by default); authenticated cron endpoint |
| Kiosk security | Per-device secrets, pairing codes (single use, 15 min), revoke and rotate, kiosk session cookie, `/kiosk` and `/api/kiosk/*` gated, HMAC v2 signs the device id (checked against the Python agent) |
| Pi agent | `pycups` and IPP progress with no invented percentages; multi-method printer detection and full state set; B&W to Canon fallback only before printing starts; uncertain jobs go to manual review; non-blocking print thread; systemd watchdog; bounded SQLite history; pairing-based one-command installer; `printbar` CLI; update with SHA-256 check, drain and automatic rollback |
| Platform | Landing page without prices; `/api/health` and `/api/ready`; env registry with startup check; structured log helper; configurable DB pool; optional DB TLS verification; CI (lint, typecheck, test, build, audit); k6 load-test scripts with thresholds set in advance; staging, deploy and rollback docs |

### Pending

**Must be done before real customers (needs you, hardware or live services):**
- Run the five SQL files (see below) and set the new environment variables on Railway.
- Cashfree sandbox test of the whole payment flow. Two fixes in the verify/poll/reconcile code (look up payments by our `PB-…` order id, and read the 2023-08-01 bare-array response) are unconfirmed. Also confirm the webhook signature format and that Cashfree accepts the 20 min expiry.
- Real Supabase test of signed uploads and of deletion (bucket settings are listed below).
- Run the load tests (A to E) against a staging deployment and write the report. None has been run.
- Test on a real Raspberry Pi with both printers: the 14-point checklist in `raspberry-pi-agent/README.md`.
- Back up the production database and test the restore. Do not run `drizzle-kit push`.
- Pair the kiosk, then turn `ALLOW_LEGACY_GLOBAL_DEVICE_SECRET` off and delete `DEVICE_AUTH_SECRET`.
- Rotate all admin passwords and revoke all sessions after deploying.
- Decide the Pi release host URL (`PRINTBAR_RELEASE_BASE_URL`); no default exists.
- Pilot rollout at SGU (internal, supervised, limited, then everyone).

**Not built yet:**
- Real-phone check of the PrintBar payment screen (UPI app buttons and QR, Cashfree Elements) on Android and iPhone; so far it ran with Cashfree's real script but simulated Cashfree answers.
- Fix `/demo`, which embeds the now-gated kiosk page.
- Admin dashboard buttons for kiosk pairing, revoke and rotate (API routes exist).
- Kiosk screen review (back and cancel behaviour, 10-inch scaling).
- Backend support for the Pi's wider printer states, measured-progress flag and paper estimates (the agent sends them; the backend does not use them yet).
- Hide revenue from the Maintenance role.
- Plaintext PIN column (the customer's order page reads it).
- Replace `seed-admin-fleet.js`, which overwrites admin passwords. **Never run it.**
- Upgrade Next.js to 16.5.0 (the critical `next` audit finding stays open until then; the install failed on network errors).
- Remove duplicate webhook route `/api/webhooks/cashfree` once only `/api/payments/webhook` is registered.
- Tests that copy logic instead of importing `src/` should be converted; lint warnings (59) remain.
- Pairing is not one DB transaction (a failure after the code is consumed needs a new code).
- Rate limits for uploads are per process, so with several instances the limits multiply.

### Environment changes needed on Railway for this release

| Action | Variable | Value |
|---|---|---|
| **Add (required, app will not start without it)** | `PIN_SALT` | `openssl rand -hex 32` |
| **Add** | `DEVICE_KEY_MASTER` | `openssl rand -hex 32` (server only; never on a Pi) |
| **Add** | `CRON_SECRET` | `openssl rand -hex 32` (same value on the cron service) |
| **Add** | `CLEANUP_URL` | cron service only: your web service URL |
| **Rename** | `CASHFREE_APP_ID` / `CASHFREE_SECRET_KEY` to `CASHFREE_CLIENT_ID` / `CASHFREE_CLIENT_SECRET` | same values (old names still work as fallbacks) |
| **Add (recommended)** | `CASHFREE_WEBHOOK_SECRET` | from the Cashfree webhook settings |
| **Add (recommended)** | `DATABASE_CA_CERT` | Supabase database CA PEM, to verify the DB certificate |
| **Temporarily add** | `ALLOW_LEGACY_GLOBAL_DEVICE_SECRET=true` | only while migrating the existing Pi; then set `false` |
| **Remove after kiosk is paired** | `DEVICE_AUTH_SECRET`, `PRINTBAR_DEVICE_SECRET` | old shared secret |
| **Remove after accounts exist** | `ADMIN_BOOTSTRAP_PASSWORD` | |
| **Check on staging** | `TRUSTED_PROXY_HOPS`, `ADMIN_ALLOWED_ORIGINS` | wrong proxy settings can lock everyone out of admin or share one IP |
| **Never set in production** | `ALLOW_PAYMENT_SIMULATION` | |
| **No longer used** | `SUPABASE_ANON_KEY`, `TEMP_STORAGE_PATH`, `FILE_SERVING_SECRET` | delete |

### Deployment order (do not skip steps)

1. Back up the production database and test the restore (`docs/RAILWAY_DEPLOY.md`, `docs/ROLLBACK.md`). Do not run `drizzle-kit push`.
2. Run the five SQL files from "One-time manual steps" in the Supabase SQL editor.
3. Configure the Supabase bucket, then set the Railway variables from the table above (keep `ALLOW_LEGACY_GLOBAL_DEVICE_SECRET=true` and the old `DEVICE_AUTH_SECRET` until step 7).
4. Deploy the web service. Check `/api/health` (200) and `/api/ready` (200 means the database is reachable).
5. Create the Railway cleanup cron service (`docs/CLEANUP.md`) and run it once; expect HTTP 200.
6. Register only `/api/payments/webhook` with Cashfree. Run the sandbox payment tests first (success, failed, pending, cancelled, duplicate and delayed webhook, invalid signature, amount mismatch, refund).
7. Pair the Pi (`raspberry-pi-agent/README.md`), confirm the heartbeat, then set `ALLOW_LEGACY_GLOBAL_DEVICE_SECRET=false` and delete `DEVICE_AUTH_SECRET`.
8. In Settings: rotate every admin password, revoke all sessions, and check the audit log.
9. Run the load tests against staging first (`loadtests/RUNBOOK.md`, thresholds in `loadtests/THRESHOLDS.md`), then a supervised pilot at SGU.
10. After a real test document is verifiably deleted on Railway, set `CLEANUP_WORKER_DEPLOYED = true` in `src/components/site/site-config.ts`, and fill in the support contact there.

### Known limitations and unverified items

- **CSP is report-only.** Without nonces it still allows inline scripts, so it is not yet an XSS backstop. Check the browser console on `/`, `/print`, `/kiosk`, checkout and `/admin` on staging, then build with `CSP_ENFORCE=1`. Cashfree checkout under the full policy and any third-party fetches in the 3D kiosk scene are unchecked.
- **Admin POSTs behind the proxy.** If Railway rewrites `Host` without `x-forwarded-host`, admin POSTs return 403; `ADMIN_ALLOWED_ORIGINS` is the escape hatch. Unchecked until tried on staging.
- **Client IP.** `TRUSTED_PROXY_HOPS` must match Railway's real proxy chain. Wrong values either let clients spoof their IP or put everyone behind one IP (a global lockout at 20 failed logins).
- **Upload limits.** Authorize allows 40 requests per minute per client IP and at most 4 finalizes run at once per process. Both are in memory per instance. Students sharing campus NAT may hit the limit; the load test is meant to show this.
- **Supabase signed upload.** The exact response shape and raw-PUT behaviour follow the documented API but were never run. Signed tokens last about 2 hours; the app refuses to finalize uploads older than 15 minutes.
- **Payment tests need sandbox credentials.** The simulation switch is disabled in the production image.
- **Webhook details.** The 15 minute replay window is our choice (Cashfree publishes none). Signature is computed as timestamp + body with no separator; confirm in Cashfree's verification tool.
- **Pairing** consumes the code, then activates the device in a second statement; a failure in between burns the code and needs a new one.
- **Pi progress.** CUPS impressions count pages sent through the filter, not paper ejected. Whether these printers report impressions mid-job is unverified. Re-running `install.sh` or `printbar repair` can interrupt an active print.
- **Pi updates.** A SHA256SUMS file from the same host proves integrity, not authenticity. An old non-versioned install must be reinstalled with a pairing code.
- **Database TLS** is encrypted but not verified unless `DATABASE_CA_CERT` is set.
- **Idle-expired admin sessions** write no audit row.
- **Docker image** (Node base image moved from 20 to 22), the CI workflow and the k6 scripts have not been run.

---

## 🏛 Architecture Overview

```
 ┌─────────────────────────────────────────────────────────┐
 │                   CUSTOMER SMARTPHONE                   │
 │   Upload Doc ──► Preview ──► Cashfree PG ──► 4-Digit PIN │
 └────────────────────────────┬────────────────────────────┘
                              │ HTTPS
                              ▼
 ┌─────────────────────────────────────────────────────────┐
 │                  NEXT.JS 16 CLOUD APP                   │
 │   - Document Processing (PDF/DOCX/Images)               │
 │   - Server-side Dynamic Pricing Engine                  │
 │   - Cashfree Production Payment Gateway & Webhooks      │
 │   - Kiosk PIN Redemption API with HMAC Device Auth      │
 │   - Supabase PostgreSQL / Drizzle ORM Storage           │
 │   - Real-time Hardware Telemetry & Admin Console        │
 └─────────────┬─────────────────────────────▲─────────────┘
               │ Polling & Job Claim         │ Heartbeats & Status
               ▼                             │
 ┌─────────────────────────────────────────────────────────┐
 │             PHYSICAL RASPBERRY PI KIOSK                 │
 │                                                         │
 │  ┌─────────────────────────┐   ┌─────────────────────┐  │
 │  │ Fullscreen Touch Kiosk  │   │ Python Agent Daemon │  │
 │  │ Chromium --kiosk UI     │   │ - CUPS Printer Mgr  │  │
 │  │ PIN Entry & Preview     │   │ - Secure Download   │  │
 │  └─────────────────────────┘   │ - Page Progression  │  │
 │                                └──────────┬──────────┘  │
 │                                           │             │
 │                     ┌─────────────────────┴──────────┐  │
 │                     ▼                                ▼  │
 │          [Kyocera PA3500x Laser]           [Canon GX6170 Color] │
 └─────────────────────────────────────────────────────────┘
```

---

## 📦 Directory Structure

- `src/` — Next.js 16 App Router application:
  - `src/app/` — Customer web app (`/`, `/print`, `/track/[orderId]`), Touchscreen Kiosk UI (`/kiosk`), Admin Console (`/admin`, `/admin/login`), and Cloud API endpoints (`/api/...`).
  - `src/components/` — Mobile-responsive UI components, 3D Kiosk preview, and payment sheet.
  - `src/db/` — Drizzle ORM database schema, migrations, and PostgreSQL connection pooler.
  - `src/lib/` — Cashfree payments client, HMAC authentication, document parser, and server actions.
- `drizzle/` — Production PostgreSQL SQL migrations applied to Supabase.
- `raspberry-pi-agent/` — Autonomous Python daemon running on Raspberry Pi:
  - `agent.py` — Background job polling, atomic job claiming, and heartbeat manager.
  - `cups_manager.py` — Physical CUPS printer monitoring and print command execution.
  - `auth.py` — HMAC-SHA256 signature generator for hardware authentication.
  - `printbar-agent.service` — Systemd service unit for the Python print daemon.
  - `printbar-kiosk.service` — Systemd service unit for Chromium touch kiosk UI.
  - `setup.sh` — Automated one-line installer for Raspberry Pi OS.
- `Dockerfile` & `railway.json` — Production container build recipes.

---

## 🚀 Part 1: Cloud Web Application Deployment

### Option A: Deploy to Railway (Recommended)

1. Fork or push this repository to GitHub.
2. Sign in to [Railway.app](https://railway.app/).
3. Click **New Project** > **Deploy from GitHub repo** > select `PrintBar_Production`.
4. Railway will automatically detect `railway.json` and build the container using the multi-stage `Dockerfile`.
5. Under **Variables** in the Railway dashboard, set all environment variables listed below.
6. Under **Settings** > **Networking**, generate a public Railway domain (e.g. `https://printbar-production.up.railway.app`).
7. Update `APP_BASE_URL` in Railway variables with your live HTTPS domain.

### Option B: Deploy to Vercel

1. Import the repository on [Vercel](https://vercel.com/new).
2. Framework Preset: **Next.js**.
3. Add all environment variables listed below.
4. Deploy.

---

## 🔑 Environment Variables Reference

Set these in **Railway → your web service → Variables**. Never commit real values. The app refuses to start in production if a **Required** variable is missing (`src/lib/env.ts` is the full registry; a test fails if code reads an unregistered variable). Generate secrets with `openssl rand -hex 32`.

### Required (production will not start without them)

| Variable | Purpose | Example |
|---|---|---|
| `DATABASE_URL` | PostgreSQL connection string (Supabase pooler) | `postgresql://postgres.[ref]:[pass]@[host]:6543/postgres?pgbouncer=true` |
| `PIN_SALT` | Secret used to hash order PINs, 16+ chars. **Changing it invalidates stored PIN hashes** (orders still match on the plaintext PIN until they expire) | `openssl rand -hex 32` |

### Recommended (features break or warn without them)

| Variable | Purpose | Example |
|---|---|---|
| `APP_BASE_URL` | Public https URL, used for Cashfree return and webhook URLs | `https://your-domain.up.railway.app` |
| `SUPABASE_URL` | Document storage project URL | `https://[ref].supabase.co` |
| `SUPABASE_SERVICE_ROLE_KEY` | Storage key. Server only, never sent to the browser | `eyJhbGci...` |
| `CASHFREE_CLIENT_ID` | Cashfree App ID (canonical name) | `13782403bf98...` |
| `CASHFREE_CLIENT_SECRET` | Cashfree secret key (canonical name) | `cfsk_ma_prod_...` |
| `CASHFREE_WEBHOOK_SECRET` | Webhook signing secret. Falls back to the client secret if unset | from Cashfree dashboard |
| `DEVICE_KEY_MASTER` | Server-only master key from which per-kiosk secrets are derived. Needed before any kiosk can pair. **Never put it on a Pi. Changing it invalidates every paired kiosk** | `openssl rand -hex 32` |
| `CRON_SECRET` | Bearer secret for `POST /api/internal/cleanup` (document deletion + payment reconciliation). Unset or under 16 chars means the endpoint returns 401 and nothing is deleted. Set the same value on the Railway cron service | `openssl rand -hex 32` |

### Optional

| Variable | Default | Purpose |
|---|---|---|
| `ADMIN_BOOTSTRAP_PASSWORD` | unset | Temporary password for admin accounts created on an empty database; forced change at first login. Remove after accounts exist |
| `DATABASE_CA_CERT` | unset | PEM of the database CA (`
` escapes allowed). When set, the DB server certificate is verified; when unset the link is encrypted but not verified |
| `DB_POOL_MAX` / `DB_IDLE_TIMEOUT_MS` / `DB_CONNECTION_TIMEOUT_MS` | 10 / 30000 / 10000 | Pool tuning. Total connections = `DB_POOL_MAX` x instances; keep under the database limit |
| `DB_STATEMENT_TIMEOUT_MS` | off | Server statement timeout. Test on staging first: some poolers reject it |
| `CASHFREE_ENV` | derived from key | `sandbox` or `production` |
| `CASHFREE_API_VERSION` | `2023-08-01` | Cashfree API version |
| `CASHFREE_WEBHOOK_TOLERANCE_SECONDS` | 900 | Webhook replay window (min 30). Cashfree publishes no value; this is our choice |
| `CASHFREE_APP_ID` / `CASHFREE_SECRET_KEY` | unset | Deprecated aliases of the two canonical Cashfree names |
| `ALLOW_LEGACY_GLOBAL_DEVICE_SECRET` | off in production | `true` keeps the old shared device secret working for kiosks that are not paired yet. Turn off after pairing |
| `DEVICE_AUTH_SECRET` (alias `PRINTBAR_DEVICE_SECRET`) | unset | Old shared Pi secret. Only used while the legacy flag is on. Delete after migration |
| `DEVICE_ID` | `PB-K01` | Machine id |
| `CLEANUP_ORPHAN_DELETE` | false | `true` lets the worker delete unreferenced storage objects older than 24 h (otherwise report only) |
| `CLEANUP_UNPAID_TTL_MIN` / `CLEANUP_TERMINAL_GRACE_MIN` | 20 / 15 | Minutes before unpaid / failed orders lose their documents. Keep the first at 25 or below for the 30-minute promise |
| `CLEANUP_ORPHAN_MIN_AGE_HOURS` / `CLEANUP_BATCH` / `CLEANUP_ORPHAN_SCAN_MAX` | 24 / 100 / 5000 | Worker limits |
| `CLEANUP_URL` | unset | Cron service only: base URL of the web service (script option) |
| `TRUSTED_PROXY_HOPS` | 1 | Reverse proxies in front of the app (1 to 5). Wrong value means a spoofable client IP or one shared IP for everyone. Check `x-forwarded-for` on staging |
| `ADMIN_ALLOWED_ORIGINS` | unset | Extra origins allowed to POST to admin routes (comma separated). Escape hatch if the host check returns 403 behind the proxy |
| `CSP_ENFORCE` | off | `1` at build time enforces the full Content-Security-Policy instead of report-only |
| `ALLOW_PAYMENT_SIMULATION` | off | `true` enables fake payments outside production only. Never in production |
| `LOG_LEVEL` | `info` | `debug`, `info`, `warn`, `error` |
| `VAPID_PUBLIC_KEY` / `VAPID_PRIVATE_KEY` | unset | Web-push keys for admin notifications |

No longer used (removed from `.env.example`): `SUPABASE_ANON_KEY`, `TEMP_STORAGE_PATH`, `FILE_SERVING_SECRET`.

### One-time manual steps before deploying this version

Run each SQL file by hand in the Supabase SQL editor (all are additive and idempotent). **Never run `drizzle-kit push`**: the production schema came from hand-run scripts and would be altered.

1. `drizzle/manual/upload-001-uploads.sql`
2. `drizzle/manual/cleanup-001-worker-columns.sql`
3. `drizzle/manual/kiosk-001-device-identity.sql`
4. `drizzle/manual/payments-001-active-pin-unique.sql` (only after its pre-check query returns zero rows)
5. `drizzle/manual/admin-001-login-rate-limit-index.sql` (optional, speeds up login limits; run with psql outside a transaction)

Supabase Storage (bucket `printbar-documents`): keep it **Private**; file size limit 25 MB (26214400); allowed MIME types `application/pdf, application/msword, application/vnd.openxmlformats-officedocument.wordprocessingml.document, image/jpeg, image/png`; add **no** policies for anon or authenticated users; if you restricted CORS, allow `PUT` and `OPTIONS` from your app origin.

Cashfree: register **only** `https://<your-domain>/api/payments/webhook` as the webhook URL. Confirm the signature format with Cashfree's webhook verification tool before go-live.

Railway cleanup cron (details in `docs/CLEANUP.md`): create a second service with schedule `*/5 * * * *`, variables `CRON_SECRET` (same as web) and `CLEANUP_URL`, start command `node scripts/cleanup-worker.mjs`. Run it once from the dashboard and expect HTTP 200.

After deploying: rotate all admin passwords from Settings, revoke all sessions, then pair each kiosk (see `raspberry-pi-agent/README.md`) and turn `ALLOW_LEGACY_GLOBAL_DEVICE_SECRET` off.

---

## 💳 Part 2: Cashfree Payment Gateway Setup

1. In your **[Cashfree Merchant Dashboard](https://merchant.cashfree.com/)**:
   - Go to **Payment Gateway** > **Developers** > **API Keys**.
   - Copy your **App ID** (`CASHFREE_CLIENT_ID`) and **Secret Key** (`CASHFREE_CLIENT_SECRET`).
2. Whitelist your production URL:
   - Under **Developers** > **Allowed Domains / URLs**, add your production domain: `https://your-domain.railway.app`.
3. Configure Webhooks:
   - Go to **Developers** > **Webhooks** > **Add Webhook**.
   - Webhook URL: `https://your-domain.railway.app/api/payments/webhook`
   - Select events: `ORDER.PAID`, `PAYMENT.SUCCESS`, `PAYMENT.FAILED`.

---

## 🍓 Part 3: Raspberry Pi Hardware Kiosk Setup

### 1. Hardware Requirements
- **Raspberry Pi 4 Model B (4GB or 8GB)** or **Raspberry Pi 5**
- **MicroSD Card (32GB+ High Endurance)**
- **Official 7" or 10.1" Capacitive Touchscreen** (or HDMI Touchscreen Display)
- **Monochrome Printer**: Kyocera ECOSYS PA3500x (connected via USB)
- **Color Printer**: Canon MAXIFY GX6170 (connected via USB)
- **Stable Internet**: Ethernet cable (recommended) or 5GHz Wi-Fi

### 2. Operating System Installation
1. Flash **Raspberry Pi OS (64-bit with Desktop)** onto the MicroSD card using the official [Raspberry Pi Imager](https://www.raspberrypi.com/software/).
2. In the OS customization settings:
   - Username: `pi`
   - Set a strong password
   - Configure Wi-Fi / SSH
   - Enable SSH service

### 3. Install the agent (paired, one command)

The Pi no longer uses a shared secret you type in. An admin authorises the kiosk, the installer pairs it, and the cloud issues a unique secret that is stored on the Pi with `0600` permissions.

1. In the admin dashboard, issue a single-use pairing code for the kiosk (API: `POST /api/admin/kiosks/pairing-codes` with `{"deviceId":"PB-K01"}`; the code expires after 15 minutes).
2. Build or download the release (`raspberry-pi-agent/release/build-release.sh`) and unpack it on the Pi.
3. Run:

```bash
sudo ./install.sh --server https://YOUR-DOMAIN --pairing-code ABCD-EFGH-JKLM
```

Full steps, the `printbar` command-line tool, update/rollback and the on-device checklist are in `raspberry-pi-agent/README.md`.

### 4. Pi environment variables

`/etc/printbar/printbar.env` is written by the pairing step (`CLOUD_API_URL`, `DEVICE_ID`, `DEVICE_AUTH_SECRET`, `PRINTBAR_AUTH_VERSION=2`). Do not edit the secret by hand. Optional tuning variables (`KYOCERA_IP`, `CANON_IP`, `POLL_INTERVAL_SECONDS`, `HISTORY_RETENTION_DAYS`, ...) are listed in `raspberry-pi-agent/.env.example` and its README. Queue names are `PRINTBAR_KYOCERA` and `PRINTBAR_CANON`.

### 5. Kiosk browser

The installer starts Chromium in kiosk mode with a one-time URL minted by the agent, so the browser never holds a device secret. A normal browser opening `/kiosk` is redirected to a "only available on a PrintBar kiosk" page.

### 6. Verify Printers in CUPS
Connect both printers via USB, then check their status:
```bash
lpstat -p -d
```
You can also open the CUPS web interface in a browser:
`http://localhost:631` (or `http://<pi-ip-address>:631` from another computer on the local network).
Ensure **Kyocera_PA3500x** and **Canon_GX6170** are set to **Accepting Jobs** and **Idle**.

### 7. Start & Enable All Services
```bash
sudo systemctl daemon-reload
sudo systemctl restart printbar-agent
sudo systemctl restart printbar-kiosk
```

To verify logs in real time:
```bash
# Agent logs (heartbeats, job claims, print progress)
journalctl -u printbar-agent.service -f

# Kiosk logs
journalctl -u printbar-kiosk.service -f
```

Reboot to verify complete cold-boot auto-start:
```bash
sudo reboot
```

---

## 🛠 Operations & Admin Management

Access the operations console at `https://your-domain.railway.app/admin` and sign in with your staff email or username and password.

**Admin accounts and passwords**
- There is **no built-in default password**. On first start, the five standard accounts (`admin`, `super`, `ops`, `finance`, `maintenance` @printbar.in) are created only if `ADMIN_BOOTSTRAP_PASSWORD` is set, and each must change it at first login.
- Startup never overwrites an existing account's password, active flag or lockout.
- Accounts still on a previously published default password show a change-password banner until rotated.
- Create, deactivate or reset other admins from **Settings → Users** (Super Admin only). Changing a user's role, status or password signs out their sessions.
- Each admin API checks the server-side session and the role's permissions (Super Admin, Operations, Finance, Maintenance).
- Five failed logins lock an account for 15 minutes. Sessions end after 7 days without use, 30 days after sign-in, or on logout.

### Capabilities:
- **Live Revenue Metrics:** Real-time revenue, total sheets printed, and job success rates.
- **Kiosk Hardware Health:** Live paper status, toner level, and heartbeat connectivity for terminal `PB-K01`.
- **Order Management:** View all print jobs, collection PINs, payment IDs, and customer file details.
- **Manual Overrides:** Force reprint, cancel failed jobs, and trigger emergency maintenance mode.

---

## 📄 License
Commercial proprietary software developed for PrintBar self-service printing ATM kiosks.

