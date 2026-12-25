/**
 * Order state machine core (pure, no framework / DB imports).
 *
 * ONE place defines which order status may follow which, how a transition is
 * applied (compare-and-set on the current status, audited, idempotent) and how
 * stuck orders are recovered. The DB wiring lives in orders.ts
 * (`transitionOrder`, `sweepStuckOrders`); tests drive this module through an
 * injected store (tests/state_machine_core.test.js), like cleanup.ts.
 *
 * Logical lifecycle -> existing `order_status` enum values (no state renamed):
 *   uploading / uploaded            -> uploads table (+ orders.created)
 *   awaiting payment                -> created | pending_payment
 *   payment pending                 -> payment_pending (payment_failed stays payable)
 *   paid                            -> paid
 *   queued                          -> pin_accepted -> queued
 *   claimed                         -> claimed (device took the job)
 *   printing                        -> processing -> printing | fallback_pending -> fallback_printing
 *   partially completed             -> refund_pending | requires_manual_review (never `completed`)
 *   completed                       -> completed
 *   failed                          -> failed
 *   manual review                   -> requires_manual_review
 *   refund pending / refunded       -> refund_pending / refunded
 *   cancelled / expired             -> cancelled (expired unpaid) | requires_manual_review (expired paid)
 */

export const ORDER_STATUSES = [
  "created",
  "pending_payment",
  "payment_pending",
  "payment_failed",
  "paid",
  "pin_accepted",
  "queued",
  "claimed",
  "processing",
  "printing",
  "fallback_pending",
  "fallback_printing",
  "completed",
  "failed",
  "cancelled",
  "refund_pending",
  "refunded",
  "requires_manual_review",
] as const;

export type OrderStatus = (typeof ORDER_STATUSES)[number];

/**
 * from -> allowed next statuses. This table is ENFORCED by `runTransition`.
 * Self transitions (printing -> printing) are listed in SELF_TRANSITION_STATUSES, not here.
 */
export const ALLOWED_TRANSITIONS: Record<OrderStatus, readonly OrderStatus[]> = {
  created: ["pending_payment", "payment_pending", "payment_failed", "paid", "cancelled"],
  pending_payment: ["payment_pending", "payment_failed", "paid", "cancelled"],
  payment_pending: ["pending_payment", "payment_failed", "paid", "cancelled"],
  payment_failed: ["pending_payment", "payment_pending", "paid", "cancelled"],
  paid: ["pin_accepted", "queued", "cancelled", "refund_pending", "requires_manual_review"],
  pin_accepted: ["queued", "cancelled", "refund_pending", "requires_manual_review", "failed"],
  queued: [
    "claimed",
    "processing",
    "printing",
    "fallback_pending",
    "fallback_printing",
    "completed", // only reachable through `complete`, which already requires a bound CUPS job + verified pages
    "failed",
    "cancelled",
    "refund_pending",
    "requires_manual_review",
  ],
  claimed: ["processing", "printing", "fallback_pending", "fallback_printing", "completed", "failed", "refund_pending", "requires_manual_review"],
  processing: [
    "printing",
    "fallback_pending",
    "fallback_printing",
    "completed",
    "failed",
    "refund_pending",
    "requires_manual_review",
  ],
  printing: ["completed", "fallback_pending", "failed", "refund_pending", "requires_manual_review"],
  fallback_pending: ["fallback_printing", "completed", "failed", "refund_pending", "requires_manual_review"],
  fallback_printing: ["completed", "failed", "refund_pending", "requires_manual_review"],
  completed: [],
  failed: ["refund_pending", "requires_manual_review", "cancelled"],
  cancelled: ["refund_pending"],
  refund_pending: ["refunded", "failed", "cancelled", "requires_manual_review"],
  refunded: [],
  requires_manual_review: ["completed", "refund_pending", "failed", "cancelled", "refunded"],
};

/** Statuses where re-applying the same status with new field values is legitimate (progress updates). */
export const SELF_TRANSITION_STATUSES: readonly OrderStatus[] = ["processing", "printing", "fallback_printing"];

/**
 * Statuses that hold the order's PIN. ONE semantic: `failed` does NOT hold a PIN (a failed print is dead, the sweeper
 * releases the PIN of every terminal/parked status, see PIN_RELEASE_STATUSES). Entering any status outside this set
 * NULLs pin/pin_hash in the same UPDATE.
 * The partial unique index orders_active_pin_uidx (drizzle/manual/payments-001-active-pin-unique.sql and drizzle/0003)
 * lists a status predicate; it may be a SUPERSET of this set (extra statuses only make it stricter, and failed rows
 * carry no PIN anyway) but must never miss one of these. Dropping 'failed' from the predicate is optional.
 */
export const ACTIVE_PIN_STATUSES: readonly OrderStatus[] = [
  "paid",
  "pin_accepted",
  "queued",
  "claimed",
  "processing",
  "printing",
  "fallback_pending",
  "fallback_printing",
];

/** Statuses in which a print may still be started or in flight on a device (order is "live"). */
export const LIVE_PRINT_STATUSES: readonly OrderStatus[] = [
  "queued",
  "claimed",
  "processing",
  "printing",
  "fallback_pending",
  "fallback_printing",
];

/** Statuses an admin may cancel from (nothing printed yet and nothing in flight on a device). */
export const ADMIN_CANCELLABLE_STATUSES: readonly OrderStatus[] = [
  "created",
  "pending_payment",
  "payment_pending",
  "payment_failed",
  "paid",
  "pin_accepted",
  "queued",
];

/** Statuses the admin-set family owns: the mirror must never be overwritten away from these by a stale sync. */
export const ADMIN_MIRROR_TERMINAL = ["cancelled", "refund_pending", "refunded"] as const;

export function isOrderStatus(s: unknown): s is OrderStatus {
  return typeof s === "string" && (ORDER_STATUSES as readonly string[]).includes(s);
}

export function isValidTransition(from: string, to: string): boolean {
  if (!isOrderStatus(from) || !isOrderStatus(to)) return false;
  if (from === to) return SELF_TRANSITION_STATUSES.includes(from);
  return ALLOWED_TRANSITIONS[from].includes(to);
}

/** Every status from which `to` may be entered. */
export function allowedSourcesFor(to: string): OrderStatus[] {
  if (!isOrderStatus(to)) return [];
  return ORDER_STATUSES.filter((s) => isValidTransition(s, to));
}

export function holdsPin(status: string): boolean {
  return (ACTIVE_PIN_STATUSES as readonly string[]).includes(status);
}

/* ───────────────────────── mirror (print_jobs / payments) mapping ───────────────────────── */

/** Admin mirror job status for an order status. The mirror is a PROJECTION of the orders ledger. */
export function mirrorJobStatus(status: string): string {
  switch (status) {
    case "completed":
      return "completed";
    case "failed":
    case "payment_failed":
    case "requires_manual_review":
      return "failed";
    case "cancelled":
      return "cancelled";
    case "refund_pending":
      return "refund_pending";
    case "refunded":
      return "refunded";
    case "printing":
    case "fallback_printing":
      return "printing";
    case "claimed":
    case "processing":
      return "processing";
    case "paid":
    case "pin_accepted":
    case "queued":
    case "fallback_pending":
      return "queued";
    case "pending_payment":
    case "payment_pending":
      return "awaiting_payment";
    default:
      return "created";
  }
}

/**
 * Admin job status including the refund outcome. A partial refund that is finished, or a refund that failed, is no longer
 * "Refund pending": the first is a partly printed (or failed) job, the second is a failed job that still needs an operator.
 */
export function mirrorRefundAwareStatus(o: { status: string; refundStatus?: string | null; pagesPrinted?: number | null }): string {
  const base = mirrorJobStatus(o.status);
  if (!refundSettled(o)) return base;
  return (o.pagesPrinted ?? 0) > 0 ? "partially_completed" : "failed";
}

/** True when a partial/failed refund has ended, so the mirror may leave `refund_pending`. */
export function refundSettled(o: { status: string; refundStatus?: string | null }): boolean {
  return (
    (o.status === "failed" && ["PARTIALLY_REFUNDED", "REFUND_FAILED"].includes(o.refundStatus ?? "")) ||
    (o.status === "refund_pending" && o.refundStatus === "REFUND_FAILED")
  );
}

export function mirrorPaymentStatus(o: { status: string; paidAt?: Date | null; cashfreePaymentId?: string | null; refundStatus?: string | null }): string {
  // A printed job refunded afterwards stays `completed`; the money side still says refunded.
  if (o.status === "refunded" || o.refundStatus === "REFUNDED") return "refunded";
  if (o.status === "payment_failed") return "failed";
  const wasPaid =
    !!o.paidAt ||
    ["paid", "pin_accepted", "queued", "claimed", "processing", "printing", "fallback_pending", "fallback_printing", "completed", "refund_pending", "requires_manual_review"].includes(o.status);
  return wasPaid ? "success" : "pending";
}

/**
 * Non-secret customer reference for the admin mirror. The order token is a bearer secret (it
 * reveals the PIN of a paid order), so it must never be copied into admin-visible tables.
 * SQL equivalent (backfill): 'C-' || substr(encode(sha256(convert_to(token,'UTF8')),'hex'),1,12)
 */
export function customerRefFor(token: string | null | undefined, orderId: string, sha256Hex: (v: string) => string): string {
  if (!token) return orderId;
  return `C-${sha256Hex(token).slice(0, 12)}`;
}

/* ───────────────────────── paper / sheets ───────────────────────── */

/** Same formula as the pricing engine (calculatePhysicalSheets): duplex halves the sheet count. */
export function sheetsForPages(pages: number, pagesPerSheet: number, sides: string): number {
  if (!Number.isFinite(pages) || pages <= 0) return 0;
  const n = Math.max(1, Math.floor(pagesPerSheet || 1));
  const factor = sides === "double" ? n * 2 : n;
  return Math.ceil(pages / factor);
}

/* ───────────────────────── print attempt evidence ───────────────────────── */

export type AttemptEvidence = {
  status: string;
  cupsJobId: string | null;
  pagesConfirmed: number | null;
  sheetsConfirmed?: number | null;
};

/**
 * True only when we can PROVE the attempt never put anything on paper: nothing was handed to CUPS
 * (no bound job id) and no page was confirmed, and it is still queued or already closed without output.
 * Anything else may have printed and must go to a human (requires_manual_review), never to a reprint.
 */
export function attemptProvablyUnstarted(a: AttemptEvidence): boolean {
  if (a.cupsJobId) return false;
  if ((a.pagesConfirmed ?? 0) > 0 || (a.sheetsConfirmed ?? 0) > 0) return false;
  return ["queued", "failed", "superseded"].includes(a.status);
}

/**
 * Server-side guard for the device `fail` action (R12). The agent's `manualReview` flag is only a hint: when ANY
 * attempt of the order has a bound CUPS job or confirmed pages (or the agent itself reports printed pages) paper may
 * have come out, so the failure must go to a human (requires_manual_review), never to `failed` + automatic refund.
 * Open attempts (queued/printing) are judged as they would be closed by this failure; completed/partial attempts are
 * verified output handled by the partial-refund path and are ignored here.
 */
export function failNeedsManualReview(attempts: AttemptEvidence[], reportedPages: number): boolean {
  if (reportedPages > 0) return true;
  return attempts.some(
    (a) =>
      a.status !== "completed" &&
      a.status !== "partial" &&
      !attemptProvablyUnstarted({ ...a, status: a.status === "queued" || a.status === "printing" ? "failed" : a.status }),
  );
}

/** Canon fallback is only safe when the Canon can actually take the job right now. */
export function canonFallbackBlocker(
  device: { isActive?: boolean | null; canonReady?: boolean | null; canonPaper?: number | null; maintenanceMode?: boolean | null; revokedAt?: Date | null } | null,
  canonPrinters: { enabled?: boolean | null; paused?: boolean | null; paperRemaining?: number | null }[],
): string | null {
  if (!device) return "device_not_found";
  if (device.isActive === false || device.revokedAt) return "device_inactive";
  if (device.maintenanceMode) return "maintenance_mode";
  if (device.canonReady === false) return "canon_not_ready";
  if ((device.canonPaper ?? 0) <= 0) return "canon_out_of_paper";
  if (canonPrinters.length > 0 && canonPrinters.every((p) => p.enabled === false || p.paused === true)) return "canon_paused_or_disabled";
  if (canonPrinters.some((p) => p.paperRemaining != null && p.paperRemaining <= 0) && canonPrinters.length === 1) return "canon_out_of_paper";
  return null;
}

/* ───────────────────────── central transition ───────────────────────── */

export type OrderSnapshot = {
  orderId: string;
  status: string;
  pin?: string | null;
  deviceId?: string | null;
  expiresAt?: Date | null;
  updatedAt?: Date | null;
  printClaimedAt?: Date | null;
  printStartedAt?: Date | null;
  cupsJobId?: string | null;
  pagesPrinted?: number | null;
  refundStatus?: string | null;
  [k: string]: unknown;
};

export type TransitionAudit = {
  orderId: string;
  actor: string;
  from: string;
  to: string;
  reason: string | null;
  noop: boolean;
  details?: Record<string, unknown>;
};

/** Persistence port. Implemented on drizzle in orders.ts and by an in-memory fake in tests. */
export interface TransitionStore<O extends OrderSnapshot = OrderSnapshot> {
  /** SELECT ... FOR UPDATE by public order id. */
  lock(orderId: string): Promise<O | null>;
  /** UPDATE ... SET patch WHERE order_id = ? AND status IN (fromStatuses) RETURNING *  (null = lost the race). */
  cas(orderId: string, fromStatuses: readonly string[], patch: Record<string, unknown>, guard?: { updatedAt: Date | null }): Promise<O | null>;
  audit(event: TransitionAudit): Promise<void>;
}

export type TransitionRequest = {
  orderId: string;
  to: OrderStatus;
  /** Optional narrowing: the caller only accepts these current statuses (must still be valid transitions). */
  from?: readonly string[];
  actor: string;
  reason?: string | null;
  /** Extra columns to write atomically with the status (drizzle property names). */
  set?: Record<string, unknown>;
  /** Keep the PIN even though `to` normally releases it (not used by current callers). */
  keepPin?: boolean;
  details?: Record<string, unknown>;
  now?: Date;
  /**
   * Optimistic guard: only apply while updated_at still equals this value (the caller decided from that snapshot of
   * the row). Mismatch -> `stale`. Omit to guard on status only.
   */
  expectUpdatedAt?: Date | null;
};

export type TransitionResult<O extends OrderSnapshot = OrderSnapshot> =
  | { ok: true; order: O; from: string; noop: boolean }
  | { ok: false; code: "not_found" | "invalid_transition" | "stale"; current?: string; message: string };

/**
 * Audit payload for the atomic settlement (payable -> paid + PIN issued). settleOnce keeps its single guarded
 * UPDATE (it cannot go through runTransition without changing the PIN-issuing CAS), so it writes THIS row in the
 * same transaction, once per actual transition and never on the no-op path. Same `kind: "order_transition"`
 * shape as TransitionAudit so the admin timeline treats both alike. The PIN itself is never logged.
 */
export function settlementAudit(p: { orderId: string; from: string; source: string; paymentId?: string | null }): TransitionAudit {
  return {
    orderId: p.orderId,
    actor: "system:payment",
    from: p.from,
    to: "paid",
    reason: "payment_settled",
    noop: false,
    details: { source: p.source, pinIssued: true, ...(p.paymentId ? { paymentId: p.paymentId } : {}) },
  };
}

export async function runTransition<O extends OrderSnapshot>(
  store: TransitionStore<O>,
  req: TransitionRequest,
): Promise<TransitionResult<O>> {
  if (!isOrderStatus(req.to)) {
    return { ok: false, code: "invalid_transition", message: `Unknown target status '${String(req.to)}'` };
  }
  const cur = await store.lock(req.orderId);
  if (!cur) return { ok: false, code: "not_found", message: `Order ${req.orderId} not found` };
  const from = cur.status;

  // Idempotent: asking for the status the order already has is a no-op (never re-applies `set`).
  if (from === req.to && !SELF_TRANSITION_STATUSES.includes(req.to)) {
    await store.audit({ orderId: req.orderId, actor: req.actor, from, to: req.to, reason: req.reason ?? null, noop: true, details: req.details });
    return { ok: true, order: cur, from, noop: true };
  }
  if (req.from && !req.from.includes(from)) {
    return { ok: false, code: "invalid_transition", current: from, message: `Order is '${from}', expected one of: ${req.from.join(", ")}` };
  }
  if (!isValidTransition(from, req.to)) {
    return { ok: false, code: "invalid_transition", current: from, message: `Transition ${from} -> ${req.to} is not allowed` };
  }

  const now = req.now ?? new Date();
  const patch: Record<string, unknown> = { ...(req.set ?? {}), status: req.to, updatedAt: now };
  if (!req.keepPin && !holdsPin(req.to)) {
    patch.pin = null;
    patch.pinHash = null;
  }
  const guard = req.expectUpdatedAt !== undefined ? { updatedAt: req.expectUpdatedAt } : undefined;
  if (guard && (cur.updatedAt ? new Date(cur.updatedAt).getTime() : null) !== (guard.updatedAt ? new Date(guard.updatedAt).getTime() : null)) {
    return { ok: false, code: "stale", current: from, message: `Order ${req.orderId} was updated after the caller's snapshot` };
  }
  const updated = await store.cas(req.orderId, [from], patch, guard);
  if (!updated) {
    return { ok: false, code: "stale", current: from, message: `Order ${req.orderId} changed concurrently (was '${from}')` };
  }
  await store.audit({ orderId: req.orderId, actor: req.actor, from, to: req.to, reason: req.reason ?? null, noop: false, details: req.details });
  return { ok: true, order: updated, from, noop: false };
}

/* ───────────────────────── stuck-order sweep ───────────────────────── */

export type SweepPolicy = {
  /** pin_accepted / queued / claimed with no progress for this long -> stuck (nothing proven printed). */
  unstartedLeaseMs: number;
  /** processing (download + imposition + submit) with no progress. */
  processingLeaseMs: number;
  /** printing / fallback_* with no progress event (each progress event renews the lease via updated_at). */
  printingLeaseMs: number;
  /**
   * Where a paid order that was never collected, or provably never started, goes. Default is a human decision:
   * `requires_manual_review`. `refund_pending` only when the operator opts in AND a refund worker handles it.
   */
  uncollectedTo: "requires_manual_review" | "refund_pending";
  /** Page size of one candidate query. Total work per run is bounded by maxPerRun * maxPages. */
  maxPerRun: number;
  /** Max candidate pages per run (safety valve; the next run continues where this one stopped). */
  maxPages: number;
  /** How long one sweep run owns the cross-process sweep lease (it is released when the run ends). */
  leaseMs: number;
};

export const DEFAULT_SWEEP_POLICY: SweepPolicy = {
  unstartedLeaseMs: 15 * 60_000,
  processingLeaseMs: 30 * 60_000,
  printingLeaseMs: 30 * 60_000,
  uncollectedTo: "requires_manual_review",
  maxPerRun: 100,
  maxPages: 10,
  leaseMs: 5 * 60_000,
};

export type SweepCandidate = OrderSnapshot & {
  status: string;
  expiresAt?: Date | null;
  updatedAt?: Date | null;
  cupsJobId?: string | null;
  pagesPrinted?: number | null;
};

export type SweepDecision =
  | { action: "none" }
  | { action: "release_pin"; reason: string }
  | { action: "transition"; to: "requires_manual_review" | "refund_pending"; reason: string; flagAttempts: boolean };

/** Settled / parked statuses that must never hold a PIN (the sweeper releases a PIN found on any of them). */
export const PIN_RELEASE_STATUSES: readonly string[] = ["completed", "refunded", "cancelled", "refund_pending", "requires_manual_review", "failed"];

/**
 * Pure policy: what should happen to this order right now. NEVER returns a reprint and NEVER returns `completed`:
 * whether paper came out is unknowable from the server alone once a device stopped reporting.
 */
export function decideSweep(o: SweepCandidate, now: Date, policy: SweepPolicy = DEFAULT_SWEEP_POLICY): SweepDecision {
  const t = now.getTime();
  const idleMs = t - (o.updatedAt ? new Date(o.updatedAt).getTime() : t);
  const expired = o.expiresAt ? new Date(o.expiresAt).getTime() < t : false;
  const unstartedTo = policy.uncollectedTo;

  switch (o.status) {
    case "paid":
      if (expired) return { action: "transition", to: unstartedTo, reason: "expired_uncollected: PIN expired before the job was collected", flagAttempts: false };
      return { action: "none" };
    case "pin_accepted":
    case "queued":
    case "claimed": {
      if (idleMs > policy.unstartedLeaseMs) {
        const proven = !o.cupsJobId && (o.pagesPrinted ?? 0) === 0;
        return {
          action: "transition",
          to: proven ? unstartedTo : "requires_manual_review",
          reason: proven
            ? `stuck_${o.status}: no device progress for ${Math.round(idleMs / 60000)} min, nothing handed to CUPS`
            : `stuck_${o.status}: no device progress for ${Math.round(idleMs / 60000)} min, output unknown`,
          flagAttempts: true,
        };
      }
      return { action: "none" };
    }
    case "processing":
      if (idleMs > policy.processingLeaseMs) {
        return { action: "transition", to: "requires_manual_review", reason: `stuck_processing: no device progress for ${Math.round(idleMs / 60000)} min`, flagAttempts: true };
      }
      return { action: "none" };
    case "printing":
    case "fallback_printing":
    case "fallback_pending":
      if (idleMs > policy.printingLeaseMs) {
        return { action: "transition", to: "requires_manual_review", reason: `stuck_${o.status}: no progress for ${Math.round(idleMs / 60000)} min, output unknown`, flagAttempts: true };
      }
      return { action: "none" };
    default:
      if (PIN_RELEASE_STATUSES.includes(o.status) && o.pin) return { action: "release_pin", reason: `terminal_${o.status}_holding_pin` };
      return { action: "none" };
  }
}

export interface SweepStore<O extends SweepCandidate = SweepCandidate> extends TransitionStore<O> {
  /**
   * Orders that are DUE for an action under `policy` (the lease / expiry predicates are evaluated by the store, in SQL),
   * most urgent first (stuck in-flight, then unstarted, then terminal rows holding a PIN, then expired uncollected),
   * skipping `excludeIds` (already examined in this run). A page is at most `limit` rows. This is only a SNAPSHOT:
   * runSweep re-decides on the locked row before acting.
   */
  listCandidates(now: Date, policy: SweepPolicy, limit: number, excludeIds: readonly string[]): Promise<O[]>;
  /** Mark open (queued/printing) device attempts of the order as manual_review so late events are rejected. */
  flagOpenAttempts(orderId: string, reason: string, now: Date): Promise<number>;
  /** NULL the PIN of an order that is already terminal. Returns true if a PIN was released. */
  releasePin(orderId: string, now: Date): Promise<boolean>;
  /**
   * Run `fn` in ONE database transaction; every store call made on the `tx` argument (lock, flag, cas, audit, releasePin)
   * commits or rolls back together. Throwing from `fn` rolls everything back.
   */
  transaction<R>(fn: (tx: SweepStore<O>) => Promise<R>): Promise<R>;
  /** Optional cross-process single-flight. Returns false when another sweep currently owns the lease. */
  tryAcquireLease?(now: Date, leaseMs: number): Promise<boolean>;
  releaseLease?(): Promise<void>;
}

export type SweepSummary = {
  examined: number;
  transitioned: { orderId: string; from: string; to: string; reason: string }[];
  pinsReleased: string[];
  skipped: { orderId: string; why: string }[];
  /** True when another sweep owned the lease and this run did nothing. */
  leaseHeld?: boolean;
};

class SweepAbort extends Error {}

type SweepOneResult =
  | { kind: "none" }
  | { kind: "pin_released" }
  | { kind: "transitioned"; from: string; to: string; reason: string };

export async function runSweep<O extends SweepCandidate>(
  store: SweepStore<O>,
  opts: { now?: Date; policy?: Partial<SweepPolicy> } = {},
): Promise<SweepSummary> {
  const now = opts.now ?? new Date();
  const policy: SweepPolicy = { ...DEFAULT_SWEEP_POLICY, ...(opts.policy ?? {}) };
  const out: SweepSummary = { examined: 0, transitioned: [], pinsReleased: [], skipped: [] };

  if (store.tryAcquireLease && !(await store.tryAcquireLease(now, policy.leaseMs))) {
    out.leaseHeld = true;
    return out;
  }
  try {
    const seen = new Set<string>();
    for (let page = 0; page < policy.maxPages; page++) {
      const candidates = await store.listCandidates(now, policy, policy.maxPerRun, [...seen]);
      if (candidates.length === 0) break;
      out.examined += candidates.length;
      for (const c of candidates) {
        seen.add(c.orderId);
        try {
          const r = await sweepOne(store, c.orderId, now, policy);
          if (r.kind === "transitioned") out.transitioned.push({ orderId: c.orderId, from: r.from, to: r.to, reason: r.reason });
          else if (r.kind === "pin_released") out.pinsReleased.push(c.orderId);
          else out.skipped.push({ orderId: c.orderId, why: "no_longer_due: re-decided on the locked row" });
        } catch (e) {
          out.skipped.push({ orderId: c.orderId, why: e instanceof SweepAbort ? e.message : `error: ${(e as Error).message}` });
        }
      }
      if (candidates.length < policy.maxPerRun) break; // exhausted
    }
  } finally {
    if (store.releaseLease) await store.releaseLease().catch(() => undefined);
  }
  return out;
}

/**
 * ONE order, ONE transaction. The candidate list is only a hint: lock the row, re-decide on the LOCKED fresh row
 * (status, updated_at, cups job, pages), and only then flag attempts + compare-and-set + audit. A job that was claimed
 * or reported progress between the snapshot and the lock is left alone. Any failure rolls the whole unit back, so the
 * status change, the attempt flags and the audit row are atomic.
 */
async function sweepOne<O extends SweepCandidate>(store: SweepStore<O>, orderId: string, now: Date, policy: SweepPolicy): Promise<SweepOneResult> {
  return store.transaction(async (tx): Promise<SweepOneResult> => {
    const cur = await tx.lock(orderId);
    if (!cur) throw new SweepAbort("not_found: order vanished");
    const d = decideSweep(cur, now, policy);
    if (d.action === "none") return { kind: "none" };
    if (d.action === "release_pin") {
      return (await tx.releasePin(orderId, now)) ? { kind: "pin_released" } : { kind: "none" };
    }
    const set: Record<string, unknown> = { failureReason: d.reason.slice(0, 500) };
    if (d.to === "requires_manual_review") {
      if (!cur.refundStatus || cur.refundStatus === "NOT_REQUIRED") set.refundStatus = "REFUND_REQUIRES_REVIEW";
    } else {
      set.refundStatus = "REFUND_REQUESTED";
    }
    // Flag attempts BEFORE the order moves (same transaction: a failed CAS below rolls the flags back too).
    if (d.flagAttempts) await tx.flagOpenAttempts(orderId, d.reason, now);
    const r = await runTransition(tx, {
      orderId,
      to: d.to,
      actor: "system:sweeper",
      reason: d.reason,
      set,
      now,
      expectUpdatedAt: cur.updatedAt ?? null,
    });
    if (!r.ok) throw new SweepAbort(`${r.code}: ${r.message}`);
    if (r.noop) return { kind: "none" };
    return { kind: "transitioned", from: r.from, to: d.to, reason: d.reason };
  });
}

/* ───────────────────────── device input validation ───────────────────────── */

export type ThermalReport = {
  /** Always the Raspberry Pi CPU temperature. */
  cpuTempC: number | null;
  /** Always cabinet air (DS18B20 probe, or the control board's DHT11); null when absent/faulty or the agent controls on CPU (older agents omit it). */
  cabinetTempC: number | null;
  /** Which input the fan control follows; null for older agents. "control_board" = its kiosk-air and printer sensors. */
  tempSource: "cabinet_ds18b20" | "cpu" | "control_board" | null;
  fanState: "on" | "off" | "unknown";
  controlMode: "auto" | "override";
  lastTransitionAt: string | null;
  lastTransitionReason: string | null;
  activeJob: boolean;
  fault: string | null;
  telemetryAt: string;
  /** The control board (flap, roller, sensors); null when the kiosk has none set up. */
  board: BoardReport | null;
};

export type BoardReport = {
  connected: boolean;
  firmware: string | null;
  printerTempC: number | null;
  airTempC: number | null;
  airHumidityPct: number | null;
  flap: string | null;
  paper: boolean | null;
  rollerOn: boolean | null;
  fault: string | null;
};

export const THERMAL_ALERT_TEMP_C = 75;
/** PROVISIONAL cabinet-air alert level (not a validated limit): fans should already be running well below it. */
export const THERMAL_CABINET_ALERT_TEMP_C = 45;

const isIso = (v: unknown): v is string => typeof v === "string" && v.length <= 40 && !Number.isNaN(Date.parse(v));

/** undefined = out of contract. */
function parseBoard(raw: unknown): BoardReport | null | undefined {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const b = raw as Record<string, unknown>;
  const num = (v: unknown, lo: number, hi: number) => v === null || (typeof v === "number" && Number.isFinite(v) && v >= lo && v <= hi);
  const text = (v: unknown, max: number) => v === null || (typeof v === "string" && v.length <= max);
  const flag = (v: unknown) => v === null || typeof v === "boolean";
  if (typeof b.connected !== "boolean") return undefined;
  if (!num(b.printerTempC, -40, 150) || !num(b.airTempC, -40, 150) || !num(b.airHumidityPct, 0, 100)) return undefined;
  if (!text(b.firmware, 20) || !text(b.flap, 20) || !text(b.fault, 200) || !flag(b.paper) || !flag(b.rollerOn)) return undefined;
  const { connected, firmware, printerTempC, airTempC, airHumidityPct, flap, paper, rollerOn, fault } = b as BoardReport;
  return { connected, firmware, printerTempC, airTempC, airHumidityPct, flap, paper, rollerOn, fault };
}

/** Strict validation of the heartbeat `thermal` object. Returns null when anything is out of contract. */
export function parseThermal(raw: unknown): ThermalReport | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const t = raw as Record<string, unknown>;
  const temp = t.cpuTempC;
  if (!(temp === null || (typeof temp === "number" && Number.isFinite(temp) && temp >= -40 && temp <= 150))) return null;
  const cab = t.cabinetTempC;
  if (!(cab === undefined || cab === null || (typeof cab === "number" && Number.isFinite(cab) && cab >= -40 && cab <= 150))) return null;
  const src = t.tempSource;
  if (!(src === undefined || src === null || src === "cabinet_ds18b20" || src === "cpu" || src === "control_board")) return null;
  if (t.fanState !== "on" && t.fanState !== "off" && t.fanState !== "unknown") return null;
  if (t.controlMode !== "auto" && t.controlMode !== "override") return null;
  if (!(t.lastTransitionAt === null || isIso(t.lastTransitionAt))) return null;
  if (!(t.lastTransitionReason === null || (typeof t.lastTransitionReason === "string" && t.lastTransitionReason.length <= 200))) return null;
  if (typeof t.activeJob !== "boolean") return null;
  if (!(t.fault === null || (typeof t.fault === "string" && t.fault.length <= 200))) return null;
  if (!isIso(t.telemetryAt)) return null;
  const board = parseBoard(t.board);
  if (board === undefined) return null;
  return {
    cpuTempC: temp === null ? null : Math.round((temp as number) * 10) / 10,
    cabinetTempC: typeof cab === "number" ? Math.round(cab * 10) / 10 : null,
    tempSource: src === "cabinet_ds18b20" || src === "cpu" || src === "control_board" ? src : null,
    fanState: t.fanState,
    controlMode: t.controlMode,
    lastTransitionAt: t.lastTransitionAt as string | null,
    lastTransitionReason: t.lastTransitionReason as string | null,
    activeJob: t.activeJob,
    fault: t.fault as string | null,
    telemetryAt: t.telemetryAt,
    board,
  };
}

export function thermalNeedsAlert(t: ThermalReport): { alert: boolean; details: string } {
  const hot = t.cpuTempC !== null && t.cpuTempC >= THERMAL_ALERT_TEMP_C;
  const cabinetHot = t.cabinetTempC !== null && t.cabinetTempC >= THERMAL_CABINET_ALERT_TEMP_C;
  // Offline is already in t.fault when the board drives the fans.
  const boardFault = t.board?.fault && !t.fault?.includes(t.board.fault) ? t.board.fault : null;
  if (!hot && !cabinetHot && !t.fault && !boardFault) return { alert: false, details: "" };
  const parts: string[] = [];
  if (cabinetHot) parts.push(`cabinet ${t.cabinetTempC} C (limit ${THERMAL_CABINET_ALERT_TEMP_C} C)`);
  if (hot) parts.push(`CPU ${t.cpuTempC} C (limit ${THERMAL_ALERT_TEMP_C} C)`);
  if (t.fault) parts.push(`fan/thermal fault: ${t.fault}`);
  if (boardFault) parts.push(`flap/roller fault: ${boardFault}`);
  parts.push(`fan ${t.fanState}, ${t.controlMode} mode`);
  return { alert: true, details: parts.join("; ") };
}
