# PrintBar — Self-Service Cloud-to-Hardware Printing ATM

[![Next.js 16](https://img.shields.io/badge/Next.js-16.2-black?style=flat&logo=next.js)](https://nextjs.org/)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.9-blue?style=flat&logo=typescript)](https://www.typescriptlang.org/)
[![Drizzle ORM](https://img.shields.io/badge/Drizzle-PostgreSQL-orange?style=flat)](https://orm.drizzle.team/)
[![Supabase](https://img.shields.io/badge/Supabase-Database-emerald?style=flat&logo=supabase)](https://supabase.com/)
[![Cashfree](https://img.shields.io/badge/Cashfree-Production%20PG-violet?style=flat)](https://www.cashfree.com/)
[![Raspberry Pi](https://img.shields.io/badge/Raspberry%20Pi-CUPS%20Kiosk-red?style=flat&logo=raspberry-pi)](https://www.raspberrypi.com/)

**PrintBar** is an end-to-end self-service physical printing kiosk system. Users upload documents via their smartphone or desktop, customize print settings (color, copies, simplex/duplex, orientation), pay securely through the Cashfree payment gateway (UPI, QR, Cards, NetBanking), and receive a **4-digit Collection PIN**. They then walk up to any physical PrintBar kiosk, enter their PIN on the touchscreen, and their documents are autonomously printed via dual enterprise printers (Kyocera monochrome laser and Canon color inkjet).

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

### 3. Automated Kiosk & CUPS Provisioning
Boot up the Raspberry Pi, open a terminal, and run:

```bash
# Clone the repository
git clone https://github.com/kaleprem5152/PrintBar_Production.git /home/pi/printbar-source

# Copy the agent folder into place
cp -r /home/pi/printbar-source/raspberry-pi-agent /home/pi/printbar-agent
cd /home/pi/printbar-agent

# Make setup script executable and run it
chmod +x setup.sh
./setup.sh
```

The script will automatically:
1. Update system packages and install CUPS print server, CUPS client, Python 3, Chromium, and unclutter.
2. Grant user `pi` lpadmin permissions and enable CUPS remote management.
3. Create an isolated Python virtual environment (`venv`) and install all required libraries.
4. Pre-register printer queues for **Kyocera_PA3500x** and **Canon_GX6170**.
5. Install and enable systemd auto-start services (`printbar-agent.service` and `printbar-kiosk.service`).
6. Configure display autostart to hide the mouse cursor and disable screen sleeping.

### 4. Configure Raspberry Pi Environment Variables
Create the production configuration on the Pi:

```bash
cp /home/pi/printbar-agent/.env.example /home/pi/printbar-agent/.env
nano /home/pi/printbar-agent/.env
```

Enter your cloud deployment details:
```env
# Cloud API URL (no trailing slash)
CLOUD_API_URL=https://your-domain.railway.app

# Device Identity (must match DEVICE_ID in cloud environment)
DEVICE_ID=PB-K01

# Shared secret for HMAC-SHA256 authentication (must match DEVICE_AUTH_SECRET in cloud)
DEVICE_AUTH_SECRET=your_shared_device_secret_64_chars

# CUPS Queue Names
KYOCERA_QUEUE=Kyocera_PA3500x
CANON_QUEUE=Canon_GX6170

# Polling interval
POLL_INTERVAL_SECONDS=3
HEARTBEAT_INTERVAL_SECONDS=30
```

### 5. Update Kiosk Touchscreen URL
Edit `/etc/systemd/system/printbar-kiosk.service`:
```bash
sudo nano /etc/systemd/system/printbar-kiosk.service
```
Replace the URL on line 25 with your live cloud kiosk URL:
```ini
ExecStart=/usr/bin/chromium-browser \
    --kiosk \
    --noerrdialogs \
    --disable-infobars \
    --disable-translate \
    --no-first-run \
    --fast \
    --fast-start \
    --disable-features=Translate \
    --touch-events=enabled \
    --enable-features=OverlayScrollbar \
    --overscroll-history-navigation=0 \
    https://your-domain.railway.app/kiosk
```
Save (`Ctrl+O`, `Enter`) and exit (`Ctrl+X`).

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
- Five failed logins lock an account for 15 minutes. Sessions last 12 hours and end on logout.

### Capabilities:
- **Live Revenue Metrics:** Real-time revenue, total sheets printed, and job success rates.
- **Kiosk Hardware Health:** Live paper status, toner level, and heartbeat connectivity for terminal `PB-K01`.
- **Order Management:** View all print jobs, collection PINs, payment IDs, and customer file details.
- **Manual Overrides:** Force reprint, cancel failed jobs, and trigger emergency maintenance mode.

---

## 📄 License
Commercial proprietary software developed for PrintBar self-service printing ATM kiosks.

