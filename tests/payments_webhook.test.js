// Webhook behaviour tests against the real processCashfreeWebhook with in-memory stores.
import test from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { readFileSync } from "node:fs";
import { processCashfreeWebhook } from "../src/lib/server/payments-core.ts";

const SECRET = "whsec";
const NOW = 1_800_000_000_000;
const PAYABLE = ["created", "pending_payment", "payment_pending", "payment_failed"];

function signed(payload, { ts = String(NOW), secret = SECRET } = {}) {
  const rawBody = typeof payload === "string" ? payload : JSON.stringify(payload);
  return { rawBody, timestamp: ts, signature: createHmac("sha256", secret).update(ts + rawBody).digest("base64") };
}
const successEvent = () => ({
  type: "PAYMENT_SUCCESS_WEBHOOK",
  data: { order: { order_id: "PB-1", order_amount: 10 }, payment: { cf_payment_id: 555, payment_status: "SUCCESS", payment_amount: 10, payment_currency: "INR", payment_method: { upi: {} }, payment_time: "t" } },
});

function harness() {
  const state = { order: { id: 1, orderId: "PB-1", status: "pending_payment", amount: 10, amountPaise: 1000 }, pins: 0, payments: new Set(), rejected: [], failed: 0, failDb: false, refunds: [] };
  const deps = {
    secret: SECRET, now: () => NOW, toleranceSeconds: 900,
    isPayable: (s) => PAYABLE.includes(s),
    loadOrder: async (id) => { if (state.failDb) throw new Error("db down"); return id === state.order.orderId ? { ...state.order } : null; },
    // mimics settleConfirmedPayment: one atomic guarded transition
    settlePaid: async ({ cfPaymentId }) => {
      if (state.failDb) throw new Error("db down");
      if (!PAYABLE.includes(state.order.status)) return { transitioned: false };
      state.order.status = "paid"; state.pins++; state.payments.add(cfPaymentId);
      return { transitioned: true };
    },
    settleFailed: async () => { if (state.order.status === "pending_payment") { state.order.status = "payment_failed"; state.failed++; } },
    recordRejected: async (r) => { state.rejected.push(r.reason); },
    applyRefundEvent: async (r) => { state.refunds.push(r.eventType); },
  };
  return { state, deps };
}

test("invalid signature -> 401 and nothing changes", async () => {
  const { state, deps } = harness();
  const r = await processCashfreeWebhook(signed(successEvent(), { secret: "wrong" }), deps);
  assert.equal(r.status, 401); assert.equal(state.order.status, "pending_payment");
  assert.equal((await processCashfreeWebhook({ ...signed(successEvent()), signature: "" }, deps)).status, 401);
});

test("tampered body with a valid-looking signature -> 401", async () => {
  const { deps } = harness();
  const s = signed(successEvent());
  assert.equal((await processCashfreeWebhook({ ...s, rawBody: s.rawBody.replace('"payment_amount":10', '"payment_amount":1') }, deps)).status, 401);
});

test("stale or future timestamp -> 401 even with a correct signature", async () => {
  const { state, deps } = harness();
  assert.equal((await processCashfreeWebhook(signed(successEvent(), { ts: String(NOW - 3_600_000) }), deps)).status, 401);
  assert.equal((await processCashfreeWebhook(signed(successEvent(), { ts: String(NOW + 3_600_000) }), deps)).status, 401);
  assert.equal(state.order.status, "pending_payment");
});

test("missing webhook secret -> 503 (never accepts unsigned)", async () => {
  const { deps } = harness();
  assert.equal((await processCashfreeWebhook(signed(successEvent()), { ...deps, secret: "" })).status, 503);
});

test("validly signed non-JSON -> 400", async () => {
  const { deps } = harness();
  assert.equal((await processCashfreeWebhook(signed("not json{"), deps)).status, 400);
});

test("unknown event type, unknown order, missing order id -> 200 ack", async () => {
  const { state, deps } = harness();
  assert.equal((await processCashfreeWebhook(signed({ type: "SOMETHING_ELSE", data: {} }), deps)).status, 200);
  const unknown = successEvent(); unknown.data.order.order_id = "PB-404";
  assert.equal((await processCashfreeWebhook(signed(unknown), deps)).status, 200);
  assert.equal((await processCashfreeWebhook(signed({ type: "PAYMENT_SUCCESS_WEBHOOK", data: {} }), deps)).status, 200);
  assert.equal(state.order.status, "pending_payment");
});

test("success marks paid once; duplicates are idempotent (no 2nd PIN / payment)", async () => {
  const { state, deps } = harness();
  const s = signed(successEvent());
  assert.equal((await processCashfreeWebhook(s, deps)).status, 200);
  assert.equal(state.order.status, "paid");
  for (let i = 0; i < 3; i++) assert.equal((await processCashfreeWebhook(s, deps)).status, 200);
  assert.equal(state.pins, 1); assert.equal(state.payments.size, 1);
});

test("concurrent duplicate deliveries still issue one PIN", async () => {
  const { state, deps } = harness();
  const orig = deps.loadOrder;
  deps.loadOrder = async (id) => { const o = await orig(id); await new Promise((r) => setTimeout(r, 5)); return o; };
  const s = signed(successEvent());
  const rs = await Promise.all([processCashfreeWebhook(s, deps), processCashfreeWebhook(s, deps)]);
  assert.deepEqual(rs.map((r) => r.status), [200, 200]); assert.equal(state.pins, 1);
});

test("amount mismatch is recorded, acked, and NOT marked paid", async () => {
  const { state, deps } = harness();
  const e = successEvent(); e.data.payment.payment_amount = 1;
  assert.equal((await processCashfreeWebhook(signed(e), deps)).status, 200);
  assert.equal(state.order.status, "pending_payment"); assert.deepEqual(state.rejected, ["amount_mismatch"]);
  const frac = successEvent(); frac.data.payment.payment_amount = 10.4;
  await processCashfreeWebhook(signed(frac), deps);
  assert.equal(state.order.status, "pending_payment", "10.40 must not satisfy a 10.00 order");
  const cur = successEvent(); cur.data.payment.payment_currency = "USD";
  await processCashfreeWebhook(signed(cur), deps);
  assert.equal(state.order.status, "pending_payment");
});

test("completed / refunded / printing orders are never reset by a late success event", async () => {
  for (const status of ["completed", "refunded", "printing", "pin_accepted", "refund_pending", "failed"]) {
    const { state, deps } = harness(); state.order.status = status;
    assert.equal((await processCashfreeWebhook(signed(successEvent()), deps)).status, 200);
    assert.equal(state.order.status, status); assert.equal(state.pins, 0);
  }
});

test("transient DB errors -> 500 so Cashfree retries; retry then succeeds", async () => {
  const { state, deps } = harness();
  state.failDb = true;
  const s = signed(successEvent());
  assert.equal((await processCashfreeWebhook(s, deps)).status, 500);
  state.failDb = false;
  assert.equal((await processCashfreeWebhook(s, deps)).status, 200);
  assert.equal(state.order.status, "paid"); assert.equal(state.pins, 1);
});

test("failed payment event moves pending -> payment_failed; later success can still settle", async () => {
  const { state, deps } = harness();
  const f = { type: "PAYMENT_FAILED_WEBHOOK", data: { order: { order_id: "PB-1" }, payment: { cf_payment_id: 1, payment_status: "FAILED" } } };
  assert.equal((await processCashfreeWebhook(signed(f), deps)).status, 200);
  assert.equal(state.order.status, "payment_failed");
  await processCashfreeWebhook(signed(successEvent()), deps);
  assert.equal(state.order.status, "paid");
});

test("refund events are routed to the refund handler", async () => {
  const { state, deps } = harness();
  const e = { type: "REFUND_STATUS_WEBHOOK", data: { order: { order_id: "PB-1" }, refund: { refund_status: "SUCCESS" } } };
  assert.equal((await processCashfreeWebhook(signed(e), deps)).status, 200);
  assert.deepEqual(state.refunds, ["REFUND_STATUS_WEBHOOK"]);
});

test("the shared handler wires the real logic and reads the RAW body before parsing", () => {
  const src = readFileSync(new URL("../src/app/api/payments/webhook/handler.ts", import.meta.url), "utf8");
  assert.match(src, /await req\.text\(\)/);
  assert.match(src, /processCashfreeWebhook\(/);
  assert.doesNotMatch(src, /req\.json\(\)/);
});

test("BOTH webhook URLs delegate to the one handler and carry no logic of their own", () => {
  for (const p of ["src/app/api/payments/webhook/route.ts", "src/app/api/webhooks/cashfree/route.ts"]) {
    const s = readFileSync(new URL(`../${p}`, import.meta.url), "utf8");
    assert.match(s, /handleCashfreeWebhook\(req\)/, p);
    assert.match(s, /export const runtime = "nodejs"/, p);
    assert.doesNotMatch(s, /verifyWebhookSignature|createHmac|req\.json\(|db\./, p);
  }
});
