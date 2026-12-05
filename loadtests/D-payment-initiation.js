// Scenario D: payment initiation (POST /api/payments/create-order). SANDBOX ONLY.
// This never completes a payment; it only asks the app to open a payment session.
// Requirements:
//   - target host passes the guard (staging/local) - production is refused unless LOADTEST_ALLOW_PROD=true
//   - the target's Cashfree config is sandbox (CASHFREE_ENV=sandbox). The script cannot read that
//     from outside, so setup() creates ONE probe order and aborts if the response says env=production.
//   - operator acknowledges with LOADTEST_PAYMENT_ENV=sandbox
// NOTE: with NODE_ENV=production (the Docker image), the app has no simulation mode. Without sandbox
// Cashfree credentials create-order returns 503; with them it calls the real Cashfree sandbox API,
// so this scenario also exercises Cashfree sandbox rate limits (not a PrintBar bug if hit).
// Run: BASE_URL=https://staging.example.com LOADTEST_PAYMENT_ENV=sandbox VUS=30 k6 run loadtests/D-payment-initiation.js
import http from "k6/http";
import exec from "k6/execution";
import { check, sleep } from "k6";
import { BASE_URL, JSON_HEADERS, Counter, Rate, Trend, track, vus } from "./lib/common.js";
import { createOrder, uploadOne } from "./lib/flow.js";

if (__ENV.LOADTEST_PAYMENT_ENV !== "sandbox") {
  throw new Error("Set LOADTEST_PAYMENT_ENV=sandbox to confirm the target uses Cashfree sandbox. Refusing to run.");
}

const file = open("./.files/sample-1mb.pdf", "b");
const initMs = new Trend("payment_init_ms", true);
const initOk = new Rate("payment_init_success_rate");
const gatewayErrors = new Counter("payment_gateway_502_503");

export const options = {
  scenarios: {
    payments: {
      executor: "ramping-vus",
      stages: [
        { duration: "20s", target: vus() },
        { duration: __ENV.HOLD || "90s", target: vus() },
        { duration: "20s", target: 0 },
      ],
    },
  },
  thresholds: {
    payment_init_success_rate: ["rate>0.99"],
    payment_init_ms: ["p(95)<2000", "p(99)<4000"], // includes a call out to the Cashfree sandbox API
    server_errors_5xx: ["count==0"],
  },
  summaryTrendStats: ["avg", "min", "med", "p(90)", "p(95)", "p(99)", "max", "count"],
};

function initPayment(order) {
  return track(http.post(`${BASE_URL}/api/payments/create-order`, JSON.stringify({ orderId: order.orderId, token: order.token }), { headers: JSON_HEADERS, tags: { kind: "payment_init" } }));
}

export function setup() {
  const meta = uploadOne(file, "payment-probe.pdf");
  if (!meta) throw new Error("setup: could not upload the probe file (is the upload API healthy?)");
  const order = createOrder(meta).json();
  const res = initPayment(order);
  const env = res.status === 200 ? res.json("env") : null;
  if (env === "production" && __ENV.LOADTEST_ALLOW_PROD !== "true") {
    throw new Error("ABORT: target Cashfree environment is production. Only sandbox is allowed.");
  }
  return { env };
}

export default function () {
  const meta = uploadOne(file, "payment-load.pdf");
  if (!meta) {
    initOk.add(false);
    return;
  }
  const o = createOrder(meta);
  if (o.status !== 200) {
    initOk.add(false);
    return;
  }
  const order = o.json();
  const res = initPayment(order);
  initMs.add(res.timings.duration);
  if (res.status === 502 || res.status === 503) gatewayErrors.add(1);
  if (res.status === 200 && res.json("env") === "production" && __ENV.LOADTEST_ALLOW_PROD !== "true") {
    exec.test.abort("Cashfree environment is production: aborting load test");
  }
  initOk.add(check(res, { "payment session created": (r) => r.status === 200 && !!r.json("sessionId") }));
  sleep(1);
}
