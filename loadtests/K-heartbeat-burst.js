// Scenario K: heartbeat burst (signed POST /api/device/heartbeat), e.g. many kiosks reconnecting after an outage.
// STAGING ONLY. Writes the device row and printer_status_history. Use a disposable staging device.
// Run: BASE_URL=https://staging.example.com DEVICE_ID=PB-K01 DEVICE_SECRET=<staging derived secret> VUS=50 k6 run loadtests/K-heartbeat-burst.js
import http from "k6/http";
import { check } from "k6";
import { BASE_URL, READ_THRESHOLDS, Rate, Trend, track, vus } from "./lib/common.js";
import { deviceCreds, signedHeaders } from "./lib/device-sign.js";

const creds = deviceCreds();
const hbMs = new Trend("heartbeat_ms", true);
const hbOk = new Rate("heartbeat_success_rate");

export const options = {
  scenarios: { burst: { executor: "ramping-arrival-rate", startRate: 1, timeUnit: "1s", preAllocatedVUs: vus(), maxVUs: vus() * 2, stages: [{ target: vus(), duration: "10s" }, { target: vus(), duration: __ENV.HOLD || "1m" }, { target: 0, duration: "10s" }] } },
  thresholds: { ...READ_THRESHOLDS, heartbeat_success_rate: ["rate>0.99"] },
  summaryTrendStats: ["avg", "min", "med", "p(90)", "p(95)", "p(99)", "max", "count"],
};

export default function () {
  const path = "/api/device/heartbeat";
  const body = JSON.stringify({ kyoceraReady: true, canonReady: true, paperReady: true, kyoceraStatus: "idle", canonStatus: "idle", agentVersion: "loadtest", cupsReachable: true, thermal: { cpuTempC: 52.5, fanState: "off" } });
  const res = track(http.post(`${BASE_URL}${path}`, body, { headers: signedHeaders("POST", path, body, creds), tags: { kind: "heartbeat" } }));
  hbMs.add(res.timings.duration);
  hbOk.add(check(res, { "heartbeat 200": (r) => r.status === 200 }));
}
