# PrintBar Production Readiness & Architecture Specification

## 1. System Overview
PrintBar is a production-grade, self-service university printing kiosk engineered for Sanjay Ghodawat University (SGU), Food Court, Kolhapur. Normal customers require no authentication or registration to upload, customize, pay, and print documents.

## 2. Hardware Installation Baseline
PrintBar operates **exactly one** physical installation:
- **Kiosk ID**: `PB-K01`
- **Kiosk Name**: PrintBar SGU Foodcourt
- **Physical Location**: Sanjay Ghodawat University, Food Court, Kolhapur, Maharashtra
- **Central Controller**: Raspberry Pi 5 (8GB) running Debian Linux & CUPS
- **Primary Monochrome Printer**: Kyocera ECOSYS PA3500x (CUPS Queue: `Kyocera_PA3500x`, Tray Capacity: 250 sheets)
- **Primary Colour & Monochrome Fallback Printer**: Canon MAXIFY GX6170 (CUPS Queue: `Canon_GX6170`, Tray Capacity: 250 sheets)

## 3. Authoritative Operational Data Architecture
The data layer is unified across:
- `orders` (customer checkout lifecycle)
- `print_jobs` (authoritative admin queue & metrics)
- `payments` (reconciled financial transactions)
- `kiosks` & `devices` (`PB-K01`)
- `printers` (`kyocera_pa3500x`, `canon_gx6170`)
- `device_commands` (remote administrative dispatch)

Any customer order creation, payment settlement, progress update, failover, or file shredding automatically synchronizes both models via `syncOrderToPrintJob()` in `src/lib/server/orders.ts`.

## 4. Production Security & Demo Data Hardening
- **Demo Data Purged**: Fictional kiosks (`KSK-001`, `KSK-002`, `KSK-003`) and fictional printers (`PRN-001` through `PRN-005`) are permanently deleted.
- **Zero Mock Generation**: Production startup in `src/lib/seed.ts` enforces the SGU kiosk, two physical printers, authoritative pricing, and admin accounts. Random generator functions (`rng`) and demo seeding are removed.
- **Demo Reset Disabled**: Endpoints `/api/admin/demo` and `/api/demo/reset` return HTTP 403 Forbidden in production.
- **Cryptographic PINs**: 4-digit PINs are stored as HMAC-SHA256 hashes (`pinHash`), preventing plaintext exposure.
- **Hardware Telemetry Only**: Telemetry values displayed on the dashboard are reported directly by the Raspberry Pi agent or marked unsupported/null.

## 5. Document Privacy & Forensic Shredding
- Temporary customer documents uploaded to `/tmp/printbar-uploads` are deleted upon successful printing or job failure.
- On the Raspberry Pi, files downloaded to `raspberry-pi-agent/data/downloads` are forensically overwritten with zeroes before file unlinking (`secure_delete_file`).

## 6. Financial Integrity & Cashfree Gateway
- Cashfree is the sole payment gateway.
- Final pricing is calculated strictly on the backend based on logical sheets, duplex mode, and copies.
- Webhooks verify signatures using `x-webhook-signature` with `CASHFREE_WEBHOOK_SECRET` / `CASHFREE_CLIENT_SECRET`.
- Partial failure refunds calculate exact unprinted sheets, issuing automatic refunds via Cashfree API while preventing duplicate refunds.


## 8. Pricing, page counts and cleanup (lane E2 addendum)

- **Single price source**: the active `pricing_versions` row (admin-published) is the only price used to charge (`POST /api/orders`), to display (`/print`, `/api/config`, `/api/public/pricing`) and to preview in the admin. Defaults when no row exists: Rs2 B&W, Rs8 colour (`src/lib/config.ts`). The public landing page shows no price. `pricing_config` is legacy and unread.
- **Page counts**: PDFs and images are counted from the stored bytes. `.doc` and `.docx` files without a usable page count are **estimated** from file size, always flagged `estimated: true` on the order document and as `hasEstimatedPages` in the order response, and rounded UP so an estimate cannot under-bill. The heuristic (28 000 bytes per page) is unmeasured. Alternative (reject such files) was not chosen because it would make `.doc` unusable.
- **Uploads**: 25 MB, five documents per order (per draft token and, server-side, 40 live documents per client address), PDF/DOC/DOCX/JPG/JPEG/PNG with magic-byte checks.
- **Deletion**: see `docs/DEPLOYMENT_AND_ROLLBACK.md` section 3 for exactly what is and is not guaranteed within 30 minutes.
- **Open items for the owner**: set `CRON_SECRET`, `DEVICE_KEY_MASTER`, `DATABASE_CA_CERT`; run migrations on staging then production; upgrade Next.js (see `docs/SECURITY_AUDIT.md`); review the price card limits (max copies / pages); lane B to fix Cashfree expiry and rate-based refund proration.

## Status update 2026-12-12

Classification: READY FOR INTERNAL TESTING. Not ready for a supervised pilot or public production. See `docs/MASTER_PRODUCTION_EXECUTION.md` for the task register, open defects, owner actions and blockers. No P0 or P1 defect from the audit is known to remain open in code; all fixes are AUTOMATED_TESTED only and none has been verified against real Postgres, the Cashfree sandbox or hardware.
