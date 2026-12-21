// Payment-flow hardening tests: real functions from src/lib/server/payments-core.ts, mocked stores, no network.
// NOTE: the "parallel settle" test uses an in-memory compare-and-set that mirrors the guarded SQL UPDATE in
// orders.ts (settleOnce: WHERE status IN PAYABLE). It proves the handler's idempotence contract; the SQL guard
// itself is only exercised against a real Postgres (BLOCKED_EXTERNAL here).
import test from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import {
  decideSessionAction,
  derivePaymentUiState,
  isSimulationEnabled,
  matchRefundRow,
  merchantRefundIdOf,
  normaliseRefundStatus,
  planRefundTransition,
  processCashfreeWebhook,
  sanitiseQrImage,
  sanitiseUpiIntentLinks,
  sumCompletedRefunds,
  uuidFromKey,
} from "../src/lib/server/payments-core.ts";

const SECRET = "whsec";
const NOW = 1_800_000_000_000;
const PAYABLE = ["created", "pending_payment", "payment_pending", "payment_failed"];

const signed = (payload, ts = String(NOW)) => {
  const rawBody = JSON.stringify(payload);
  return { rawBody, timestamp: ts, signature: createHmac("sha256", SECRET).update(ts + rawBody).digest("base64") };
};
const ev = (over = {}, type = "PAYMENT_SUCCESS_WEBHOOK") => ({
  type,
  data: {
    order: { order_id: "PB-1", order_amount: 10, order_currency: "INR" },
    payment: { cf_payment_id: 555, payment_status: "SUCCESS", payment_amount: 10, payment_currency: "INR", payment_method: { upi: {} }, payment_time: "t", ...over },
  },
});

function harness(orderOver = {}) {
  const st = { order: { id: 1, orderId: "PB-1", status: "pending_payment", amount: 10, amountPaise: 1000, cashfreeOrderId: "9001", cashfreePaymentId: null, ...orderOver }, pins: 0, rejected: [], failed: 0 };
  const deps = {
    secret: SECRET, now: () => NOW, toleranceSeconds: 900,
    isPayable: (s) => PAYABLE.includes(s),
    loadOrder: async () => ({ ...st.order }),
    // compare-and-set exactly like the guarded UPDATE: only a payable order transitions, once.
    settlePaid: async ({ cfPaymentId }) => {
      if (!PAYABLE.includes(st.order.status)) return { transitioned: false };
      st.order.status = "paid"; st.order.cashfreePaymentId = cfPaymentId; st.pins++;
      return { transitioned: true };
    },
    settleFailed: async () => { if (["pending_payment", "payment_pending"].includes(st.order.status)) { st.order.status = "payment_failed"; st.failed++; } },
    recordRejected: async (r) => { st.rejected.push(r.reason); },
    applyRefundEvent: async () => {},
  };
  return { st, deps };
}

test("parallel duplicate success webhooks settle once and issue exactly one PIN", async () => {
  const { st, deps } = harness();
  const s = signed(ev());
  const rs = await Promise.all(Array.from({ length: 12 }, () => processCashfreeWebhook(s, deps)));
  assert.ok(rs.every((r) => r.status === 200));
  assert.equal(st.pins, 1);
  assert.deepEqual(st.rejected, []); // same payment id replayed is a silent no-op, not an anomaly
});

test("replay of an old signed webhook outside the tolerance is rejected", async () => {
  const { st, deps } = harness();
  const r = await processCashfreeWebhook(signed(ev(), String(NOW - 3_600_000)), deps);
  assert.equal(r.status, 401); assert.equal(st.pins, 0);
});

test("wrong amount and wrong currency never settle", async () => {
  for (const over of [{ payment_amount: 9.99 }, { payment_amount: 10.01 }, { payment_currency: "USD" }, { payment_currency: undefined }]) {
    const { st, deps } = harness();
    const e = ev(over);
    if (over.payment_currency === undefined && "payment_currency" in over) { delete e.data.payment.payment_currency; delete e.data.order.order_currency; }
    assert.equal((await processCashfreeWebhook(signed(e), deps)).status, 200);
    assert.equal(st.order.status, "pending_payment", JSON.stringify(over));
    assert.deepEqual(st.rejected, ["amount_mismatch"], JSON.stringify(over));
  }
});

test("a payment for gateway order A cannot settle order B (cf_order_id binding)", async () => {
  const { st, deps } = harness();
  const e = ev(); e.data.order.cf_order_id = 7777; // differs from the stored 9001
  await processCashfreeWebhook(signed(e), deps);
  assert.equal(st.pins, 0); assert.deepEqual(st.rejected, ["gateway_order_mismatch"]);
  const e2 = ev(); e2.data.order.cf_order_id = 9001;
  await processCashfreeWebhook(signed(e2), deps);
  assert.equal(st.pins, 1);
});

test("out of order: FAILED arriving after SUCCESS cannot undo it; SUCCESS after FAILED still settles", async () => {
  const a = harness();
  await processCashfreeWebhook(signed(ev()), a.deps);
  await processCashfreeWebhook(signed(ev({ cf_payment_id: 556, payment_status: "FAILED" }, "PAYMENT_FAILED_WEBHOOK")), a.deps);
  assert.equal(a.st.order.status, "paid"); assert.equal(a.st.pins, 1);

  const b = harness();
  await processCashfreeWebhook(signed(ev({ cf_payment_id: 556, payment_status: "FAILED" }, "PAYMENT_FAILED_WEBHOOK")), b.deps);
  assert.equal(b.st.order.status, "payment_failed");
  await processCashfreeWebhook(signed(ev()), b.deps);
  assert.equal(b.st.order.status, "paid"); assert.equal(b.st.pins, 1);
});

test("a second DIFFERENT successful payment on a settled order is recorded for refund, never settled again", async () => {
  const { st, deps } = harness();
  await processCashfreeWebhook(signed(ev()), deps);
  await processCashfreeWebhook(signed(ev({ cf_payment_id: 999 })), deps);
  assert.equal(st.pins, 1);
  assert.deepEqual(st.rejected, ["duplicate_or_late_payment"]);
});

test("success for a cancelled/refunded order is recorded, never marks it paid", async () => {
  const { st, deps } = harness({ status: "cancelled" });
  await processCashfreeWebhook(signed(ev()), deps);
  assert.equal(st.pins, 0); assert.equal(st.order.status, "cancelled");
  assert.deepEqual(st.rejected, ["duplicate_or_late_payment"]);
});

test("simulation is possible only outside production AND with the explicit flag; client input is irrelevant", () => {
  assert.equal(isSimulationEnabled({ NODE_ENV: "production", ALLOW_PAYMENT_SIMULATION: "true" }), false);
  assert.equal(isSimulationEnabled({ NODE_ENV: "development" }), false);
  assert.equal(isSimulationEnabled({ NODE_ENV: "development", ALLOW_PAYMENT_SIMULATION: "1" }), false);
  assert.equal(isSimulationEnabled({ NODE_ENV: "development", ALLOW_PAYMENT_SIMULATION: "true" }), true);
  assert.equal(isSimulationEnabled({ ALLOW_PAYMENT_SIMULATION: "true" }), true); // NODE_ENV unset is not production
});

test("gateway order reuse: ACTIVE reuses the session; PAID settles; EXPIRED never creates another order", () => {
  const order = { amount: 10, amountPaise: 1000 };
  const future = new Date(NOW + 600_000).toISOString();
  assert.deepEqual(decideSessionAction({ orderStatus: "ACTIVE", orderAmount: 10, sessionId: "s1", expiresAt: future }, order, NOW), { action: "reuse", sessionId: "s1", expiresAt: future });
  assert.equal(decideSessionAction({ orderStatus: "PAID", orderAmount: 10, sessionId: "s1" }, order, NOW).action, "check_paid");
  for (const s of ["EXPIRED", "TERMINATED", "TERMINATION_REQUESTED"]) assert.equal(decideSessionAction({ orderStatus: s, sessionId: "s1" }, order, NOW).action, "expired");
  assert.equal(decideSessionAction({ orderStatus: "ACTIVE", sessionId: "s1", expiresAt: new Date(NOW - 1000).toISOString() }, order, NOW).action, "expired");
  assert.equal(decideSessionAction({ orderStatus: "ACTIVE", orderAmount: 11, sessionId: "s1", expiresAt: future }, order, NOW).action, "amount_mismatch");
  assert.equal(decideSessionAction({ orderStatus: "ACTIVE", orderAmount: 10, expiresAt: future }, order, NOW).action, "unusable");
  assert.equal(decideSessionAction({}, order, NOW).action, "unusable");
});

test("UI state mapping never invents success", () => {
  assert.equal(derivePaymentUiState("pending_payment"), "pending");
  assert.equal(derivePaymentUiState("payment_failed"), "failed");
  assert.equal(derivePaymentUiState("pending_payment", "EXPIRED"), "expired");
  assert.equal(derivePaymentUiState("payment_failed", "ACTIVE"), "failed");
  assert.equal(derivePaymentUiState("cancelled"), "cancelled");
  assert.equal(derivePaymentUiState("refunded"), "refunded");
  for (const s of ["paid", "queued", "printing", "completed"]) assert.equal(derivePaymentUiState(s), "success");
  assert.equal(derivePaymentUiState("created"), "pending");
});

test("refund ids: UUID idempotency key is deterministic and well-formed; merchant id recovered from rows", () => {
  const u = uuidFromKey("ref_PB-1_1");
  assert.match(u, /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.equal(u, uuidFromKey("ref_PB-1_1")); assert.notEqual(u, uuidFromKey("ref_PB-1_2"));
  assert.equal(merchantRefundIdOf({ cashfreeRefundId: "123", idempotencyKey: "idemp_ref_PB-1_1" }), "ref_PB-1_1");
  assert.equal(merchantRefundIdOf({ cashfreeRefundId: "123", idempotencyKey: "x", cfResponse: { refundId: "ref_PB-1_1" } }), "ref_PB-1_1");
});

test("refund status: documented values map correctly, state is monotonic, totals are summed", () => {
  for (const s of ["CANCELLED", "REJECTED", "FAILED"]) assert.equal(normaliseRefundStatus(s), "FAILED");
  for (const s of ["PENDING", "PENDING_APPROVAL", "ONHOLD", "weird", undefined]) assert.equal(normaliseRefundStatus(s), "PROCESSING");
  assert.equal(normaliseRefundStatus("success"), "SUCCESS");
  assert.equal(planRefundTransition("REFUNDED", "FAILED"), "ignore"); // FAILED after SUCCESS
  assert.equal(planRefundTransition("REFUNDED", "SUCCESS"), "ignore"); // duplicate delivery
  assert.equal(planRefundTransition("REFUND_PROCESSING", "SUCCESS"), "apply_success");
  assert.equal(planRefundTransition("REFUND_FAILED", "SUCCESS"), "apply_success");
  assert.equal(planRefundTransition("REFUND_PROCESSING", "FAILED"), "apply_failed");
  assert.equal(planRefundTransition("REFUND_PROCESSING", "PROCESSING"), "ignore");
  assert.equal(sumCompletedRefunds([{ status: "REFUNDED", completedAmount: 4 }, { status: "SUCCESS", completedAmount: 3 }, { status: "REFUND_FAILED", completedAmount: 9 }, { status: "REFUND_PROCESSING", completedAmount: 0 }]), 7);
  const rows = [{ cashfreeRefundId: "555", idempotencyKey: "idemp_ref_PB-1_1", status: "REFUND_PROCESSING" }, { cashfreeRefundId: "ref_PB-1_2", idempotencyKey: "idemp_ref_PB-1_2", status: "REFUND_FAILED" }];
  assert.equal(matchRefundRow(rows, { cf_refund_id: 555 }), rows[0]);
  assert.equal(matchRefundRow(rows, { refund_id: "ref_PB-1_1" }), rows[0]);
  assert.equal(matchRefundRow(rows, { refund_id: "ref_PB-1_2" }), rows[1]);
  assert.equal(matchRefundRow(rows, { refund_id: "nope" }), undefined);
});

test("UPI intent links and QR images are allow-listed (no javascript:/data: hrefs)", () => {
  assert.deepEqual(
    sanitiseUpiIntentLinks({ default: "upi://pay?pa=a@b", gpay: "tez://upi/pay?pa=a@b", evil: "javascript:alert(1)", web: "https://pay.example/x", bad: "data:text/html,x", n: 5 }),
    { default: "upi://pay?pa=a@b", gpay: "tez://upi/pay?pa=a@b", web: "https://pay.example/x" },
  );
  assert.deepEqual(sanitiseUpiIntentLinks(null), {});
  assert.equal(sanitiseQrImage("data:image/png;base64,AAAA"), "data:image/png;base64,AAAA");
  assert.equal(sanitiseQrImage("A".repeat(120)), `data:image/png;base64,${"A".repeat(120)}`);
  assert.equal(sanitiseQrImage("javascript:alert(1)"), null);
  assert.equal(sanitiseQrImage("data:text/html;base64,AAAA"), null);
  assert.equal(sanitiseQrImage(undefined), null);
});
