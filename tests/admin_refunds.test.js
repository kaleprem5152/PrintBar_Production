// Refunds in the admin console: automatic, console and Cashfree-dashboard refunds must all show, and the money must add up.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import "./helpers/ts-resolve.mjs";

const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");
const { mirrorPaymentStatus, mirrorRefundAwareStatus, refundSettled } = await import("../src/lib/server/order-state.ts");
const { isForeignPaymentRefund } = await import("../src/lib/server/payments-core.ts");

test("a finished partial refund or a failed refund leaves 'refund pending' in admin", () => {
  assert.equal(mirrorRefundAwareStatus({ status: "refund_pending", refundStatus: "REFUND_PROCESSING", pagesPrinted: 3 }), "refund_pending");
  assert.equal(mirrorRefundAwareStatus({ status: "refund_pending", refundStatus: "REFUND_FAILED", pagesPrinted: 0 }), "failed");
  assert.equal(mirrorRefundAwareStatus({ status: "failed", refundStatus: "PARTIALLY_REFUNDED", pagesPrinted: 3 }), "partially_completed");
  assert.equal(mirrorRefundAwareStatus({ status: "refunded", refundStatus: "REFUNDED", pagesPrinted: 0 }), "refunded");
  assert.equal(mirrorRefundAwareStatus({ status: "completed", refundStatus: "REFUNDED", pagesPrinted: 5 }), "completed");
  assert.equal(refundSettled({ status: "failed", refundStatus: "NOT_REQUIRED" }), false);
});

test("a printed job refunded afterwards shows its payment as refunded", () => {
  assert.equal(mirrorPaymentStatus({ status: "completed", refundStatus: "REFUNDED", paidAt: new Date() }), "refunded");
  assert.equal(mirrorPaymentStatus({ status: "completed", refundStatus: "NOT_REQUIRED", paidAt: new Date() }), "success");
});

test("refunding a duplicate second payment does not mark the order refunded", () => {
  assert.equal(isForeignPaymentRefund("111", "222"), true);
  assert.equal(isForeignPaymentRefund("111", 111), false);
  assert.equal(isForeignPaymentRefund(null, "222"), false);
  assert.equal(isForeignPaymentRefund("111", undefined), false);
});

test("[source] every admin refund figure reads both ledgers", () => {
  for (const f of ["overview", "analytics"]) {
    const src = read(`src/app/api/admin/${f}/route.ts`);
    assert.match(src, /from \$\{REFUND_LEDGER\} l/, f);
    assert.doesNotMatch(src, /from refunds\b/, f);
  }
  for (const f of ["payments", "refunds", "customers", "reports/export", "jobs/[id]"]) {
    const src = read(`src/app/api/admin/${f}/route.ts`);
    assert.match(src, /refund-ledger/, f);
    assert.doesNotMatch(src, /\.from\(refunds\)/, f);
  }
});

test("[source] a refunded payment still counts as collected revenue (refunds are subtracted separately)", () => {
  for (const f of ["overview", "analytics", "payments", "customers"]) {
    assert.doesNotMatch(read(`src/app/api/admin/${f}/route.ts`), /status\}?='success'\)[^`]*(revenue|okPaise|spend)/, f);
    assert.match(read(`src/app/api/admin/${f}/route.ts`), /in \('success','refunded'\)/, f);
  }
});

test("[source] Cashfree is asked with PrintBar's order id, never the numeric cf_order_id in payments.order_id", () => {
  const src = read("src/lib/refunds.ts") + read("src/lib/jobs.ts");
  assert.doesNotMatch(src, /cf(CreateRefund|GetRefund|GetOrderPayments)\((\{ orderId: )?pay(ment)?\.orderId/);
});
