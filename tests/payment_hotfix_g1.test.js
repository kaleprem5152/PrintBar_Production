// Lane G1: payable window / gateway expiry, refund vocabulary vs the DB index, paise-exact proration,
// one admin-ledger status normaliser. Real modules, no network, no DB.
import "./helpers/ts-resolve.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  ACTIVE_REFUND_STATUSES,
  ADMIN_ACTIVE_REFUND_STATUSES,
  GATEWAY_SESSION_MS,
  MIN_GATEWAY_EXPIRY_MS,
  PAYABLE_WINDOW_MS,
  cashfreeHttp,
  crossLedgerRefundBlock,
  decideSessionAction,
  gatewayExpiryFor,
  isActiveRefundStatus,
  isFullyRefunded,
  isPastPayableWindow,
  normaliseRefundStatus,
  paidPaiseOf,
  prorateRefundPaise,
  refundCeilingRupees,
} from "../src/lib/server/payments-core.ts";
// Dynamic: the "@/" alias hook must be registered before this module is linked.
const { mapRefundStatus } = await import("../src/lib/cashfree.ts");

const MIN = 60_000;
const T0 = Date.parse("2026-12-12T10:00:00Z");

/* ───────────── Cashfree expiry derived from orders.created_at ───────────── */

test("gateway expiry: fresh order gets the normal 20-minute session", () => {
  const r = gatewayExpiryFor(new Date(T0), T0 + 1000);
  assert.equal(r.expired, false);
  assert.equal(r.expiresAt.getTime(), T0 + 1000 + GATEWAY_SESSION_MS);
});

test("gateway expiry: capped at created_at + 30 min, never later, never in the past", () => {
  const created = new Date(T0);
  // 25 min old: now+20 would be created+45 -> capped to created+30
  const r = gatewayExpiryFor(created, T0 + 25 * MIN);
  assert.equal(r.expired, false);
  assert.equal(r.expiresAt.getTime(), T0 + PAYABLE_WINDOW_MS);
  assert.ok(r.expiresAt.getTime() > T0 + 25 * MIN);
  // every age: either expired or expiry within the window and in the future
  for (let age = 0; age <= 40; age++) {
    const now = T0 + age * MIN;
    const x = gatewayExpiryFor(created, now);
    if (!x.expired) {
      assert.ok(x.expiresAt.getTime() <= T0 + PAYABLE_WINDOW_MS, `age ${age}`);
      assert.ok(x.expiresAt.getTime() - now >= MIN_GATEWAY_EXPIRY_MS, `age ${age}`);
    }
  }
});

test("gateway expiry: too little window left (or already over) refuses to open a gateway order", () => {
  assert.deepEqual(gatewayExpiryFor(new Date(T0), T0 + 29 * MIN), { expired: true }); // 1 min left < 2 min floor
  assert.deepEqual(gatewayExpiryFor(new Date(T0), T0 + 30 * MIN), { expired: true });
  assert.deepEqual(gatewayExpiryFor(new Date(T0), T0 + 90 * MIN), { expired: true });
  assert.equal(gatewayExpiryFor(new Date(T0), T0 + 28 * MIN).expired, false); // exactly 2 min left is allowed
});

test("gateway expiry: ISO string / unknown created_at", () => {
  assert.equal(gatewayExpiryFor(new Date(T0).toISOString(), T0).expired, false);
  const u = gatewayExpiryFor(null, T0);
  assert.equal(u.expired, false);
  assert.equal(u.expiresAt.getTime(), T0 + GATEWAY_SESSION_MS);
  assert.equal(isPastPayableWindow(null, T0 + 999 * MIN), false);
  assert.equal(isPastPayableWindow(new Date(T0), T0 + 30 * MIN), true);
  assert.equal(isPastPayableWindow(new Date(T0), T0 + 30 * MIN - 1), false);
});

test("decideSessionAction: an ACTIVE gateway order past the 30-minute window is expired + terminate", () => {
  const g = { orderStatus: "ACTIVE", orderAmount: 10, sessionId: "s", expiresAt: new Date(T0 + 45 * MIN).toISOString() };
  const order = { amount: 10, amountPaise: 1000, createdAt: new Date(T0) };
  assert.deepEqual(decideSessionAction(g, order, T0 + 31 * MIN), { action: "expired", terminate: true });
  assert.equal(decideSessionAction(g, order, T0 + 10 * MIN).action, "reuse");
  // already EXPIRED / TERMINATED at the gateway: expired, nothing to terminate
  assert.deepEqual(decideSessionAction({ ...g, orderStatus: "EXPIRED" }, order, T0 + 31 * MIN), { action: "expired" });
  // order without created_at (legacy callers) behaves as before
  assert.equal(decideSessionAction(g, { amount: 10, amountPaise: 1000 }, T0 + 31 * MIN).action, "reuse");
});

test("cashfreeHttp sends PATCH once (never retried) for the Terminate Order call", async () => {
  let calls = 0;
  let seen;
  const fetchImpl = async (url, init) => {
    calls++;
    seen = { url, init };
    return new Response(JSON.stringify({ message: "boom" }), { status: 500, headers: { "content-type": "application/json" } });
  };
  const cfg = { clientId: "id", clientSecret: "s", baseUrl: "https://x.test/pg", apiVersion: "2023-08-01" };
  const r = await cashfreeHttp(cfg, "/orders/PB-1", { method: "PATCH", body: { order_status: "TERMINATED" }, idempotencyKey: "k" }, { fetchImpl, sleep: async () => {} });
  assert.equal(r.ok, false);
  assert.equal(calls, 1);
  assert.equal(seen.init.method, "PATCH");
  assert.equal(JSON.parse(seen.init.body).order_status, "TERMINATED");
  assert.equal(seen.init.headers["x-idempotency-key"], "k");
});

/* ───────────── refund vocabulary vs rt_one_active_per_order_uidx ───────────── */

test("ACTIVE_REFUND_STATUSES equals the WHERE list of rt_one_active_per_order_uidx (drizzle/0003 and schema.ts)", () => {
  const norm = (s) => [...s.matchAll(/'([A-Z_]+)'/g)].map((m) => m[1]).sort();
  const sql = readFileSync(new URL("../drizzle/0003_constraints_guarded.sql", import.meta.url), "utf8");
  const sqlList = sql.match(/rt_one_active_per_order_uidx"[^;]*?in \(([^)]*)\)/i);
  assert.ok(sqlList, "index definition found in drizzle/0003");
  const schema = readFileSync(new URL("../src/db/schema.ts", import.meta.url), "utf8");
  const schemaList = schema.match(/rt_one_active_per_order_uidx"\)[\s\S]*?in \(([^)]*)\)/i);
  assert.ok(schemaList, "index definition found in schema.ts");
  const code = [...ACTIVE_REFUND_STATUSES].sort();
  assert.deepEqual(norm(sqlList[1]), code);
  assert.deepEqual(norm(schemaList[1]), code);
});

test("admin ledger active statuses equal the refunds_one_active index; legacy PENDING is live but not indexed", () => {
  const schema = readFileSync(new URL("../src/db/schema.ts", import.meta.url), "utf8");
  const m = schema.match(/refunds_one_active"\)[\s\S]*?in \(([^)]*)\)/i);
  assert.deepEqual([...m[1].matchAll(/'([a-z]+)'/g)].map((x) => x[1]).sort(), [...ADMIN_ACTIVE_REFUND_STATUSES].sort());
  assert.equal(isActiveRefundStatus("PENDING"), true);
  assert.equal(isActiveRefundStatus("REFUND_REQUIRES_REVIEW"), true);
  assert.equal(isActiveRefundStatus("REFUNDED"), false);
  assert.equal(isActiveRefundStatus("REFUND_FAILED"), false);
  assert.equal(ACTIVE_REFUND_STATUSES.includes("PENDING"), false);
});

test("cross-ledger: one active refund per order across refund_transactions and the admin refunds mirror", () => {
  const rt = (status, amt, id = "ref_PB-1_1") => ({ status, requestedAmount: amt, cashfreeRefundId: id });
  // an in-flight admin refund blocks a payments-ledger refund
  assert.deepEqual(crossLedgerRefundBlock([], [{ refundRef: "RF-PB-1-1" }], 10), { ledger: "admin_refunds", status: "REFUND_PROCESSING", refundId: "RF-PB-1-1" });
  // a live payments-ledger row of a different amount blocks it (it would otherwise die on the unique index AFTER the gateway call)
  assert.equal(crossLedgerRefundBlock([rt("REFUND_PROCESSING", 5)], [], 10)?.ledger, "refund_transactions");
  assert.equal(crossLedgerRefundBlock([rt("REFUND_REQUIRES_REVIEW", 5)], [], 10)?.status, "REFUND_REQUIRES_REVIEW");
  assert.equal(crossLedgerRefundBlock([rt("PENDING", 5)], [], 10)?.ledger, "refund_transactions"); // legacy live row
  // same amount live row is the idempotent-retry case (handled by the caller), failed / done rows never block
  assert.equal(crossLedgerRefundBlock([rt("REFUND_PROCESSING", 10)], [], 10), null);
  assert.equal(crossLedgerRefundBlock([rt("REFUND_FAILED", 5), rt("REFUNDED", 5, "x")], [], 10), null);
  assert.equal(crossLedgerRefundBlock([], [], 10), null);
});

/* ───────────── one normaliser for both ledgers ───────────── */

test("admin mapRefundStatus agrees with the webhook normaliser for every Cashfree refund status", () => {
  const expected = { SUCCESS: "success", FAILED: "failed", CANCELLED: "failed", REJECTED: "failed", PENDING: "processing", PENDING_APPROVAL: "processing", ONHOLD: "processing" };
  for (const [cf, want] of Object.entries(expected)) {
    assert.equal(mapRefundStatus(cf), want, cf);
    assert.equal(mapRefundStatus(cf.toLowerCase()), want, cf.toLowerCase());
    const n = normaliseRefundStatus(cf);
    assert.equal(n === "SUCCESS" ? "success" : n === "FAILED" ? "failed" : "processing", want, `normaliser ${cf}`);
  }
  assert.equal(mapRefundStatus(undefined), "processing");
  assert.equal(mapRefundStatus("SOMETHING_NEW"), "processing"); // unknown never counts as success or failure
});

/* ───────────── paise-exact refunds (rate_applied is integer rupees) ───────────── */

test("paid amount / refund ceiling come from paise, not the rounded rupee amount", () => {
  const o = { amount: 11, amountPaise: 1050 }; // 10.50 charged, orders.amount rounds to 11
  assert.equal(paidPaiseOf(o), 1050);
  assert.equal(refundCeilingRupees(o), 10); // can never refund more than collected
  assert.equal(isFullyRefunded(10, o), true);
  assert.equal(isFullyRefunded(9, o), false);
  assert.equal(paidPaiseOf({ ...o, paidAmountPaise: 1000 }), 1000);
  assert.equal(paidPaiseOf({ amount: 40, amountPaise: 0 }), 4000); // legacy row without paise
});

test("proration uses paid paise: a 2.50/sheet price is not rounded to 3 (rate_applied) when refunding", () => {
  // 10 sheets at Rs 2.50 = Rs 25.00; rate_applied stored as round(2.5) = 3.
  const staleRateRupees = 3;
  const old = Math.max(0, 25 - Math.min(25, 4 * staleRateRupees)); // old formula: 13
  const r = prorateRefundPaise(2500, 10, 4);
  assert.equal(r.earnedPaise, 1000);
  assert.equal(r.refundablePaise, 1500);
  assert.equal(r.refundableRupees, 15);
  assert.notEqual(r.refundableRupees, old);
});

test("proration edge cases: none printed, all printed, over-reported sheets, odd paise, zero expected", () => {
  assert.deepEqual(prorateRefundPaise(2500, 10, 0), { earnedPaise: 0, refundablePaise: 2500, refundableRupees: 25, earnedRupees: 0 });
  const all = prorateRefundPaise(2500, 10, 10);
  assert.equal(all.refundablePaise, 0);
  assert.equal(prorateRefundPaise(2500, 10, 99).refundablePaise, 0); // clamped to expected
  const odd = prorateRefundPaise(1050, 3, 1); // earned 350, refundable 700
  assert.equal(odd.earnedPaise + odd.refundablePaise, 1050);
  assert.equal(odd.refundableRupees, 7);
  // refundable rupees never exceed the unearned paise
  for (const paid of [101, 999, 1050, 2575]) {
    for (let exp = 1; exp <= 7; exp++) {
      for (let p = 0; p <= exp; p++) {
        const x = prorateRefundPaise(paid, exp, p);
        assert.ok(x.refundableRupees * 100 <= x.refundablePaise);
        assert.equal(x.earnedPaise + x.refundablePaise, paid);
      }
    }
  }
  assert.doesNotThrow(() => prorateRefundPaise(1000, 0, 0));
});

/* ───────────── verify-pin reservation (R5-R8), webhook 503 (R9), status token (R10) ───────────── */

const { reservationLockSec, IP_FREE_FAILURES, DEVICE_FREE_FAILURES } = await import("../src/app/api/kiosk/verify-pin/limiter.ts");
const { resolveWebhookSecret, extractOrderToken, processCashfreeWebhook } = await import("../src/lib/server/payments-core.ts");

test("verify-pin: a burst of parallel guesses is bounded because the slot is reserved before the lookup", async () => {
  // In-memory model of reserveAttempt(): per-device mutex (pg_advisory_xact_lock) + count-then-insert.
  const rows = [];
  let chain = Promise.resolve();
  const reserve = (device, ip, now) => {
    const run = chain.then(async () => {
      const mine = rows.filter((r) => r.device === device);
      const byIp = rows.filter((r) => r.ip === ip);
      const rem = reservationLockSec(
        { n: mine.length, lastMs: mine.length ? now : null },
        { n: byIp.length, lastMs: byIp.length ? now : null },
        now,
      );
      if (rem > 0) return false;
      rows.push({ device, ip });
      await new Promise((r) => setTimeout(r, 1)); // the PIN lookup happens AFTER the slot is taken
      return true;
    });
    chain = run.catch(() => {});
    return run;
  };
  const now = Date.now();
  const results = await Promise.all(Array.from({ length: 50 }, () => reserve("K1", "1.1.1.1", now)));
  assert.equal(results.filter(Boolean).length, DEVICE_FREE_FAILURES, "at most 5 guesses ever in flight per device");
});

test("verify-pin: lock is per device; a shared IP only trips the looser secondary bound", () => {
  const now = 10_000_000;
  // another kiosk behind the same NAT has 5 failures: this device (0) is NOT locked by the IP
  assert.equal(reservationLockSec({ n: 0, lastMs: null }, { n: DEVICE_FREE_FAILURES, lastMs: now }, now), 0);
  assert.equal(reservationLockSec({ n: DEVICE_FREE_FAILURES, lastMs: now }, { n: 5, lastMs: now }, now), 30);
  // a flood from one IP across many kiosks does trip the secondary bound
  assert.ok(reservationLockSec({ n: 0, lastMs: null }, { n: IP_FREE_FAILURES, lastMs: now }, now) > 0);
});

test("verify-pin route source: reserve before lookup, fail closed, no order lock, generic miss", () => {
  const src = readFileSync(new URL("../src/app/api/kiosk/verify-pin/route.ts", import.meta.url), "utf8");
  assert.ok(src.indexOf("reserveAttempt(deviceId") < src.indexOf("findOrderByPin(cleanPin)"), "slot taken before the PIN lookup");
  assert.match(src, /pg_advisory_xact_lock/);
  assert.match(src, /catch \{\s*return Response\.json\(\{ error: "Temporarily unavailable\." \}, \{ status: 503 \}\)/);
  assert.doesNotMatch(src, /recordWrongPinAtomic/);
  assert.doesNotMatch(src, /status: 42[3]|status: 410|status: 409/, "locked / expired / used all look like a miss");
  assert.doesNotMatch(src, /or\(eq\(auditEvents\.deviceId, deviceId\), eq\(auditEvents\.ipAddress/, "no device-OR-ip lock");
  assert.doesNotMatch(src, /transitionOrder\(|\.update\(orders\)|announceJob/, "a PIN alone never starts a print");
  const start = readFileSync(new URL("../src/app/api/kiosk/jobs/[orderId]/route.ts", import.meta.url), "utf8");
  assert.match(start, /o\.status === "paid" \? await pinVerifiedOnDevice\(/, "the print button needs the PIN on the same kiosk");
  assert.match(start, /transitionOrder\(\{[\s\S]{0,120}from: \["paid"\]/);
  assert.doesNotMatch(start, /\.update\(orders\)/);
});

test("webhook: unreadable / missing secret gives the documented 503, not a crash", async () => {
  assert.equal(resolveWebhookSecret(() => { throw new Error("config exploded"); }), "");
  assert.equal(resolveWebhookSecret(() => ""), "");
  assert.equal(resolveWebhookSecret(() => "s3"), "s3");
  const secret = resolveWebhookSecret(() => { throw new Error("boom"); });
  const res = await processCashfreeWebhook({ rawBody: "{}", timestamp: "1", signature: "x" }, { secret, now: () => Date.now(), toleranceSeconds: 900, isPayable: () => true, log() {}, loadOrder: async () => null, settlePaid: async () => ({ transitioned: false }), settleFailed: async () => {}, recordRejected: async () => {}, applyRefundEvent: async () => {} });
  assert.equal(res.status, 503);
  assert.equal(res.body, "webhook secret not configured");
});

test("status route: token in Authorization / x-order-token header, legacy ?k= still works, Referrer-Policy set", () => {
  const h = (o) => ({ get: (n) => o[n.toLowerCase()] ?? null });
  assert.deepEqual(extractOrderToken(h({ authorization: "Bearer abc123" }), null), { token: "abc123", via: "header" });
  assert.deepEqual(extractOrderToken(h({ authorization: "bearer  abc123 " }), "q"), { token: "abc123", via: "header" });
  assert.deepEqual(extractOrderToken(h({ "x-order-token": "tok" }), null), { token: "tok", via: "header" });
  assert.deepEqual(extractOrderToken(h({}), "legacy"), { token: "legacy", via: "query" });
  assert.deepEqual(extractOrderToken(h({ authorization: "Basic zzz" }), null), { token: null, via: "none" });
  const route = readFileSync(new URL("../src/app/api/payments/status/route.ts", import.meta.url), "utf8");
  assert.equal((route.match(/"Referrer-Policy": "no-referrer"/g) ?? []).length, 2);
  assert.doesNotMatch(route, /console\.(log|info|warn|error)\([^)]*(url|req\.url)/);
  const sheet = readFileSync(new URL("../src/components/print/PaymentSheet.tsx", import.meta.url), "utf8");
  assert.match(sheet, /Authorization: `Bearer \$\{order\.token\}`/);
  assert.doesNotMatch(sheet, /k: order\.token/);
});

test("transitionOrder adopted: webhook, refunds and verify-pin write no orders.status directly", () => {
  const handler = readFileSync(new URL("../src/app/api/payments/webhook/handler.ts", import.meta.url), "utf8");
  const refunds = readFileSync(new URL("../src/lib/server/refunds.ts", import.meta.url), "utf8");
  const gateway = readFileSync(new URL("../src/lib/server/refund-gateway.ts", import.meta.url), "utf8");
  for (const [name, src] of [["handler", handler], ["server/refunds", refunds], ["server/refund-gateway", gateway]]) {
    assert.doesNotMatch(src, /status:\s*"(refunded|refund_pending|requires_manual_review|pin_accepted)"/, `${name}: no direct status literal in an update`);
  }
  assert.match(refunds, /transitionOrder\(/);
  assert.match(handler, /applyGatewayRefund\(/);
  assert.match(gateway, /applyRefundCompletionToOrder\(/);
});
