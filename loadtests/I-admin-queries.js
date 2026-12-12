// Scenario I: admin dashboard queries (authenticated GETs). STAGING ONLY, read-only.
// Covers the heavy aggregates (/api/admin/stats runs one grouped SQL query over orders) plus overview/orders lists.
// Needs an admin session cookie from STAGING (log in once in a browser, copy the Cookie header into ADMIN_COOKIE).
// Run: BASE_URL=https://staging.example.com ADMIN_COOKIE='name=value' VUS=10 k6 run loadtests/I-admin-queries.js
import http from "k6/http";
import { check, sleep } from "k6";
import { BASE_URL, READ_THRESHOLDS, Trend, track, vus } from "./lib/common.js";

if (!__ENV.ADMIN_COOKIE) throw new Error("Set ADMIN_COOKIE (staging admin session cookie). Refusing to run.");
const adminMs = new Trend("admin_query_ms", true);
const PATHS = ["/api/admin/stats", "/api/admin/overview", "/api/admin/orders", "/api/admin/jobs", "/api/admin/kiosks", "/api/admin/pricing"];

export const options = {
  scenarios: { admin: { executor: "constant-vus", vus: vus(), duration: __ENV.HOLD || "1m" } },
  // Admin pages are not customer-facing: looser latency bound than the public read thresholds.
  thresholds: { http_req_failed: ["rate<0.01"], server_errors_5xx: ["count==0"], admin_query_ms: ["p(95)<1500", "p(99)<3000"] },
  summaryTrendStats: ["avg", "min", "med", "p(90)", "p(95)", "p(99)", "max", "count"],
};

export default function () {
  const path = PATHS[Math.floor(Math.random() * PATHS.length)];
  const res = track(http.get(`${BASE_URL}${path}`, { headers: { Cookie: __ENV.ADMIN_COOKIE }, tags: { kind: "admin", path } }));
  adminMs.add(res.timings.duration);
  check(res, { "admin 200": (r) => r.status === 200 });
  sleep(1);
}
void READ_THRESHOLDS;
