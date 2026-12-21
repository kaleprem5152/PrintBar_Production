import { Counter, Rate, Trend } from "k6/metrics";
import { checkTarget } from "./guard.js";

// Evaluated in the k6 init context: a refused target aborts the run before any request is sent.
export const BASE_URL = checkTarget(__ENV);

export const JSON_HEADERS = { "Content-Type": "application/json" };

export const rateLimited = new Counter("rate_limited_429"); // expected under single-IP load; reported separately
export const serverErrors = new Counter("server_errors_5xx");

/** Threshold values come from loadtests/THRESHOLDS.md. Keep the two in sync. */
export const READ_THRESHOLDS = {
  http_req_failed: ["rate<0.01"],
  http_req_duration: ["p(95)<800", "p(99)<2000"],
  server_errors_5xx: ["count==0"],
};

export function track(res) {
  if (res.status === 429) rateLimited.add(1);
  if (res.status >= 500) serverErrors.add(1);
  return res;
}

export function vus() {
  return Number(__ENV.VUS || 100);
}

export { Counter, Rate, Trend };
