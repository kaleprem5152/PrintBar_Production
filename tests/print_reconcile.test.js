// Tests the real reconcile rules module used by
// POST /api/device/jobs/[orderId]?action=reconcile (incident PB-2026-00045).
// Imports production code directly; needs Node's TypeScript type stripping
// (default on Node >= 23.6, or --experimental-strip-types on Node 22.6+).
import test from "node:test";
import assert from "node:assert/strict";
import { cupsNumberWasReused, evaluateReconcile, parseCupsEvidence } from "../src/lib/server/print-reconcile.ts";

const GOOD_EVIDENCE = { source: "lpstat", state: "completed", reason: "job-completed-successfully", raw: "PRINTBAR_KYOCERA-38 ..." };

function input(overrides = {}) {
  const base = {
    request: {
      orderId: "PB-2026-00045",
      deviceId: "PB-K01",
      attemptId: "ATT-DB11DB6651DEC2C7",
      cupsJobId: "PRINTBAR_KYOCERA-38",
      printer: "kyocera_pa3500x",
      pagesPrinted: 1,
      evidence: GOOD_EVIDENCE,
    },
    order: {
      orderId: "PB-2026-00045",
      status: "requires_manual_review",
      deviceId: "PB-K01",
      refundStatus: "REFUND_REQUIRES_REVIEW",
      refundedAmount: 0,
    },
    attempt: {
      attemptId: "ATT-DB11DB6651DEC2C7",
      orderId: "PB-2026-00045",
      deviceId: "PB-K01",
      status: "manual_review",
      printerName: "kyocera_pa3500x",
      cupsJobId: "PRINTBAR_KYOCERA-38",
    },
    ledgerRefundStatuses: [],
  };
  return {
    request: { ...base.request, ...(overrides.request ?? {}) },
    order: { ...base.order, ...(overrides.order ?? {}) },
    attempt: overrides.attempt === null ? null : { ...base.attempt, ...(overrides.attempt ?? {}) },
    ledgerRefundStatuses: overrides.ledgerRefundStatuses ?? base.ledgerRefundStatuses,
  };
}

test("incident state is reconcilable", () => {
  const d = evaluateReconcile(input());
  assert.equal(d.ok, true);
  assert.equal(d.pagesPrinted, 1);
  assert.equal(d.evidence.reason, "job-completed-successfully");
});

test("evidence must be a clean CUPS success", () => {
  assert.equal(parseCupsEvidence(GOOD_EVIDENCE)?.state, "completed");
  assert.equal(parseCupsEvidence({ ...GOOD_EVIDENCE, state: "processing" }), null);
  assert.equal(parseCupsEvidence({ ...GOOD_EVIDENCE, reason: "job-canceled-by-user" }), null);
  assert.equal(parseCupsEvidence({ ...GOOD_EVIDENCE, reason: "job-completed-with-errors" }), null);
  assert.equal(parseCupsEvidence({ ...GOOD_EVIDENCE, reason: "job-completed-successfully,job-completed-with-warnings" }), null);
  assert.equal(parseCupsEvidence({ ...GOOD_EVIDENCE, source: "guess" }), null);
  assert.equal(parseCupsEvidence(null), null);
  const d = evaluateReconcile(input({ request: { evidence: { ...GOOD_EVIDENCE, reason: "" } } }));
  assert.equal(d.ok, false);
  assert.equal(d.status, 422);
});

test("attempt ownership, printer and CUPS job binding are enforced", () => {
  assert.equal(evaluateReconcile(input({ attempt: null })).status, 404);
  assert.equal(evaluateReconcile(input({ attempt: { orderId: "PB-2026-00046" } })).status, 404);
  assert.equal(evaluateReconcile(input({ attempt: { deviceId: "PB-K02" } })).status, 404);
  assert.equal(evaluateReconcile(input({ order: { deviceId: "PB-K02" } })).status, 404);
  assert.equal(evaluateReconcile(input({ request: { printer: "canon_gx6170" } })).status, 422);
  assert.equal(evaluateReconcile(input({ attempt: { cupsJobId: null } })).status, 422);
  assert.equal(evaluateReconcile(input({ request: { cupsJobId: "PRINTBAR_KYOCERA-39" } })).status, 422);
});

test("only manual_review attempts on requires_manual_review orders", () => {
  for (const status of ["queued", "printing", "completed", "partial", "failed", "superseded"]) {
    assert.equal(evaluateReconcile(input({ attempt: { status } })).status, 409, `attempt ${status}`);
  }
  for (const status of ["completed", "failed", "refund_pending", "printing", "paid", "pin_accepted"]) {
    assert.equal(evaluateReconcile(input({ order: { status } })).status, 409, `order ${status}`);
  }
});

test("any refund blocks a reconcile", () => {
  assert.equal(evaluateReconcile(input({ order: { refundStatus: "REFUND_REQUESTED" } })).status, 409);
  assert.equal(evaluateReconcile(input({ order: { refundStatus: "REFUNDED" } })).status, 409);
  assert.equal(evaluateReconcile(input({ order: { refundedAmount: 5 } })).status, 409);
  assert.equal(evaluateReconcile(input({ ledgerRefundStatuses: ["REFUND_PROCESSING"] })).status, 409);
  assert.equal(evaluateReconcile(input({ ledgerRefundStatuses: ["requested"] })).status, 409);
  assert.equal(evaluateReconcile(input({ ledgerRefundStatuses: ["success"] })).status, 409);
  // Failed refund attempts paid nothing out and do not block.
  assert.equal(evaluateReconcile(input({ ledgerRefundStatuses: ["REFUND_FAILED", "failed"] })).ok, true);
});

test("request fields are required", () => {
  assert.equal(evaluateReconcile(input({ request: { attemptId: "" } })).status, 400);
  assert.equal(evaluateReconcile(input({ request: { cupsJobId: "" } })).status, 400);
  assert.equal(evaluateReconcile(input({ request: { printer: null } })).status, 400);
  assert.equal(evaluateReconcile(input({ request: { pagesPrinted: 0 } })).status, 400);
  assert.equal(evaluateReconcile(input({ request: { pagesPrinted: "1" } })).status, 400);
});

test("a CUPS job number is given up only by an old, settled, different order", () => {
  const now = new Date("2026-12-26T02:26:12Z");
  const earlier = { orderId: "PB-OLD", orderIsLive: false, startedAt: new Date("2026-12-20T10:00:00Z") };
  const claiming = { orderId: "PB-NEW", now };
  assert.equal(cupsNumberWasReused(earlier, claiming), true);
  assert.equal(cupsNumberWasReused({ ...earlier, orderId: "PB-NEW" }, claiming), false);
  assert.equal(cupsNumberWasReused({ ...earlier, orderIsLive: true }, claiming), false);
  assert.equal(cupsNumberWasReused({ ...earlier, startedAt: new Date("2026-12-26T01:40:00Z") }, claiming), false);
  assert.equal(cupsNumberWasReused({ ...earlier, startedAt: null }, claiming), false);
});
