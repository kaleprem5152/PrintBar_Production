// Scenario H: kiosk/agent job polling (signed GET /api/device/jobs). STAGING ONLY, read-only.
// Run: BASE_URL=https://staging.example.com DEVICE_ID=PB-K01 DEVICE_SECRET=<staging derived secret> VUS=20 k6 run loadtests/H-job-polling.js
// Each request consumes one replay nonce row (cleaned up by the cleanup worker), so this also exercises device_nonces growth.
import http from "k6/http";
import { check, sleep } from "k6";
import { BASE_URL, READ_THRESHOLDS, Rate, Trend, track, vus } from "./lib/common.js";
import { deviceCreds, signedHeaders } from "./lib/device-sign.js";

const creds = deviceCreds();
const pollMs = new Trend("job_poll_ms", true);
const pollOk = new Rate("job_poll_success_rate");

export const options = {
  scenarios: { polling: { executor: "ramping-vus", stages: [{ duration: "20s", target: vus() }, { duration: __ENV.HOLD || "2m", target: vus() }, { duration: "10s", target: 0 }] } },
  thresholds: { ...READ_THRESHOLDS, job_poll_success_rate: ["rate>0.99"] },
  summaryTrendStats: ["avg", "min", "med", "p(90)", "p(95)", "p(99)", "max", "count"],
};

export default function () {
  const path = "/api/device/jobs";
  const res = track(http.get(`${BASE_URL}${path}`, { headers: signedHeaders("GET", path, "", creds), tags: { kind: "job_poll" } }));
  pollMs.add(res.timings.duration);
  pollOk.add(check(res, { "poll 200": (r) => r.status === 200 }));
  sleep(2 + Math.random()); // real agents poll every few seconds
}
