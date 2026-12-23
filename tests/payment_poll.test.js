import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { planPoll } from "../src/lib/payment-poll.ts";
import { customerPayError } from "../src/lib/cashfree-sdk.ts";

const idle = { sinceAttemptMs: null, sinceQrMs: null, pastExpiry: false };

test("before any payment attempt the sheet never makes the server call Cashfree", () => {
  assert.equal(planPoll(idle).gateway, false);
});

test("right after paying, Cashfree is asked about every second, then less and less often", () => {
  const at = (ms) => planPoll({ ...idle, sinceAttemptMs: ms });
  assert.deepEqual(at(0), { delayMs: 1000, gateway: true });
  assert.ok(at(59_999).delayMs < at(60_000).delayMs && at(60_000).delayMs < at(180_000).delayMs);
  assert.ok(at(3_600_000).gateway, "a slow bank is still picked up");
});

test("a QR on screen is watched at the gateway although nothing was tapped; so is an expired session", () => {
  assert.equal(planPoll({ ...idle, sinceQrMs: 0 }).gateway, true);
  assert.equal(planPoll({ ...idle, pastExpiry: true }).gateway, true);
});

test("Cashfree setup errors are not shown to customers, payment errors are", () => {
  assert.equal(customerPayError({ type: "failed_payment_error", message: "Declined" }), "Declined");
  assert.equal(customerPayError({ type: "feature_not_enabled", message: "x" }), null);
  assert.equal(customerPayError({}), null);
});

test("the sheet starts pay() inside the tap: nothing is awaited before it", () => {
  const sheet = readFileSync(new URL("../src/components/print/PaymentSheet.tsx", import.meta.url), "utf8");
  const body = sheet.slice(sheet.indexOf("async function payWithApp"), sheet.indexOf("const started = pay("));
  assert.ok(body.length > 0);
  assert.doesNotMatch(body, /await/);
});

test("the sheet opens complete: a new order carries its quote and Cashfree mode, and the sheet uses them before any status answer", () => {
  const read = (p) => readFileSync(new URL(`../src/${p}`, import.meta.url), "utf8");
  assert.match(read("app/api/orders/route.ts"), /payment: paymentView\(toPublic\(row, false\)\)/);
  assert.match(read("components/print/Workspace.tsx"), /payment: j\.payment/);
  const sheet = read("components/print/PaymentSheet.tsx");
  assert.match(sheet, /\(status \?\? order\.payment\)\?\.gatewayEnv/);
  assert.match(sheet, /\(status \?\? order\.payment\)\?\.quote/);
});
