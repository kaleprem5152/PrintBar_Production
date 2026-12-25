/**
 * Print reconciliation rules (pure, no I/O).
 *
 * Used by POST /api/device/jobs/[orderId]?action=reconcile.
 *
 * Situation this covers: the Pi agent flagged an attempt for manual review because it
 * could not confirm the print finished (for example its CUPS monitor timed out), and
 * CUPS job history later proves that the exact same bound CUPS job completed
 * successfully. The attempt and order may then move manual_review -> completed.
 *
 * Every rule here fails closed. Nothing in this module loosens the normal
 * `complete` action, which still only accepts queued/printing attempts.
 *
 * Kept free of imports so tests can load it directly with Node's type stripping.
 */

export const CUPS_SUCCESS_REASON = "job-completed-successfully";

/** Order states a reconcile may start from. */
export const RECONCILABLE_ORDER_STATES = ["requires_manual_review"] as const;

/** Attempt states a reconcile may start from. */
export const RECONCILABLE_ATTEMPT_STATES = ["manual_review"] as const;

/** Order refund states that prove no money has moved or been promised. */
export const RECONCILABLE_REFUND_STATES = ["REFUND_REQUIRES_REVIEW", "NOT_REQUIRED"] as const;

/** Refund rows in these states do not block a reconcile (nothing was paid out). */
export const INERT_LEDGER_REFUND_STATES = ["REFUND_FAILED", "failed"] as const;

export type CupsEvidence = {
  source: string;
  state: string;
  reason: string;
  raw?: string;
};

export type ReconcileInput = {
  request: {
    orderId: string;
    deviceId: string;
    attemptId: string;
    cupsJobId: string;
    printer: string | null;
    pagesPrinted: unknown;
    evidence: unknown;
  };
  order: {
    orderId: string;
    status: string;
    deviceId: string | null;
    refundStatus: string | null;
    refundedAmount: number | null;
  };
  attempt: {
    attemptId: string;
    orderId: string;
    deviceId: string;
    status: string;
    printerName: string;
    cupsJobId: string | null;
  } | null;
  /** Statuses of every refund row for this order, from both refund ledgers. */
  ledgerRefundStatuses: string[];
};

export type ReconcileDecision =
  | { ok: true; evidence: CupsEvidence; pagesPrinted: number }
  | { ok: false; status: 400 | 404 | 409 | 422; error: string };

const fail = (status: 400 | 404 | 409 | 422, error: string): ReconcileDecision => ({ ok: false, status, error });

/** Validate the CUPS evidence object sent by the agent. Only a clean success counts. */
export function parseCupsEvidence(raw: unknown): CupsEvidence | null {
  if (!raw || typeof raw !== "object") return null;
  const e = raw as Record<string, unknown>;
  const source = typeof e.source === "string" ? e.source.trim() : "";
  const state = typeof e.state === "string" ? e.state.trim().toLowerCase() : "";
  const reason = typeof e.reason === "string" ? e.reason.trim().toLowerCase() : "";
  if (!["pycups", "lpstat"].includes(source)) return null;
  if (state !== "completed") return null;
  // The reason list must contain the success keyword and nothing that signals a problem.
  const reasons = reason.split(/[\s,]+/).filter(Boolean);
  if (!reasons.includes(CUPS_SUCCESS_REASON)) return null;
  if (reasons.some((r) => /canceled|cancelled|aborted|with-errors|with-warnings|stopped/.test(r))) return null;
  const rawText = typeof e.raw === "string" ? e.raw.slice(0, 500) : undefined;
  return { source, state, reason: reasons.join(","), raw: rawText };
}

export function evaluateReconcile(input: ReconcileInput): ReconcileDecision {
  const { request, order, attempt } = input;

  if (!request.attemptId) return fail(400, "attemptId is required for reconciliation.");
  if (!request.cupsJobId) return fail(400, "cupsJobId is required for reconciliation.");
  if (!request.printer) return fail(400, "A valid printer is required for reconciliation.");
  if (typeof request.pagesPrinted !== "number" || !Number.isFinite(request.pagesPrinted) || request.pagesPrinted <= 0) {
    return fail(400, "pagesPrinted (> 0) is required for reconciliation.");
  }

  const evidence = parseCupsEvidence(request.evidence);
  if (!evidence) {
    return fail(422, `CUPS evidence must show state 'completed' with reason '${CUPS_SUCCESS_REASON}'.`);
  }

  if (order.orderId !== request.orderId || order.deviceId !== request.deviceId) {
    return fail(404, "Order not found for this device.");
  }

  if (!attempt || attempt.orderId !== request.orderId || attempt.deviceId !== request.deviceId) {
    return fail(404, `Attempt '${request.attemptId}' not found for order '${request.orderId}' on this device.`);
  }

  if (attempt.printerName !== request.printer) {
    return fail(422, `Printer mismatch: attempt recorded '${attempt.printerName}', reconcile reported '${request.printer}'.`);
  }

  if (!attempt.cupsJobId) {
    return fail(422, `Attempt '${attempt.attemptId}' never had a CUPS job bound; it cannot be reconciled.`);
  }

  if (attempt.cupsJobId !== request.cupsJobId) {
    return fail(422, `CUPS job mismatch: attempt bound to '${attempt.cupsJobId}', reconcile reported '${request.cupsJobId}'.`);
  }

  if (!(RECONCILABLE_ATTEMPT_STATES as readonly string[]).includes(attempt.status)) {
    return fail(409, `Attempt '${attempt.attemptId}' is '${attempt.status}'; only manual_review attempts can be reconciled.`);
  }

  if (!(RECONCILABLE_ORDER_STATES as readonly string[]).includes(order.status)) {
    return fail(409, `Order is '${order.status}'; only requires_manual_review orders can be reconciled.`);
  }

  const refundStatus = order.refundStatus ?? "NOT_REQUIRED";
  if (!(RECONCILABLE_REFUND_STATES as readonly string[]).includes(refundStatus)) {
    return fail(409, `Order refund state is '${refundStatus}'; reconcile refused so a refunded order is never marked printed.`);
  }

  if ((order.refundedAmount ?? 0) > 0) {
    return fail(409, "Order already has a refunded amount; reconcile refused.");
  }

  const liveRefunds = input.ledgerRefundStatuses.filter(
    (s) => !(INERT_LEDGER_REFUND_STATES as readonly string[]).includes(s)
  );
  if (liveRefunds.length > 0) {
    return fail(409, `Order has ${liveRefunds.length} refund record(s) (${liveRefunds.join(", ")}); reconcile refused.`);
  }

  return { ok: true, evidence, pagesPrinted: request.pagesPrinted };
}

/** A CUPS job number this old, on an order that is settled, can only come back because CUPS started counting again. */
export const CUPS_NUMBER_REUSE_AFTER_MS = 60 * 60_000;

/**
 * May a new attempt take a CUPS job id that an earlier attempt of the same device still holds?
 *
 * CUPS numbers its jobs from 1 again after the Pi is set up anew, so "PRINTBAR_KYOCERA-37" can be a different print than
 * the "PRINTBAR_KYOCERA-37" of last month. That is only assumed for another, settled order whose attempt began over an
 * hour ago; anything closer is treated as one job claimed twice, and refused.
 */
export function cupsNumberWasReused(
  earlier: { orderId: string; orderIsLive: boolean; startedAt: Date | string | null },
  claiming: { orderId: string; now: Date },
): boolean {
  if (earlier.orderId === claiming.orderId || earlier.orderIsLive || !earlier.startedAt) return false;
  return claiming.now.getTime() - new Date(earlier.startedAt).getTime() > CUPS_NUMBER_REUSE_AFTER_MS;
}
