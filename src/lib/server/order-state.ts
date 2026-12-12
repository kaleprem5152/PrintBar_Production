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
 * Statuses that hold the order's PIN. MUST mirror the partial unique index
 * orders_active_pin_uidx (drizzle/manual/payments-001-active-pin-unique.sql).
 * Leaving this set releases the PIN (pin/pin_hash -> NULL) in the same UPDATE.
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
  "failed",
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

export function mirrorPaymentStatus(o: { status: string; paidAt?: Date | null; cashfreePaymentId?: string | null }): string {
  if (o.status === "refunded") return "refunded";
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
  cas(orderId: string, fromStatuses: readonly string[], patch: Record<string, unknown>): Promise<O | null>;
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
};

export type TransitionResult<O extends OrderSnapshot = OrderSnapshot> =
  | { ok: true; order: O; from: string; noop: boolean }
  | { ok: false; code: "not_found" | "invalid_transition" | "stale"; current?: string; message: string };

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
  const updated = await store.cas(req.orderId, [from], patch);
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
  /** Safety valve for a single sweep run. */
  maxPerRun: number;
};

export const DEFAULT_SWEEP_POLICY: SweepPolicy = {
  unstartedLeaseMs: 15 * 60_000,
  processingLeaseMs: 30 * 60_000,
  printingLeaseMs: 30 * 60_000,
  uncollectedTo: "requires_manual_review",
  maxPerRun: 100,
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

const PIN_RELEASE_STATUSES = ["completed", "refunded", "cancelled", "refund_pending", "requires_manual_review", "failed"];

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
  /** Orders that may need action (active statuses past a minimal age, or terminal rows still holding a PIN). */
  listCandidates(now: Date, limit: number): Promise<O[]>;
  /** Mark open (queued/printing) device attempts of the order as manual_review so late events are rejected. */
  flagOpenAttempts(orderId: string, reason: string, now: Date): Promise<number>;
  /** NULL the PIN of an order that is already terminal. Returns true if a PIN was released. */
  releasePin(orderId: string, now: Date): Promise<boolean>;
}

export type SweepSummary = {
  examined: number;
  transitioned: { orderId: string; from: string; to: string; reason: string }[];
  pinsReleased: string[];
  skipped: { orderId: string; why: string }[];
};

export async function runSweep<O extends SweepCandidate>(
  store: SweepStore<O>,
  opts: { now?: Date; policy?: Partial<SweepPolicy> } = {},
): Promise<SweepSummary> {
  const now = opts.now ?? new Date();
  const policy: SweepPolicy = { ...DEFAULT_SWEEP_POLICY, ...(opts.policy ?? {}) };
  const candidates = await store.listCandidates(now, policy.maxPerRun);
  const out: SweepSummary = { examined: candidates.length, transitioned: [], pinsReleased: [], skipped: [] };
  for (const c of candidates) {
    const d = decideSweep(c, now, policy);
    if (d.action === "none") continue;
    try {
      if (d.action === "release_pin") {
        if (await store.releasePin(c.orderId, now)) out.pinsReleased.push(c.orderId);
        continue;
      }
      const set: Record<string, unknown> = { failureReason: d.reason.slice(0, 500) };
      if (d.to === "requires_manual_review") {
        if (!c.refundStatus || c.refundStatus === "NOT_REQUIRED") set.refundStatus = "REFUND_REQUIRES_REVIEW";
      } else {
        set.refundStatus = "REFUND_REQUESTED";
      }
      // Flag attempts BEFORE the order moves so a late agent event cannot slip through between the two writes.
      if (d.flagAttempts) await store.flagOpenAttempts(c.orderId, d.reason, now);
      const r = await runTransition(store, { orderId: c.orderId, to: d.to, actor: "system:sweeper", reason: d.reason, set, now });
      if (r.ok && !r.noop) out.transitioned.push({ orderId: c.orderId, from: r.from, to: d.to, reason: d.reason });
      else if (!r.ok) out.skipped.push({ orderId: c.orderId, why: `${r.code}: ${r.message}` });
    } catch (e) {
      out.skipped.push({ orderId: c.orderId, why: `error: ${(e as Error).message}` });
    }
  }
  return out;
}

/* ───────────────────────── device input validation ───────────────────────── */

export type ThermalReport = {
  cpuTempC: number | null;
  fanState: "on" | "off" | "unknown";
  controlMode: "auto" | "override";
  lastTransitionAt: string | null;
  lastTransitionReason: string | null;
  activeJob: boolean;
  fault: string | null;
  telemetryAt: string;
};

export const THERMAL_ALERT_TEMP_C = 75;

const isIso = (v: unknown): v is string => typeof v === "string" && v.length <= 40 && !Number.isNaN(Date.parse(v));

/** Strict validation of the heartbeat `thermal` object. Returns null when anything is out of contract. */
export function parseThermal(raw: unknown): ThermalReport | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const t = raw as Record<string, unknown>;
  const temp = t.cpuTempC;
  if (!(temp === null || (typeof temp === "number" && Number.isFinite(temp) && temp >= -40 && temp <= 150))) return null;
  if (t.fanState !== "on" && t.fanState !== "off" && t.fanState !== "unknown") return null;
  if (t.controlMode !== "auto" && t.controlMode !== "override") return null;
  if (!(t.lastTransitionAt === null || isIso(t.lastTransitionAt))) return null;
  if (!(t.lastTransitionReason === null || (typeof t.lastTransitionReason === "string" && t.lastTransitionReason.length <= 200))) return null;
  if (typeof t.activeJob !== "boolean") return null;
  if (!(t.fault === null || (typeof t.fault === "string" && t.fault.length <= 200))) return null;
  if (!isIso(t.telemetryAt)) return null;
  return {
    cpuTempC: temp === null ? null : Math.round((temp as number) * 10) / 10,
    fanState: t.fanState,
    controlMode: t.controlMode,
    lastTransitionAt: t.lastTransitionAt as string | null,
    lastTransitionReason: t.lastTransitionReason as string | null,
    activeJob: t.activeJob,
    fault: t.fault as string | null,
    telemetryAt: t.telemetryAt,
  };
}

export function thermalNeedsAlert(t: ThermalReport): { alert: boolean; details: string } {
  const hot = t.cpuTempC !== null && t.cpuTempC >= THERMAL_ALERT_TEMP_C;
  if (!hot && !t.fault) return { alert: false, details: "" };
  const parts: string[] = [];
  if (hot) parts.push(`CPU ${t.cpuTempC} C (limit ${THERMAL_ALERT_TEMP_C} C)`);
  if (t.fault) parts.push(`fan/thermal fault: ${t.fault}`);
  parts.push(`fan ${t.fanState}, ${t.controlMode} mode`);
  return { alert: true, details: parts.join("; ") };
}
