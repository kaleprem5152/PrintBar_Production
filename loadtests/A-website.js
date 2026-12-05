// Scenario A: public website, 100 virtual users browsing.
// Run: BASE_URL=https://staging.example.com k6 run loadtests/A-website.js
import http from "k6/http";
import { check, sleep } from "k6";
import { BASE_URL, READ_THRESHOLDS, track, vus } from "./lib/common.js";

export const options = {
  stages: [
    { duration: "30s", target: vus() },
    { duration: __ENV.HOLD || "3m", target: vus() },
    { duration: "20s", target: 0 },
  ],
  thresholds: {
    ...READ_THRESHOLDS,
    "http_req_duration{kind:page}": ["p(95)<800", "p(99)<2000"],
    "http_req_duration{kind:api}": ["p(95)<800", "p(99)<2000"],
  },
  summaryTrendStats: ["avg", "min", "med", "p(90)", "p(95)", "p(99)", "max", "count"],
};

export default function () {
  const home = track(http.get(`${BASE_URL}/`, { tags: { kind: "page" } }));
  check(home, { "home 200": (r) => r.status === 200, "home has CTA": (r) => String(r.body).includes("Start Printing") });
  sleep(1 + Math.random() * 2);
  check(track(http.get(`${BASE_URL}/print`, { tags: { kind: "page" } })), { "print 200": (r) => r.status === 200 });
  sleep(1);
  check(track(http.get(`${BASE_URL}/api/health`, { tags: { kind: "api" } })), { "health 200": (r) => r.status === 200 });
  check(track(http.get(`${BASE_URL}/api/ready`, { tags: { kind: "api" } })), { "ready 200": (r) => r.status === 200 });
  sleep(1 + Math.random() * 3);
}
