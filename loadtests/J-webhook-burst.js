// Scenario J: payment webhook burst (POST /api/payments/webhook). STAGING + SANDBOX ONLY.
// Sends Cashfree-style payloads signed with the STAGING webhook secret (base64 HMAC-SHA256 over timestamp + rawBody) for
// order ids that do not exist, so nothing is settled. Expected: signature accepted, then a harmless "unknown order" answer
// (2xx or 4xx), never a 5xx and never a slow queue. A WRONG-signature share checks rejection speed.
// Run: BASE_URL=https://staging.example.com WEBHOOK_SECRET=<staging secret> VUS=50 k6 run loadtests/J-webhook-burst.js
// UNVERIFIED: payload shape and header names (x-webhook-signature / x-webhook-timestamp) must be checked against
// src/app/api/payments/webhook/route.ts and Cashfree's docs on the first staging run.
import http from "k6/http";
import { check } from "k6";
import crypto from "k6/crypto";
import encoding from "k6/encoding";
import { BASE_URL, JSON_HEADERS, Trend, track, vus } from "./lib/common.js";

if (!__ENV.WEBHOOK_SECRET) throw new Error("Set WEBHOOK_SECRET (the STAGING webhook secret). Refusing to run.");
const hookMs = new Trend("webhook_ms", true);

export const options = {
  scenarios: { burst: { executor: "ramping-arrival-rate", startRate: 5, timeUnit: "1s", preAllocatedVUs: vus(), maxVUs: vus() * 2, stages: [{ target: vus() * 2, duration: "15s" }, { target: vus() * 2, duration: __ENV.HOLD || "1m" }, { target: 0, duration: "10s" }] } },
  thresholds: { server_errors_5xx: ["count==0"], webhook_ms: ["p(95)<800", "p(99)<2000"] },
  summaryTrendStats: ["avg", "min", "med", "p(90)", "p(95)", "p(99)", "max", "count"],
};

export default function () {
  const ts = String(Date.now());
  const body = JSON.stringify({
    type: "PAYMENT_SUCCESS_WEBHOOK",
    data: { order: { order_id: `PB-LOADTEST-${__VU}-${__ITER}`, order_amount: 2 }, payment: { cf_payment_id: `lt-${__VU}-${__ITER}`, payment_status: "SUCCESS", payment_amount: 2 } },
  });
  const good = __ITER % 5 !== 0; // 20% deliberately mis-signed
  const sig = good ? encoding.b64encode(crypto.hmac("sha256", __ENV.WEBHOOK_SECRET, ts + body, "binary")) : "AAAA";
  const res = track(http.post(`${BASE_URL}/api/payments/webhook`, body, { headers: { ...JSON_HEADERS, "x-webhook-timestamp": ts, "x-webhook-signature": sig }, tags: { kind: "webhook", signed: String(good) } }));
  hookMs.add(res.timings.duration);
  check(res, { "no server error": (r) => r.status < 500 });
}
