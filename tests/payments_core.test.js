// Payments core tests: import the real module src/lib/server/payments-core.ts.
import test from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import {
  resolveCashfreeConfig, amountMatches, toPaise, deriveRefundId, verifyWebhookSignature,
  isWebhookTimestampFresh, cashfreeHttp, backoffDelayMs, CashfreeNetworkError,
  normalisePaymentList, isActivePinUniqueViolation, reconcileOrderState, webhookToleranceFromEnv,
} from "../src/lib/server/payments-core.ts";

const cfg = { clientId: "id", clientSecret: "secret", baseUrl: "https://x.test/pg", apiVersion: "2023-08-01" };
const jsonRes = (status, body) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const noSleep = async () => {};

test("env: canonical names win, legacy names are fallbacks, one pair is resolved", () => {
  const a = resolveCashfreeConfig({ CASHFREE_CLIENT_ID: "cid", CASHFREE_CLIENT_SECRET: "cs", CASHFREE_APP_ID: "old", CASHFREE_SECRET_KEY: "oldsecret" });
  assert.equal(a.clientId, "cid"); assert.equal(a.clientSecret, "cs"); assert.equal(a.usingLegacyNames, false);
  const b = resolveCashfreeConfig({ CASHFREE_APP_ID: "old", CASHFREE_SECRET_KEY: "cfsk_ma_prod_x" });
  assert.equal(b.clientId, "old"); assert.equal(b.usingLegacyNames, true); assert.equal(b.env, "production");
  assert.equal(b.baseUrl, "https://api.cashfree.com/pg");
  const c = resolveCashfreeConfig({});
  assert.equal(c.clientId, ""); assert.equal(c.env, "sandbox");
  assert.equal(resolveCashfreeConfig({ CASHFREE_CLIENT_SECRET: "s", CASHFREE_WEBHOOK_SECRET: "w" }).webhookSecret, "w");
  assert.equal(resolveCashfreeConfig({ CASHFREE_CLIENT_SECRET: "s" }).webhookSecret, "s");
});

test("amount compare is exact in paise (no rupee rounding)", () => {
  assert.equal(amountMatches(10, { amount: 10 }), true);
  assert.equal(amountMatches(10.4, { amount: 10 }), false);
  assert.equal(amountMatches(10, { amount: 10, amountPaise: 1000 }), true);
  assert.equal(amountMatches(10.5, { amount: 11, amountPaise: 1050 }), true);
  assert.equal(amountMatches("abc", { amount: 10 }), false);
  assert.equal(amountMatches(undefined, { amount: 10 }), false);
  assert.equal(toPaise(-1), -1);
});

test("refund id is deterministic per (order, attempt) and Cashfree-safe", () => {
  assert.equal(deriveRefundId("PB-2026-00019", 1), deriveRefundId("PB-2026-00019", 1));
  assert.notEqual(deriveRefundId("PB-2026-00019", 1), deriveRefundId("PB-2026-00019", 2));
  assert.match(deriveRefundId("PB-2026-00019", 3), /^[A-Za-z0-9_-]{1,40}$/);
  assert.throws(() => deriveRefundId("PB-1", 0));
});

test("signature + timestamp freshness", () => {
  const body = '{"type":"X"}', ts = "1700000000000";
  const sig = createHmac("sha256", "k").update(ts + body).digest("base64");
  assert.equal(verifyWebhookSignature(body, ts, sig, "k"), true);
  assert.equal(verifyWebhookSignature(body + " ", ts, sig, "k"), false);
  assert.equal(verifyWebhookSignature(body, ts, sig, ""), false);
  const now = 1700000000000;
  assert.equal(isWebhookTimestampFresh(ts, now + 60_000), true);
  assert.equal(isWebhookTimestampFresh(ts, now + 3_600_000), false);
  assert.equal(isWebhookTimestampFresh(ts, now - 3_600_000), false, "future timestamps rejected too");
  assert.equal(isWebhookTimestampFresh("1700000000", now), true, "seconds accepted");
  assert.equal(isWebhookTimestampFresh("garbage", now), false);
  assert.equal(webhookToleranceFromEnv({}), 900);
  assert.equal(webhookToleranceFromEnv({ CASHFREE_WEBHOOK_TOLERANCE_SECONDS: "120" }), 120);
});

test("http: GET retries 5xx then succeeds, with backoff", async () => {
  let calls = 0; const sleeps = [];
  const fetchImpl = async () => (++calls < 3 ? jsonRes(503, { message: "busy" }) : jsonRes(200, { ok: 1 }));
  const r = await cashfreeHttp(cfg, "/orders/x", { method: "GET" }, { fetchImpl, sleep: async (ms) => { sleeps.push(ms); }, random: () => 0.5 });
  assert.equal(r.ok, true); assert.equal(calls, 3); assert.equal(sleeps.length, 2);
  assert.ok(sleeps[1] > sleeps[0] * 1.2, "exponential growth");
});

test("http: GET gives up after bounded retries and throws", async () => {
  let calls = 0;
  const fetchImpl = async () => { calls++; throw new Error("ECONNRESET"); };
  await assert.rejects(cashfreeHttp(cfg, "/p", { method: "GET" }, { fetchImpl, sleep: noSleep, maxRetries: 2 }), CashfreeNetworkError);
  assert.equal(calls, 3);
});

test("http: 4xx is not retried", async () => {
  let calls = 0;
  const r = await cashfreeHttp(cfg, "/p", { method: "GET" }, { fetchImpl: async () => { calls++; return jsonRes(404, { message: "nf" }); }, sleep: noSleep });
  assert.equal(r.ok, false); assert.equal(r.status, 404); assert.equal(calls, 1);
});

test("http: POST is never retried (even on 503 or network error)", async () => {
  let calls = 0;
  const r = await cashfreeHttp(cfg, "/orders", { method: "POST", body: { a: 1 } }, { fetchImpl: async () => { calls++; return jsonRes(503, {}); }, sleep: noSleep });
  assert.equal(r.status, 503); assert.equal(calls, 1);
  calls = 0;
  await assert.rejects(cashfreeHttp(cfg, "/orders", { method: "POST", body: {} }, { fetchImpl: async () => { calls++; throw new Error("x"); }, sleep: noSleep }));
  assert.equal(calls, 1);
});

test("http: timeout aborts a hung request", async () => {
  const fetchImpl = (_u, init) => new Promise((_, rej) => init.signal.addEventListener("abort", () => rej(new Error("aborted"))));
  const err = await cashfreeHttp(cfg, "/p", { method: "POST", body: {} }, { fetchImpl, timeoutMs: 20 }).catch((e) => e);
  assert.ok(err instanceof CashfreeNetworkError); assert.equal(err.timedOut, true);
});

test("http: sends idempotency key and credentials", async () => {
  let seen;
  await cashfreeHttp(cfg, "/r", { method: "POST", body: {}, idempotencyKey: "ref_1" }, { fetchImpl: async (u, init) => { seen = init.headers; return jsonRes(200, {}); } });
  assert.equal(seen["x-idempotency-key"], "ref_1"); assert.equal(seen["x-client-id"], "id");
});

test("backoff stays within [exp/2, exp] and capped", () => {
  assert.equal(backoffDelayMs(0, 300, 3000, () => 0), 150);
  assert.equal(backoffDelayMs(0, 300, 3000, () => 1), 300);
  assert.equal(backoffDelayMs(10, 300, 3000, () => 1), 3000);
});

test("payments list: bare array and wrapped form both parsed", () => {
  assert.equal(normalisePaymentList([{ cf_payment_id: 1 }]).length, 1);
  assert.equal(normalisePaymentList({ payments: [{}, {}] }).length, 2);
  assert.equal(normalisePaymentList(null).length, 0);
});

test("active-PIN unique violation detection", () => {
  assert.equal(isActivePinUniqueViolation({ code: "23505", constraint: "orders_active_pin_uidx" }), true);
  assert.equal(isActivePinUniqueViolation({ cause: { code: "23505", message: 'duplicate key value violates unique constraint "orders_active_pin_uidx"' } }), true);
  assert.equal(isActivePinUniqueViolation({ code: "23505", constraint: "orders_order_id_unique" }), false);
  assert.equal(isActivePinUniqueViolation(new Error("boom")), false);
});

test("reconcile: success settles, mismatch does not, expired marks failed, active stays", async () => {
  const order = { orderId: "PB-1", amount: 10, amountPaise: 1000 };
  const log = [];
  const mk = (state) => ({
    fetchState: async () => state,
    settlePaid: async (a) => { log.push(["paid", a.amountPaise]); return { transitioned: true }; },
    markFailed: async (a) => { log.push(["failed", a.paymentStatus]); return true; },
    recordMismatch: async () => { log.push(["mismatch"]); },
  });
  const ok = await reconcileOrderState(order, mk({ paid: true, paymentId: "p1", amount: 10, currency: "INR", paymentMethod: "upi" }));
  assert.equal(ok.status, "reconciled");
  const bad = await reconcileOrderState(order, mk({ paid: true, paymentId: "p1", amount: 1, currency: "INR", paymentMethod: "upi" }));
  assert.equal(bad.status, "amount_mismatch");
  const exp = await reconcileOrderState(order, mk({ paid: false, paymentId: "", amount: 0, currency: "INR", paymentMethod: "unknown", orderStatus: "EXPIRED" }));
  assert.equal(exp.status, "marked_failed");
  const act = await reconcileOrderState(order, mk({ paid: false, paymentId: "", amount: 0, currency: "INR", paymentMethod: "unknown", orderStatus: "ACTIVE" }));
  assert.equal(act.status, "not_paid");
  assert.deepEqual(log, [["paid", 1000], ["mismatch"], ["failed", "EXPIRED"]]);
});
