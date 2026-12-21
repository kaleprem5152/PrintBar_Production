// Scenario G: kiosk PIN verification (POST /api/kiosk/verify-pin) with WRONG PINs. STAGING ONLY.
// Purpose: measure latency and prove the lockouts/limiters answer 4xx (401/403/423/429), never 5xx, under concurrency.
// It never tries to find a valid PIN. A single kiosk limiter allows 10 failures/min, so most responses will be 429 by design.
// Needs a paired, un-revoked kiosk browser session on STAGING: copy its Cookie header into KIOSK_COOKIE.
// Run: BASE_URL=https://staging.example.com KIOSK_COOKIE='name=value' ORDER_ID=PB-2026-00001 VUS=20 k6 run loadtests/G-pin-verify.js
import http from "k6/http";
import { check } from "k6";
import { BASE_URL, JSON_HEADERS, READ_THRESHOLDS, Trend, track, vus } from "./lib/common.js";

if (!__ENV.KIOSK_COOKIE) throw new Error("Set KIOSK_COOKIE (staging kiosk session cookie). Refusing to run.");
const verifyMs = new Trend("pin_verify_ms", true);

export const options = {
  scenarios: { pin: { executor: "constant-vus", vus: vus(), duration: __ENV.HOLD || "1m" } },
  // 4xx is the EXPECTED outcome here; only server errors and slow answers fail the run.
  thresholds: { server_errors_5xx: READ_THRESHOLDS.server_errors_5xx, pin_verify_ms: ["p(95)<800", "p(99)<2000"] },
  summaryTrendStats: ["avg", "min", "med", "p(90)", "p(95)", "p(99)", "max", "count"],
};

export default function () {
  const pin = String(Math.floor(1000 + Math.random() * 9000));
  const body = JSON.stringify(__ENV.ORDER_ID ? { pin, orderId: __ENV.ORDER_ID } : { pin });
  const res = track(http.post(`${BASE_URL}/api/kiosk/verify-pin`, body, { headers: { ...JSON_HEADERS, Cookie: __ENV.KIOSK_COOKIE }, tags: { kind: "pin_verify" } }));
  verifyMs.add(res.timings.duration);
  check(res, { "answered without a server error": (r) => r.status < 500 });
}
