// Scenario E: order status polling (GET /api/orders/{id}?k=token), as the phone does while waiting.
// setup() creates a small pool of orders; every VU then polls one of them every 2-3 s.
// A pending_payment order with a Cashfree id triggers an outbound verify call in the route; these
// orders have none, so this measures the DB read path only.
// Run: BASE_URL=https://staging.example.com VUS=100 POOL=10 k6 run loadtests/E-order-status-polling.js
import http from "k6/http";
import { check, sleep } from "k6";
import { BASE_URL, READ_THRESHOLDS, track, vus } from "./lib/common.js";
import { createOrder, uploadOne } from "./lib/flow.js";

const file = open("./.files/sample-1mb.pdf", "b");

export const options = {
  scenarios: {
    polling: {
      executor: "ramping-vus",
      stages: [
        { duration: "30s", target: vus() },
        { duration: __ENV.HOLD || "3m", target: vus() },
        { duration: "20s", target: 0 },
      ],
    },
  },
  thresholds: { ...READ_THRESHOLDS, "http_req_duration{kind:status}": ["p(95)<800", "p(99)<2000"] },
  summaryTrendStats: ["avg", "min", "med", "p(90)", "p(95)", "p(99)", "max", "count"],
};

export function setup() {
  const pool = [];
  const want = Number(__ENV.POOL || 10);
  for (let i = 0; i < want * 3 && pool.length < want; i++) {
    const meta = uploadOne(file, "poll-pool.pdf");
    if (!meta) continue;
    const r = createOrder(meta);
    if (r.status === 200) pool.push({ orderId: r.json("orderId"), token: r.json("token") });
  }
  if (pool.length === 0) throw new Error("setup: could not create any order to poll");
  return { pool };
}

export default function (data) {
  const o = data.pool[Math.floor(Math.random() * data.pool.length)];
  const res = track(http.get(`${BASE_URL}/api/orders/${o.orderId}?k=${o.token}`, { tags: { kind: "status" } }));
  check(res, { "status 200": (r) => r.status === 200, "has status": (r) => !!r.json("status") });
  sleep(2 + Math.random());
}
