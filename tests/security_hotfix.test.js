// Security hotfix regression tests (2026-12-05).
// Unit tests import the real module (src/lib/server/security.ts), not a copy.
// Source checks guard against the removed bypasses being reintroduced.
import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes, scryptSync } from "node:crypto";
import { readFileSync } from "node:fs";
import {
  verifyPassword,
  orderTokenMatches,
  canMarkPaid,
  PAYABLE_STATUSES,
  isProduction,
} from "../src/lib/server/security.ts";

const src = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");
const scryptHash = (pw) => {
  const salt = randomBytes(16).toString("hex");
  return `scrypt$${salt}$${scryptSync(pw, salt, 64).toString("hex")}`;
};
const legacyHash = (pw) => {
  const salt = randomBytes(16).toString("hex");
  return `${salt}:${scryptSync(pw, salt, 64).toString("hex")}`;
};

test("verifyPassword accepts correct scrypt$ and legacy salt:hash passwords", () => {
  assert.equal(verifyPassword("Correct-Horse-9", scryptHash("Correct-Horse-9")), true);
  assert.equal(verifyPassword("Correct-Horse-9", legacyHash("Correct-Horse-9")), true);
});

test("verifyPassword rejects wrong passwords, plaintext storage and malformed hashes", () => {
  assert.equal(verifyPassword("wrong", scryptHash("right")), false);
  assert.equal(verifyPassword("PrintBar@2026", "PrintBar@2026"), false, "plaintext must never match");
  assert.equal(verifyPassword("x", "abc$def"), false, "unprefixed salt$hash no longer accepted");
  assert.equal(verifyPassword("x", "scrypt$onlysalt"), false);
  assert.equal(verifyPassword("", scryptHash("")), false);
  assert.equal(verifyPassword("x", ""), false);
});

test("orderTokenMatches requires the exact token; missing token never matches", () => {
  assert.equal(orderTokenMatches("abc123", "abc123"), true);
  assert.equal(orderTokenMatches(null, "abc123"), false);
  assert.equal(orderTokenMatches("", "abc123"), false);
  assert.equal(orderTokenMatches(undefined, "abc123"), false);
  assert.equal(orderTokenMatches("abc12", "abc123"), false);
  assert.equal(orderTokenMatches("abc124", "abc123"), false);
  assert.equal(orderTokenMatches("abc123", null), false);
});

test("only unpaid orders can be marked paid", () => {
  for (const s of ["created", "pending_payment", "payment_pending", "payment_failed"]) {
    assert.equal(canMarkPaid(s), true, s);
  }
  for (const s of [
    "paid", "pin_accepted", "queued", "claimed", "processing", "printing",
    "fallback_pending", "fallback_printing", "completed", "failed", "cancelled",
    "refund_pending", "refunded", "requires_manual_review", "", null, undefined,
  ]) {
    assert.equal(canMarkPaid(s), false, String(s));
  }
  assert.deepEqual([...PAYABLE_STATUSES].sort(), ["created", "payment_failed", "payment_pending", "pending_payment"]);
});

test("isProduction follows NODE_ENV", () => {
  const prev = process.env.NODE_ENV;
  process.env.NODE_ENV = "production";
  assert.equal(isProduction(), true);
  process.env.NODE_ENV = "development";
  assert.equal(isProduction(), false);
  process.env.NODE_ENV = prev;
});

test("login route: no role-only login and no hardcoded master password", () => {
  const login = src("src/app/api/auth/login/route.ts");
  assert.doesNotMatch(login, /quickRole/);
  assert.doesNotMatch(login, /STANDARD_BOOTSTRAP_PASSWORDS/);
  assert.doesNotMatch(login, /PrintBar@2026/i);
  assert.doesNotMatch(login, /DEFAULT_PASSWORD/);
  assert.match(login, /verifyPassword\(/);
});

test("login page bundle carries no password or 1-click role login", () => {
  const form = src("src/app/login/form.tsx");
  assert.doesNotMatch(form, /PrintBar@2026/i);
  assert.doesNotMatch(form, /quickRole|QUICK_ROLES/);
});

test("bootstrap is insert-only and has no default password", () => {
  const seed = src("src/lib/seed.ts");
  assert.doesNotMatch(seed, /onConflictDoUpdate\(\{\s*target: s\.adminUsers\.email/);
  assert.doesNotMatch(seed, /ADMIN_BOOTSTRAP_PASSWORD \|\| "PrintBar@2026"/);
  assert.doesNotMatch(src("src/app/api/auth/hint/route.ts"), /password/i);
});

test("legacy pb_admin_session cookie no longer grants access", () => {
  const helper = src("src/lib/server/admin-auth.ts");
  assert.doesNotMatch(helper, /legacy \? "admin"/);
  assert.doesNotMatch(helper, /getAuthenticatedAdmin/);
  const routes = {
    "src/app/api/admin/cleanup/route.ts": "settings.manage",
    "src/app/api/admin/maintenance/route.ts": "kiosks.control",
    "src/app/api/admin/orders/route.ts": "jobs.view",
    "src/app/api/admin/reconciliation/route.ts": "refunds.manage",
    "src/app/api/admin/refill-paper/route.ts": "inventory.manage",
    "src/app/api/admin/refunds/sync/route.ts": "refunds.manage",
    "src/app/api/admin/stats/route.ts": "overview.view",
  };
  for (const [file, perm] of Object.entries(routes)) {
    assert.match(src(file), new RegExp(`authorizeAdmin\\("${perm.replace(".", "\\.")}"\\)`), file);
  }
});

test("order lookup requires the token and admin order list strips PINs", () => {
  const r = src("src/app/api/orders/[orderId]/route.ts");
  assert.doesNotMatch(r, /if \(k && o\.token !== k/);
  assert.match(r, /orderTokenMatches\(k, o\.token\)/);
  assert.match(src("src/app/api/admin/orders/route.ts"), /pin: _pin/);
});

test("anonymous kiosk endpoints cannot change state in production", () => {
  const jobs = src("src/app/api/kiosk/jobs/[orderId]/route.ts");
  assert.doesNotMatch(jobs, /updateOrderStatus\(o\.orderId, "queued"\)/);
  assert.match(src("src/app/api/kiosk/status/route.ts"), /if \(isProduction\(\)\)/);
});

test("demo seed and memory store are skipped in production; paid transition is guarded", () => {
  const orders = src("src/lib/server/orders.ts");
  assert.match(orders, /export async function ensureSeed\(\) \{\s*if \(seeded\) return;[\s\S]{0,200}if \(isProduction\(\)\)/);
  assert.match(orders, /inArray\(orders\.status, \[\.\.\.PAYABLE_STATUSES\]\)/);
  // The webhook settles through settleConfirmedPayment (guarded UPDATE in orders.ts, checked above).
  // (the webhook body moved to the shared handler that both webhook URLs delegate to)
  assert.match(src("src/app/api/payments/webhook/handler.ts"), /settleConfirmedPayment\(/);
  assert.match(src("src/app/api/payments/verify/route.ts"), /!canMarkPaid\(order\.status\)/);
});

test("upload prices PDFs from a real pdf-lib parse, never a client hint or the regex", () => {
  // Parsing moved to the direct-upload finalize step (src/lib/server/upload-core.ts).
  const up = src("src/lib/server/upload-core.ts");
  assert.doesNotMatch(up, /pagesHint/);
  assert.doesNotMatch(up, /countPdfPages\(/);
  assert.match(up, /PDFDocument\.load\(buf/);
  assert.doesNotMatch(src("src/app/api/upload/route.ts"), /formData\(|arrayBuffer\(/);
});

test("pdf-lib counts compressed-object-stream PDFs the old regex could not", async () => {
  const { PDFDocument } = await import("pdf-lib");
  const doc = await PDFDocument.create();
  for (let i = 0; i < 7; i++) doc.addPage();
  const bytes = Buffer.from(await doc.save({ useObjectStreams: true }));
  const text = bytes.toString("latin1");
  // Page tree is compressed: no plain "/Type /Pages ... /Count N" for a regex to read.
  assert.doesNotMatch(text, /\/Type\s*\/Pages[\s\S]{0,400}?\/Count\s+7/);
  const parsed = await PDFDocument.load(bytes, { ignoreEncryption: true, updateMetadata: false });
  assert.equal(parsed.getPageCount(), 7);
});

test("PIN hashing has no salt in source code; kiosk PIN check has a global DB-backed limit", () => {
  const orders = src("src/lib/server/orders.ts");
  assert.doesNotMatch(orders, /printbar-pin-salt-production/);
  assert.match(orders, /PIN_SALT must be set in production/);
  const route = src("src/app/api/kiosk/verify-pin/route.ts");
  assert.match(route, /countRecentPinFailures\(GLOBAL_WINDOW_MS\)/);
  assert.match(route, /status: 429/);
});

test("database TLS verification turns on when DATABASE_CA_CERT is set", () => {
  // TLS policy moved from index.ts to src/db/connection-config.ts (same expression; behaviour tested in e2_platform.test.js)
  const db = src("src/db/connection-config.ts");
  assert.match(db, /ca: caCert, rejectUnauthorized: true/);
});
