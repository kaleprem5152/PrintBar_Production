// Scenario C: order creation. Each iteration uploads one 1 MB file then POST /api/orders.
// Orders are real rows: run ONLY against staging with a disposable database.
// Run: BASE_URL=https://staging.example.com VUS=50 k6 run loadtests/C-order-creation.js
import { check, sleep } from "k6";
import { Rate, Trend } from "./lib/common.js";
import { createOrder, uploadOne } from "./lib/flow.js";
import { vus } from "./lib/common.js";

const file = open("./.files/sample-1mb.pdf", "b");
const orderMs = new Trend("order_create_ms", true);
const orderOk = new Rate("order_create_success_rate");

export const options = {
  scenarios: {
    orders: {
      executor: "ramping-vus",
      stages: [
        { duration: "30s", target: vus() },
        { duration: __ENV.HOLD || "2m", target: vus() },
        { duration: "20s", target: 0 },
      ],
    },
  },
  thresholds: {
    order_create_success_rate: ["rate>0.99"],
    order_create_ms: ["p(95)<800", "p(99)<2000"],
    server_errors_5xx: ["count==0"],
  },
  summaryTrendStats: ["avg", "min", "med", "p(90)", "p(95)", "p(99)", "max", "count"],
};

export default function () {
  const meta = uploadOne(file, "order-load.pdf");
  if (!meta) {
    orderOk.add(false);
    return;
  }
  const res = createOrder(meta);
  orderMs.add(res.timings.duration);
  const ok = check(res, {
    "order 200": (r) => r.status === 200,
    "has orderId and token": (r) => !!r.json("orderId") && !!r.json("token"),
  });
  orderOk.add(ok);
  sleep(1);
}
