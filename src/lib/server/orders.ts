import "server-only";
import { createHash, createHmac, randomBytes } from "crypto";
import { and, desc, eq, gt, inArray, lt, notInArray, or, sql } from "drizzle-orm";
import { expectedPrintMs } from "./print-pace";
import { db } from "@/db";
import { auditEvents, devicePrintJobs, devices, orders, payments, paymentTransactions, printJobs, type OrderDoc } from "@/db/schema";
import { PIN_TTL_HOURS } from "@/lib/config";
import { canMarkPaid, isProduction, PAYABLE_STATUSES } from "@/lib/server/security";
import { isActivePinUniqueViolation } from "@/lib/server/payments-core";
import {
  ACTIVE_PIN_STATUSES,
  ALLOWED_TRANSITIONS,
  customerRefFor,
  DEFAULT_SWEEP_POLICY,
  isValidTransition,
  mirrorRefundAwareStatus,
  refundSettled,
  mirrorPaymentStatus,
  PIN_RELEASE_STATUSES,
  runSweep,
  runTransition,
  settlementAudit,
  type OrderSnapshot,
  type SweepPolicy,
  type SweepStore,
  type TransitionRequest,
  type TransitionResult,
} from "@/lib/server/order-state";

export { ALLOWED_TRANSITIONS, isValidTransition };

export type OrderRow = typeof orders.$inferSelect;

// ─── PIN Hashing ─────────────────────────────────────────────────────────────

/** Computes a keyed HMAC-SHA256 hash for secure PIN comparison & storage */
export function hashPin(pin: string): string {
  // Production must set PIN_SALT: a salt that lives in source code protects nothing.
  const salt = process.env.PIN_SALT || (isProduction() ? "" : "printbar-dev-pin-salt");
  if (!salt) throw new Error("PIN_SALT must be set in production");
  return createHmac("sha256", salt).update(pin.trim()).digest("hex");
}

// ─── Order references ─────────────────────────────────────────────────────────

/** Generate a human-readable order reference: PB-YYYY-NNNNN */
export function newOrderRef(id: number) {
  const year = new Date().getFullYear();
  return `PB-${year}-${String(id).padStart(5, "0")}`;
}

export function expiryFromNow() {
  return new Date(Date.now() + PIN_TTL_HOURS * 3600 * 1000);
}

// ─── Bidirectional Sync with Admin Dashboard Schema ──────────────────────────

/**
 * Synchronizes an order row into authoritative admin `printJobs` and `payments` tables.
 * Guarantees zero discrepancy between customer-facing orders and admin control centre.
 */
export async function syncOrderToPrintJob(orderOrId: string | OrderRow): Promise<void> {
  try {
    let o: OrderRow | null = null;
    if (typeof orderOrId === "string") {
      const [row] = await db.select().from(orders).where(eq(orders.orderId, orderOrId));
      o = row ?? null;
    } else {
      o = orderOrId;
    }
    if (!o) return;

    const docs = (Array.isArray(o.docs) ? o.docs : []) as OrderDoc[];
    const fileName = docs[0]?.name || "Document.pdf";
    const amountPaise = o.amountPaise ?? Math.round(o.amount * 100);

    // The mirror is a PROJECTION of the orders ledger (see order-state.ts): admin cancel/refund now
    // write the ledger first, so the projection of a cancelled/refunded order is itself cancelled/refunded.
    const pjStatus = mirrorRefundAwareStatus(o);
    const payStatus = mirrorPaymentStatus(o);
    const jobPayStatus = payStatus === "success" && o.refundStatus === "PARTIALLY_REFUNDED" ? "partially_refunded" : payStatus;
    const customerStatus =
      payStatus === "refunded" ? "Refunded"
      : jobPayStatus === "partially_refunded" ? "Partially refunded"
      : o.refundStatus === "REFUND_FAILED" ? "Refund failed – support reviewing"
      : o.status === "refund_pending" ? "Refund processing"
      : null;
    const jobErrorCode = o.status === "cancelled" ? "cancelled" : o.status === "requires_manual_review" ? "manual_review" : o.failureReason || null;

    const printerId = o.printerUsed || (o.colorMode === "color" ? "canon_gx6170" : "kyocera_pa3500x");
    // Never copy the order token (a bearer secret that reveals the PIN) into admin-visible tables.
    const customerRef = customerRefFor(o.token, o.orderId, (v) => createHash("sha256").update(v).digest("hex"));
    // Kiosk comes from the device that holds the order; unassigned orders have none yet (never a hard-coded kiosk).
    const kioskId = o.deviceId ?? null;

    const REFUND_FAMILY = sql`('cancelled','refund_pending','refunded')`;
    await db
      .insert(printJobs)
      .values({
        id: o.orderId,
        customerRef,
        fileName,
        pages: o.pagesToPrint || 1,
        colorMode: o.colorMode || "bw",
        sided: o.sides || "single",
        pagesPerSheet: o.pagesPerSheet ?? 1,
        copies: o.copies ?? 1,
        amountPaise,
        paymentStatus: jobPayStatus,
        status: pjStatus,
        kioskId,
        printerId,
        pagesPrinted: o.pagesPrinted || 0,
        errorCode: jobErrorCode,
        errorMessage: o.failureReason || null,
        retryCount: 0,
        documentDeletedAt: o.filesDeletedAt || null,
        createdAt: o.createdAt || new Date(),
        updatedAt: o.updatedAt || new Date(),
      })
      .onConflictDoUpdate({
        target: printJobs.id,
        // A stale sync must never walk an admin-set cancelled / refund_pending / refunded job back
        // to a live status (the cancelled job would regain its queue slot).
        // A refund that ended without a full refund is the one legitimate way out of refund_pending.
        setWhere: sql`not (${printJobs.status} in ${REFUND_FAMILY} and ${pjStatus} not in ${REFUND_FAMILY}) or (${printJobs.status} = 'refund_pending' and ${refundSettled(o)}::boolean)`,
        set: {
          customerRef,
          fileName,
          pages: o.pagesToPrint || 1,
          colorMode: o.colorMode || "bw",
          sided: o.sides || "single",
          pagesPerSheet: o.pagesPerSheet ?? 1,
          copies: o.copies ?? 1,
          amountPaise,
          // keep refund bookkeeping written by the admin refund helper
          paymentStatus: sql`case when ${printJobs.paymentStatus} = 'refunded' or (${printJobs.paymentStatus} = 'partially_refunded' and ${jobPayStatus} <> 'refunded') then ${printJobs.paymentStatus} else ${jobPayStatus} end`,
          status: pjStatus,
          kioskId: kioskId ?? sql`${printJobs.kioskId}`,
          printerId,
          pagesPrinted: o.pagesPrinted || 0,
          errorCode: jobErrorCode,
          errorMessage: o.failureReason || null,
          documentDeletedAt: o.filesDeletedAt || null,
          updatedAt: o.updatedAt || new Date(),
        },
      });

    const cfOrderId = o.cashfreeOrderId || o.orderId;
    if (payStatus === "success" || payStatus === "refunded" || o.cashfreePaymentId) {
      const refundedPaise = o.refundedAmount ? Math.round(o.refundedAmount * 100) : 0;
      await db
        .insert(payments)
        .values({
          jobId: o.orderId,
          orderId: cfOrderId,
          transactionId: o.cashfreePaymentId || null,
          amountPaise,
          feePaise: 0,
          method: o.paymentMethod || "upi",
          status: payStatus,
          refundedPaise,
          customerStatus,
          failureReason: o.failureReason || null,
          createdAt: o.createdAt || new Date(),
          paidAt: payStatus === "success" || payStatus === "refunded" ? (o.paidAt || o.createdAt || new Date()) : null,
        })
        .onConflictDoUpdate({
          target: payments.orderId,
          set: {
            transactionId: o.cashfreePaymentId || null,
            amountPaise,
            // a refund recorded by the admin helper (partial or full) is never rolled back by a sync
            status: sql`case when ${payments.status} = 'refunded' then ${payments.status} else ${payStatus} end`,
            customerStatus: customerStatus ?? sql`${payments.customerStatus}`,
            refundedPaise: sql`greatest(${payments.refundedPaise}, ${refundedPaise})`,
            paidAt: payStatus === "success" || payStatus === "refunded" ? (o.paidAt || o.createdAt || new Date()) : null,
          },
        });
    }
  } catch (err) {
    console.error(`[syncOrderToPrintJob] Error syncing order:`, err);
  }
}

// ─── In-Memory Fallback Store (Only for Dev / Isolated Demo) ───────────────────

const DEMO_DOC: OrderDoc = {
  id: "demo-semester-notes",
  name: "Semester_Notes.pdf",
  size: 482_000,
  pages: 30,
  selected: 30,
  range: null,
  estimated: false,
  kind: "pdf",
};

let nextMemoryId = 145;
const memoryOrders = new Map<string, OrderRow>();
const memoryDevices = new Map<string, typeof devices.$inferSelect>();

function initMemoryStore() {
  // Production has no demo data and no in-memory store (also keeps PIN_SALT off the import path).
  if (isProduction() || memoryOrders.size > 0) return;

  const demoOrder: OrderRow = {
    id: 142,
    orderId: "PB-2026-00142",
    token: "demo",
    status: "paid",
    docs: [DEMO_DOC],
    pagesPerCopy: 30,
    copies: 1,
    colorMode: "bw",
    paperSize: "A4",
    sides: "single",
    orientation: "portrait",
    pagesPerSheet: 1,
    physicalSheets: 30,
    billingBasis: "sheet",
    amount: 60,
    amountPaise: 6000,
    rateApplied: 2,
    pagesToPrint: 30,
    pricingSnapshot: null,
    cashfreeOrderId: null,
    cashfreePaymentId: null,
    paidAt: new Date(),
    pin: "4827",
    pinHash: hashPin("4827"),
    pinAttempts: 0,
    pinLockedUntil: null,
    expiresAt: new Date(Date.now() + 1000 * 3600 * 24 * 365),
    deviceId: "PB-K01",
    printerUsed: "kyocera_pa3500x",
    fallbackPrinter: null,
    cupsJobId: null,
    fallbackCupsJobId: null,
    printStartedAt: null,
    printClaimedAt: null,
    pagesPrinted: 0,
    sheetsPrinted: 0,
    sheetsAttempted: 0,
    sheetsConfirmed: 0,
    printBaseline: 0,
    fallbackAt: null,
    completedAt: null,
    failureReason: null,
    cashfreeSessionId: null,
    paymentMethod: null,
    paidAmountPaise: 6000,
    cashfreeRefundId: null,
    refundStatus: "NOT_REQUIRED",
    refundedAmount: 0,
    refundableAmount: 0,
    filesDeleted: false,
    filesDeletedAt: null,
    cleanupStatus: "PENDING",
    cleanupAttempts: 0,
    cleanupError: null, cleanupNextAt: null, cleanupClaimedUntil: null, gatewayOrderId: null,
    lastReconciledAt: null,
    reconciliationNotes: null,
    deletedAt: null,
    isDemo: true,
    createdAt: new Date(),
    updatedAt: new Date(),
  };

  const expiredOrder: OrderRow = {
    id: 139,
    orderId: "PB-2026-00139",
    token: "expired",
    status: "paid",
    docs: [{ ...DEMO_DOC, id: "demo-expired", name: "Lab_Report.pdf", pages: 8, selected: 8 }],
    pagesPerCopy: 8,
    copies: 1,
    colorMode: "color",
    paperSize: "A4",
    sides: "single",
    orientation: "portrait",
    pagesPerSheet: 1,
    physicalSheets: 8,
    billingBasis: "sheet",
    amount: 64,
    amountPaise: 6400,
    rateApplied: 8,
    pagesToPrint: 8,
    pricingSnapshot: null,
    cashfreeOrderId: null,
    cashfreePaymentId: null,
    paidAt: new Date(Date.now() - 1000 * 3600 * 48),
    pin: "0000",
    pinHash: hashPin("0000"),
    pinAttempts: 0,
    pinLockedUntil: null,
    expiresAt: new Date(Date.now() - 1000 * 3600 * 24),
    deviceId: "PB-K01",
    printerUsed: "canon_gx6170",
    fallbackPrinter: null,
    cupsJobId: null,
    fallbackCupsJobId: null,
    printStartedAt: null,
    printClaimedAt: null,
    pagesPrinted: 8,
    sheetsPrinted: 8,
    sheetsAttempted: 8,
    sheetsConfirmed: 8,
    printBaseline: 0,
    fallbackAt: null,
    completedAt: null,
    failureReason: null,
    cashfreeSessionId: null,
    paymentMethod: null,
    paidAmountPaise: 6400,
    cashfreeRefundId: null,
    refundStatus: "NOT_REQUIRED",
    refundedAmount: 0,
    refundableAmount: 0,
    filesDeleted: true,
    filesDeletedAt: new Date(),
    cleanupStatus: "CLEANED",
    cleanupAttempts: 1,
    cleanupError: null, cleanupNextAt: null, cleanupClaimedUntil: null, gatewayOrderId: null,
    lastReconciledAt: null,
    reconciliationNotes: null,
    deletedAt: null,
    isDemo: true,
    createdAt: new Date(Date.now() - 1000 * 3600 * 48),
    updatedAt: new Date(Date.now() - 1000 * 3600 * 48),
  };

  memoryOrders.set(demoOrder.orderId, demoOrder);
  memoryOrders.set(expiredOrder.orderId, expiredOrder);

  memoryDevices.set("PB-K01", {
    id: "PB-K01",
    name: "PrintBar Kiosk 01",
    location: "Central Library · Ground floor",
    secretHash: "demo", secretSalt: null, pairedAt: null, revokedAt: null, thermal: null, // devices cols added by kiosk stream
    isActive: true,
    lastHeartbeat: new Date(),
    kyoceraReady: true,
    canonReady: true,
    paperReady: true,
    kyoceraPaper: 250,
    canonPaper: 250,
    maintenanceMode: false,
    createdAt: new Date(),
    updatedAt: new Date(),
  });

  memoryDevices.set("PB-K02", {
    id: "PB-K02",
    name: "PrintBar Kiosk 02",
    location: "Engineering Block · Lobby",
    secretHash: "demo", secretSalt: null, pairedAt: null, revokedAt: null, thermal: null, // devices cols added by kiosk stream
    isActive: true,
    lastHeartbeat: new Date(),
    kyoceraReady: true,
    canonReady: true,
    paperReady: true,
    kyoceraPaper: 250,
    canonPaper: 250,
    maintenanceMode: false,
    createdAt: new Date(),
    updatedAt: new Date(),
  });

  memoryDevices.set("PB-K03", {
    id: "PB-K03",
    name: "PrintBar Kiosk 03",
    location: "Student Centre · Level 1",
    secretHash: "demo", secretSalt: null, pairedAt: null, revokedAt: null, thermal: null, // devices cols added by kiosk stream
    isActive: true,
    lastHeartbeat: new Date(),
    kyoceraReady: true,
    canonReady: true,
    paperReady: true,
    kyoceraPaper: 250,
    canonPaper: 250,
    maintenanceMode: false,
    createdAt: new Date(),
    updatedAt: new Date(),
  });
}

initMemoryStore();

// ─── PIN management ───────────────────────────────────────────────────────────

/** Generate a 4-digit PIN not currently in use by any active order */
export async function generatePin(exclude?: Iterable<string>): Promise<string> {
  // `exclude` lets a caller that lost an insert race on the active-PIN unique
  // index avoid drawing the same PIN again (e.g. an expired-but-unswept order
  // still holds it in the index although generatePin ignores expired rows).
  const usedPins = new Set<string>(exclude ?? []);

  try {
    const activeOrders = await db
      .select({ pin: orders.pin })
      .from(orders)
      .where(
        and(
          inArray(orders.status, [...ACTIVE_PIN_STATUSES]),
          // Expired-but-unswept orders still hold their PIN in orders_active_pin_uidx; sweepStuckOrders() releases them.
          gt(orders.expiresAt, new Date()),
        ),
      );
    activeOrders.forEach((a) => {
      if (a.pin) usedPins.add(a.pin);
    });
  } catch {
    // Check in-memory store
    memoryOrders.forEach((o) => {
      if (o.pin && o.expiresAt && o.expiresAt.getTime() > Date.now()) {
        usedPins.add(o.pin);
      }
    });
  }

  for (let i = 0; i < 500; i++) {
    const n = (randomBytes(2).readUInt16BE(0) % 9000) + 1000;
    const pin = String(n);
    if (!usedPins.has(pin)) return pin;
  }
  throw new Error("No PIN available — too many active orders");
}

// ─── Order state machine ──────────────────────────────────────────────────────

// The transition table lives in order-state.ts (pure, tested) and is ENFORCED by transitionOrder().
// Every writer of `orders.status` must go through transitionOrder(); see docs/ORDER_STATE_MACHINE.md.

type OrdersTx = Pick<typeof db, "select" | "update" | "insert" | "execute">;
export type OrderTransitionRequest = TransitionRequest;
export type OrderTransitionResult = TransitionResult<OrderRow>;

const SWEEP_LEASE_KEY = "orders.sweep";

/**
 * Drizzle implementation of the transition port. `exec` is `db` (root) or an open transaction.
 * On the root store `transaction()` opens a real transaction and hands the callback a store bound to it;
 * on a transaction-bound store it just runs the callback (already inside the transaction).
 */
function drizzleTransitionStore(exec: OrdersTx, root = false): SweepStore<OrderRow> {
  let leaseToken: string | null = null;
  const store: SweepStore<OrderRow> = {
    async transaction(fn) {
      if (!root) return fn(store);
      return (db as unknown as { transaction: <R>(f: (t: OrdersTx) => Promise<R>) => Promise<R> }).transaction((t) =>
        fn(drizzleTransitionStore(t as unknown as OrdersTx, false)),
      );
    },
    /**
     * Single-flight for the sweep across the cron path and the in-process scheduler (and replicas): one atomic
     * INSERT/UPDATE on a settings row guarded by its updated_at (same technique as cleanup-scheduler; no session
     * advisory locks, they break behind the transaction pooler). A crashed holder's lease simply expires.
     */
    async tryAcquireLease(_now, leaseMs) {
      const token = randomBytes(8).toString("hex");
      const r = await exec.execute(sql`
        INSERT INTO settings (key, value, updated_at, updated_by_name)
        VALUES (${SWEEP_LEASE_KEY}, ${JSON.stringify({ token })}::jsonb, now(), 'order-sweep')
        ON CONFLICT (key) DO UPDATE
          SET value = EXCLUDED.value, updated_at = now(), updated_by_name = 'order-sweep'
          WHERE settings.updated_at < now() - (${Math.max(1, Math.floor(leaseMs / 1000))}::int * interval '1 second')
        RETURNING key`);
      const got = ((r as unknown as { rows?: unknown[] }).rows?.length ?? 0) === 1;
      if (got) leaseToken = token;
      return got;
    },
    async releaseLease() {
      if (!leaseToken) return;
      const token = leaseToken;
      leaseToken = null;
      // Expire it immediately (only if still ours) so the next run need not wait for the lease to age out.
      await exec.execute(sql`
        UPDATE settings SET updated_at = now() - interval '1 day'
        WHERE key = ${SWEEP_LEASE_KEY} AND value->>'token' = ${token}`);
    },
    async lock(orderId) {
      const q = exec.select().from(orders).where(eq(orders.orderId, orderId));
      // `.for("update")` exists on selects bound to a transaction; harmless (row lock) on a single statement.
      const [row] = await (q as unknown as { for: (m: string) => Promise<OrderRow[]> }).for("update");
      return row ?? null;
    },
    async cas(orderId, fromStatuses, patch, guard) {
      const [row] = await exec
        .update(orders)
        .set(patch as Partial<typeof orders.$inferInsert>)
        .where(
          and(
            eq(orders.orderId, orderId),
            inArray(orders.status, [...fromStatuses] as OrderRow["status"][]),
            // Postgres keeps microseconds, JS Dates milliseconds: compare at millisecond precision.
            guard
              ? guard.updatedAt
                ? sql`date_trunc('milliseconds', ${orders.updatedAt}) = ${guard.updatedAt.toISOString()}::timestamptz`
                : sql`${orders.updatedAt} is null`
              : undefined,
          ),
        )
        .returning();
      return row ?? null;
    },
    async audit(e) {
      await exec.insert(auditEvents).values({
        eventType: "admin_action",
        orderId: e.orderId,
        actorId: e.actor,
        details: { kind: "order_transition", from: e.from, to: e.to, reason: e.reason, noop: e.noop, ...(e.details ?? {}) },
      });
    },
    async listCandidates(now, policy, limit, excludeIds) {
      // The lease / expiry predicates of decideSweep are evaluated HERE, in SQL, so rows that are merely waiting
      // (e.g. paid and not yet expired) can never fill the page and starve the rows that need action.
      const ago = (ms: number) => new Date(now.getTime() - ms);
      const due = or(
        and(eq(orders.status, "paid"), lt(orders.expiresAt, now)),
        and(inArray(orders.status, ["pin_accepted", "queued", "claimed"]), lt(orders.updatedAt, ago(policy.unstartedLeaseMs))),
        and(eq(orders.status, "processing"), lt(orders.updatedAt, ago(policy.processingLeaseMs))),
        and(inArray(orders.status, ["printing", "fallback_printing", "fallback_pending"]), lt(orders.updatedAt, ago(policy.printingLeaseMs))),
        and(inArray(orders.status, [...PIN_RELEASE_STATUSES] as OrderRow["status"][]), sql`${orders.pin} is not null`),
      );
      // Priority: stuck in-flight, stuck unstarted, terminal rows holding a PIN, expired uncollected; oldest first.
      const priority = sql`case
        when ${orders.status} in ('processing','printing','fallback_printing','fallback_pending') then 0
        when ${orders.status} in ('pin_accepted','queued','claimed') then 1
        when ${orders.status} = 'paid' then 3
        else 2 end`;
      return exec
        .select()
        .from(orders)
        .where(and(due, excludeIds.length > 0 ? notInArray(orders.orderId, [...excludeIds]) : undefined))
        .orderBy(priority, orders.updatedAt)
        .limit(limit);
    },
    async flagOpenAttempts(orderId, reason, now) {
      const rows = await exec
        .update(devicePrintJobs)
        .set({ status: "manual_review", failedAt: now, failureReason: reason.slice(0, 300), cupsStatus: "manual_review" })
        .where(and(eq(devicePrintJobs.orderId, orderId), inArray(devicePrintJobs.status, ["queued", "printing"])))
        .returning({ id: devicePrintJobs.id });
      return rows.length;
    },
    async releasePin(orderId, now) {
      const rows = await exec
        .update(orders)
        .set({ pin: null, pinHash: null, updatedAt: now })
        .where(
          and(
            eq(orders.orderId, orderId),
            sql`${orders.pin} is not null`,
            inArray(orders.status, [...PIN_RELEASE_STATUSES] as OrderRow["status"][]),
          ),
        )
        .returning({ id: orders.id });
      return rows.length > 0;
    },
  };
  return store;
}

/**
 * THE central order status writer: compare-and-set on the current status, validated against
 * ALLOWED_TRANSITIONS, idempotent (same target = no-op), audited (audit_events.admin_action
 * kind=order_transition) and PIN-releasing (leaving a PIN-holding status NULLs pin and pin_hash
 * in the same UPDATE).
 *
 * Pass `tx` to run inside the caller's transaction (the row is locked FOR UPDATE for its remainder);
 * without `tx` it opens its own transaction. The admin mirror is re-synced only when no `tx` was given
 * (callers that pass `tx` call syncOrderToPrintJob after COMMIT).
 */
export async function transitionOrder(req: TransitionRequest, tx?: OrdersTx): Promise<OrderTransitionResult> {
  if (tx) return runTransition(drizzleTransitionStore(tx), req);
  const res = await db.transaction((t) => runTransition(drizzleTransitionStore(t as unknown as OrdersTx), req));
  if (res.ok && !res.noop) await syncOrderToPrintJob(res.order);
  return res;
}

/**
 * Stuck / expired order recovery, meant to run from the cleanup worker (wired by the cleanup lane).
 * - paid (or pin_accepted/queued/claimed) past its PIN expiry / lease -> requires_manual_review (policy default;
 *   `uncollectedTo: "refund_pending"` is opt-in), PIN released;
 * - processing / printing / fallback_* with no progress -> requires_manual_review, open device attempts flagged
 *   `manual_review` so late events are rejected (a later CUPS-history reconcile can still complete it);
 * - terminal orders still holding a PIN -> PIN released.
 * NEVER reprints and NEVER marks anything completed. Safe to run concurrently / repeatedly (CAS + idempotent).
 */
export async function sweepStuckOrders(opts: { now?: Date; policy?: Partial<SweepPolicy> } = {}) {
  const store = drizzleTransitionStore(db as unknown as OrdersTx, true);
  const base = await runSweep(store, { now: opts.now, policy: { ...DEFAULT_SWEEP_POLICY, ...(opts.policy ?? {}) } });
  // Each order was swept in its own committed transaction (lock, re-decide, flag, CAS, audit); mirrors refresh after COMMIT.
  for (const t of base.transitioned) await syncOrderToPrintJob(t.orderId);
  return base;
}

// ─── Seed & Reset ─────────────────────────────────────────────────────────────

let seeded = false;

export async function ensureSeed() {
  if (seeded) return;
  // Never seed demo devices or the demo order (known PIN) into production,
  // and never load the in-memory demo store there either.
  if (isProduction()) {
    seeded = true;
    return;
  }
  initMemoryStore();

  try {
    await db
      .insert(devices)
      .values([
        {
          id: "PB-K01",
          name: "PrintBar Kiosk 01",
          location: "Central Library · Ground floor",
          secretHash: "demo",
          kyoceraReady: true,
          canonReady: true,
        },
        {
          id: "PB-K02",
          name: "PrintBar Kiosk 02",
          location: "Engineering Block · Lobby",
          secretHash: "demo",
          kyoceraReady: true,
          canonReady: true,
        },
        {
          id: "PB-K03",
          name: "PrintBar Kiosk 03",
          location: "Student Centre · Level 1",
          secretHash: "demo",
          kyoceraReady: true,
          canonReady: true,
        },
      ])
      .onConflictDoNothing();

    await db
      .insert(orders)
      .values({
        orderId: "PB-2026-00142",
        token: "demo",
        pin: "4827",
        status: "paid",
        docs: [DEMO_DOC],
        pagesPerCopy: 30,
        copies: 1,
        colorMode: "bw",
        paperSize: "A4",
        sides: "single",
        orientation: "portrait",
        amount: 60,
        rateApplied: 2,
        pagesToPrint: 30,
        isDemo: true,
        paidAt: new Date(),
        expiresAt: new Date(Date.now() + 1000 * 3600 * 24 * 365),
      })
      .onConflictDoNothing();

    seeded = true;
  } catch {
    /* If DB is not yet connected, memory store serves the demo */
    seeded = true;
  }
}

export async function resetDemo() {
  await ensureSeed();
  try {
    await db
      .update(orders)
      .set({
        status: "paid",
        pin: "4827",
        pagesPrinted: 0,
        printBaseline: 0,
        printStartedAt: null,
        failureReason: null,
        filesDeleted: false,
        completedAt: null,
        paidAt: new Date(),
        expiresAt: new Date(Date.now() + 1000 * 3600 * 24 * 365),
      })
      .where(eq(orders.orderId, "PB-2026-00142"));

    await db
      .update(devices)
      .set({ kyoceraReady: true, canonReady: true, maintenanceMode: false, updatedAt: new Date() })
      .where(eq(devices.id, "PB-K01"));
  } catch {
    const o = memoryOrders.get("PB-2026-00142");
    if (o) {
      o.status = "paid";
      o.pin = "4827";
      o.pagesPrinted = 0;
      o.printBaseline = 0;
      o.printStartedAt = null;
      o.failureReason = null;
      o.filesDeleted = false;
      o.completedAt = null;
      o.paidAt = new Date();
      o.expiresAt = new Date(Date.now() + 1000 * 3600 * 24 * 365);
    }
    const d = memoryDevices.get("PB-K01");
    if (d) {
      d.kyoceraReady = true;
      d.canonReady = true;
      d.maintenanceMode = false;
      d.updatedAt = new Date();
    }
  }
}

let demoStateOverride: string | null = null;

export function setDemoStateOverride(state: string | null) {
  demoStateOverride = state;
}

export async function getKioskState(id = "PB-K01"): Promise<string> {
  if (demoStateOverride) return demoStateOverride;
  const status = await getDevicePrinterStatus(id);
  if (status.maintenanceMode) return "offline";
  if (!status.kyoceraReady && !status.canonReady) return "offline";
  return "ready";
}


/** Demo simulation: advances the simulated printer if isDemo is true */
export async function advance(o: OrderRow): Promise<OrderRow> {
  if (!o.isDemo || o.status !== "printing" || !o.printStartedAt) return o;
  const elapsed = Date.now() - new Date(o.printStartedAt).getTime();
  const printed = Math.min(o.pagesToPrint, o.printBaseline + Math.floor(elapsed / 600));
  const state = await getKioskState();

  if (printed >= o.pagesToPrint) {
    try {
      const [u] = await db
        .update(orders)
        .set({ status: "completed", pagesPrinted: o.pagesToPrint, filesDeleted: true, completedAt: new Date(), pin: null })
        .where(eq(orders.id, o.id))
        .returning();
      if (u) return u;
    } catch {
      o.status = "completed";
      o.pagesPrinted = o.pagesToPrint;
      o.filesDeleted = true;
      o.completedAt = new Date();
      o.pin = null;
      memoryOrders.set(o.orderId, o);
      return o;
    }
  }

  if (state !== "ready") {
    try {
      const [u] = await db
        .update(orders)
        .set({ status: "failed", pagesPrinted: printed, failureReason: state })
        .where(eq(orders.id, o.id))
        .returning();
      if (u) return u;
    } catch {
      o.status = "failed";
      o.pagesPrinted = printed;
      o.failureReason = state;
      memoryOrders.set(o.orderId, o);
      return o;
    }
  }

  if (printed !== o.pagesPrinted) {
    try {
      const [u] = await db.update(orders).set({ pagesPrinted: printed }).where(eq(orders.id, o.id)).returning();
      if (u) return u;
    } catch {
      o.pagesPrinted = printed;
      memoryOrders.set(o.orderId, o);
      return o;
    }
  }

  return o;
}

// ─── Order Queries & Mutations (DB + In-Memory Fallback) ───────────────────────

export async function createOrderRecord(data: {
  token: string;
  docs: OrderDoc[];
  pagesPerCopy: number;
  copies: number;
  colorMode: "bw" | "color";
  paperSize: string;
  sides: "single" | "double";
  orientation: "portrait" | "landscape";
  pagesPerSheet?: number;
  physicalSheets?: number;
  billingBasis?: "sheet" | "page" | "per_sheet" | "per_side";
  amount: number;
  amountPaise?: number;
  rateApplied: number;
  pagesToPrint: number;
  pricingSnapshot?: Record<string, unknown> | null;
  isDemo?: boolean;
}): Promise<OrderRow> {
  const isDemo = data.isDemo ?? false;
  const pagesPerSheet = data.pagesPerSheet ?? 1;
  const physicalSheets = data.physicalSheets ?? Math.ceil(data.pagesToPrint / pagesPerSheet);
  const billingBasis = data.billingBasis ?? "sheet";
  const amountPaise = data.amountPaise ?? Math.round(data.amount * 100);

  try {
    const tmpId = `TMP-${randomBytes(6).toString("hex")}`;
    const [inserted] = await db
      .insert(orders)
      .values({
        orderId: tmpId,
        token: data.token,
        status: "created",
        docs: data.docs,
        pagesPerCopy: data.pagesPerCopy,
        copies: data.copies,
        colorMode: data.colorMode,
        paperSize: data.paperSize,
        sides: data.sides,
        orientation: data.orientation,
        pagesPerSheet,
        physicalSheets,
        billingBasis,
        amount: data.amount,
        amountPaise,
        rateApplied: data.rateApplied,
        pagesToPrint: data.pagesToPrint,
        pricingSnapshot: data.pricingSnapshot ?? null,
        isDemo,
      })
      .returning();

    const orderId = newOrderRef(inserted.id);
    const [finalRow] = await db
      .update(orders)
      .set({ orderId, updatedAt: new Date() })
      .where(eq(orders.id, inserted.id))
      .returning();

    const result = finalRow ?? { ...inserted, orderId };
    await syncOrderToPrintJob(result);
    return result;
  } catch (err) {
    if (process.env.NODE_ENV === "production" && !isDemo) {
      console.error("[orders] Database failure creating production order:", err);
      throw new Error(`Database unavailable for order creation: ${(err as Error).message}`);
    }

    console.warn("[orders] Database insert unavailable, using resilient fallback store:", (err as Error).message);
    const memId = nextMemoryId++;
    const orderId = newOrderRef(memId);
    const row: OrderRow = {
      id: memId,
      orderId,
      token: data.token,
      status: "created",
      docs: data.docs,
      pagesPerCopy: data.pagesPerCopy,
      copies: data.copies,
      colorMode: data.colorMode,
      paperSize: data.paperSize,
      sides: data.sides,
      orientation: data.orientation,
      pagesPerSheet,
      physicalSheets,
      billingBasis,
      amount: data.amount,
      amountPaise,
      rateApplied: data.rateApplied,
      pagesToPrint: data.pagesToPrint,
      pricingSnapshot: data.pricingSnapshot ?? null,
      cashfreeOrderId: null,
      cashfreePaymentId: null,
      paidAt: null,
      pin: null,
      pinHash: null,
      pinAttempts: 0,
      pinLockedUntil: null,
      expiresAt: new Date(Date.now() + 24 * 3600 * 1000),
      deviceId: "PB-K01",
      printerUsed: data.colorMode === "color" ? "canon_gx6170" : "kyocera_pa3500x",
      fallbackPrinter: null,
      cupsJobId: null,
      fallbackCupsJobId: null,
      printStartedAt: null,
      printClaimedAt: null,
      pagesPrinted: 0,
      sheetsPrinted: 0,
      sheetsAttempted: 0,
      sheetsConfirmed: 0,
      printBaseline: 0,
      fallbackAt: null,
      completedAt: null,
      failureReason: null,
      cashfreeSessionId: null,
      paymentMethod: null,
      paidAmountPaise: null,
      cashfreeRefundId: null,
      refundStatus: "NOT_REQUIRED",
      refundedAmount: 0,
      refundableAmount: 0,
      filesDeleted: false,
      filesDeletedAt: null,
      cleanupStatus: "PENDING",
      cleanupAttempts: 0,
      cleanupError: null, cleanupNextAt: null, cleanupClaimedUntil: null, gatewayOrderId: null,
      lastReconciledAt: null,
      reconciliationNotes: null,
      deletedAt: null,
      isDemo: true, // Always allow demo printing for local fallback
      createdAt: new Date(),
      updatedAt: new Date(),
    };
    memoryOrders.set(orderId, row);
    return row;
  }
}

export async function findByOrderId(orderId: string): Promise<OrderRow | null> {
  await ensureSeed();

  try {
    const [o] = await db.select().from(orders).where(eq(orders.orderId, orderId));
    if (o) return o.isDemo ? advance(o) : o;
  } catch (err) {
    if (process.env.NODE_ENV === "production") {
      console.error("[orders] Database error in findByOrderId:", err);
      throw err;
    }
  }

  const mem = memoryOrders.get(orderId);
  if (mem) return advance(mem);
  return null;
}

export async function findByToken(orderId: string, token: string): Promise<OrderRow | null> {
  await ensureSeed();

  try {
    const [o] = await db
      .select()
      .from(orders)
      .where(and(eq(orders.orderId, orderId), eq(orders.token, token)));
    if (o) return o.isDemo ? advance(o) : o;
  } catch (err) {
    if (process.env.NODE_ENV === "production") {
      console.error("[orders] Database error in findByToken:", err);
      throw err;
    }
  }

  const mem = memoryOrders.get(orderId);
  if (mem && (mem.token === token || mem.isDemo)) return advance(mem);
  return null;
}

export async function updateOrderPaymentState(params: {
  orderId: string;
  cashfreeOrderId: string;
  status?: typeof orders.$inferSelect["status"];
}): Promise<OrderRow | null> {
  const status = params.status ?? "pending_payment";

  try {
    // Guarded: only an UNPAID order may enter the payment states. The old unconditional UPDATE could
    // drag a paid / printing / refunded order back to pending_payment when create-order was replayed.
    const res = await transitionOrder({
      orderId: params.orderId,
      to: status,
      actor: "system:payment",
      reason: "payment_state",
      from: [...PAYABLE_STATUSES], // AND status IN (PAYABLE): never touch an order that is paid or later
      set: { cashfreeOrderId: params.cashfreeOrderId },
    });
    if (res.ok && res.noop && ["created", "pending_payment", "payment_pending", "payment_failed"].includes(res.order.status)) {
      // Same status: the idempotent no-op skips `set`, but a fresh gateway order id must still be stored.
      const [u] = await db
        .update(orders)
        .set({ cashfreeOrderId: params.cashfreeOrderId, updatedAt: new Date() })
        .where(and(eq(orders.orderId, params.orderId), eq(orders.status, res.order.status)))
        .returning();
      if (u) {
        await syncOrderToPrintJob(u);
        return u;
      }
    }
    if (res.ok) return res.order;
    if (res.code === "invalid_transition" || res.code === "stale") {
      console.warn(`[orders] updateOrderPaymentState refused for ${params.orderId}: ${res.message}`);
      const [cur] = await db.select().from(orders).where(eq(orders.orderId, params.orderId));
      return cur ?? null;
    }
  } catch (err) {
    if (process.env.NODE_ENV === "production") {
      console.error("[orders] Database error in updateOrderPaymentState:", err);
      throw err;
    }
  }

  const mem = memoryOrders.get(params.orderId);
  if (mem) {
    mem.cashfreeOrderId = params.cashfreeOrderId;
    mem.status = status;
    mem.updatedAt = new Date();
    return mem;
  }
  return null;
}

export async function markOrderPaid(params: {
  orderId: string;
  paymentId: string;
  pin: string;
  paymentMethod?: string;
}): Promise<OrderRow> {
  const now = new Date();
  const expiresAt = expiryFromNow();
  const pinHash = hashPin(params.pin);

  try {
    const u = await db.transaction(async (tx) => {
      const [prior] = await tx.select({ status: orders.status }).from(orders).where(eq(orders.orderId, params.orderId)).for("update");
      const [row] = await tx
        .update(orders)
        .set({
          status: "paid",
          pin: params.pin,
          pinHash,
          pinAttempts: 0,
          pinLockedUntil: null,
          cashfreePaymentId: params.paymentId,
          paymentMethod: params.paymentMethod ?? "upi",
          paidAt: now,
          expiresAt,
          updatedAt: now,
        })
        // Atomic guard: only an unpaid order can become paid. Webhook, verify,
        // order polling and reconciliation all call this concurrently; without the
        // guard each call issued a new PIN, and finished/refunded orders were reset
        // to `paid` (reprint after refund).
        .where(and(eq(orders.orderId, params.orderId), inArray(orders.status, [...PAYABLE_STATUSES])))
        .returning();
      if (row) {
        await drizzleTransitionStore(tx as unknown as OrdersTx).audit(
          settlementAudit({ orderId: row.orderId, from: prior?.status ?? "unknown", source: "mark_order_paid", paymentId: params.paymentId }),
        );
      }
      return row;
    });
    if (u) {
      await syncOrderToPrintJob(u);
      return u;
    }
    // Already paid (or further along): idempotent no-op, keep the existing PIN.
    const [current] = await db.select().from(orders).where(eq(orders.orderId, params.orderId));
    if (current) return current;
  } catch (err) {
    if (process.env.NODE_ENV === "production") {
      console.error("[orders] Database error in markOrderPaid:", err);
      throw err;
    }
  }

  const mem = memoryOrders.get(params.orderId);
  if (mem && !canMarkPaid(mem.status)) return mem;
  if (mem) {
    mem.status = "paid";
    mem.pin = params.pin;
    mem.pinHash = pinHash;
    mem.pinAttempts = 0;
    mem.pinLockedUntil = null;
    mem.cashfreePaymentId = params.paymentId;
    mem.paidAt = now;
    mem.expiresAt = expiresAt;
    mem.updatedAt = now;
    return mem;
  }

  throw new Error("Order not found to mark as paid");
}

export type SettleResult = { order: OrderRow; transitioned: boolean };

/**
 * Single settlement path for a payment that has ALREADY been confirmed and
 * amount-checked by the caller (webhook / verify / poll / reconciliation).
 *
 * - One atomic UPDATE guarded by PAYABLE_STATUSES: only one concurrent caller
 *   transitions the order and issues a PIN; everyone else gets
 *   `transitioned: false` and the existing row (no second PIN, no reset of
 *   completed/refunded/failed orders).
 * - The payment_transactions row is written in the same transaction and only by
 *   the caller that transitioned, so duplicates cannot create extra rows.
 * - If two orders race for the same PIN, the active-PIN unique index
 *   (drizzle/manual/payments-001-active-pin-unique.sql) rejects one insert and
 *   we retry with a fresh PIN. Without that index the race is still possible
 *   (generatePin only checks, it does not reserve).
 */
export async function settleConfirmedPayment(params: {
  orderId: string;
  paymentId: string;
  paymentMethod?: string;
  amountPaise: number;
  source: "webhook" | "verify" | "poll" | "reconciliation" | "simulation";
  webhookPayload?: Record<string, unknown>;
}): Promise<SettleResult> {
  const tried = new Set<string>();
  for (let attempt = 0; attempt < 6; attempt++) {
    const pin = await generatePin(tried);
    try {
      return await settleOnce(params, pin);
    } catch (err) {
      if (isActivePinUniqueViolation(err)) {
        tried.add(pin);
        continue;
      }
      throw err;
    }
  }
  throw new Error("Could not allocate a unique PIN after 6 attempts");
}

async function settleOnce(
  params: Parameters<typeof settleConfirmedPayment>[0],
  pin: string,
): Promise<SettleResult> {
  const now = new Date();
  const expiresAt = expiryFromNow();
  const pinHash = hashPin(pin);

  try {
    const out = await db.transaction(async (tx) => {
      // Row lock only to read the pre-transition status for the audit row; the guarded UPDATE below stays the
      // single atomic CAS (status IN PAYABLE) and the only thing that issues the PIN.
      const [prior] = await tx
        .select({ status: orders.status })
        .from(orders)
        .where(eq(orders.orderId, params.orderId))
        .for("update");
      const [u] = await tx
        .update(orders)
        .set({
          status: "paid",
          pin,
          pinHash,
          pinAttempts: 0,
          pinLockedUntil: null,
          cashfreePaymentId: params.paymentId,
          paymentMethod: params.paymentMethod ?? "upi",
          paidAmountPaise: params.amountPaise,
          paidAt: now,
          expiresAt,
          updatedAt: now,
        })
        .where(and(eq(orders.orderId, params.orderId), inArray(orders.status, [...PAYABLE_STATUSES])))
        .returning();
      if (!u) {
        const [current] = await tx.select().from(orders).where(eq(orders.orderId, params.orderId));
        return { order: current ?? null, transitioned: false };
      }
      // Same transaction as the UPDATE: audited iff the transition really happened (rolled back with it on a PIN collision).
      await drizzleTransitionStore(tx as unknown as OrdersTx).audit(
        settlementAudit({ orderId: u.orderId, from: prior?.status ?? "unknown", source: params.source, paymentId: params.paymentId }),
      );
      await tx
        .insert(paymentTransactions)
        .values({
          orderId: u.orderId,
          cashfreeOrderId: u.cashfreeOrderId ?? "",
          cashfreePaymentId: params.paymentId,
          status: "success",
          amount: u.amount,
          amountPaise: params.amountPaise,
          currency: "INR",
          paymentMethod: params.paymentMethod ?? "upi",
          signatureVerified: params.source === "webhook",
          webhookReceivedAt: params.source === "webhook" ? now : null,
          webhookPayload: params.webhookPayload ?? { source: params.source },
          processedAt: now,
        })
        .onConflictDoNothing();
      return { order: u, transitioned: true };
    });
    if (out.order) {
      if (out.transitioned) await syncOrderToPrintJob(out.order);
      return { order: out.order, transitioned: out.transitioned };
    }
  } catch (err) {
    if (isActivePinUniqueViolation(err)) throw err;
    if (process.env.NODE_ENV === "production") {
      console.error("[orders] Database error in settleConfirmedPayment:", err);
      throw err;
    }
  }

  // Non-production in-memory fallback only.
  const mem = memoryOrders.get(params.orderId);
  if (!mem) throw new Error("Order not found to mark as paid");
  const transitioned = canMarkPaid(mem.status);
  const order = await markOrderPaid({ orderId: params.orderId, paymentId: params.paymentId, pin, paymentMethod: params.paymentMethod });
  return { order, transitioned };
}

/**
 * Records a failed/expired payment: only pending_payment / payment_pending orders
 * move to payment_failed (never paid or later). `payment_failed` stays payable,
 * so a later confirmed success on the same Cashfree order can still settle.
 * Returns true if the order transitioned.
 */
export async function markPaymentFailed(params: {
  orderId: string;
  cfPaymentId?: string;
  paymentStatus: string;
}): Promise<boolean> {
  const now = new Date();
  const row = await db.transaction(async (tx) => {
    // Central writer: transition-table check + audit row + status CAS, inside this transaction.
    const res = await transitionOrder(
      {
        orderId: params.orderId,
        to: "payment_failed",
        from: ["pending_payment", "payment_pending"],
        actor: "system:payment",
        reason: "payment_failed",
        details: { paymentStatus: params.paymentStatus, ...(params.cfPaymentId ? { paymentId: params.cfPaymentId } : {}) },
        now,
      },
      tx as unknown as OrdersTx,
    );
    const u = res.ok && !res.noop ? res.order : undefined;
    if (u && params.cfPaymentId) {
      await tx
        .insert(paymentTransactions)
        .values({
          orderId: u.orderId,
          cashfreeOrderId: u.cashfreeOrderId ?? "",
          cashfreePaymentId: params.cfPaymentId,
          status: "failed",
          amount: u.amount,
          amountPaise: u.amountPaise,
          currency: "INR",
          webhookReceivedAt: now,
          webhookPayload: { paymentStatus: params.paymentStatus },
        })
        .onConflictDoNothing();
    }
    return u ?? null;
  });
  if (row) await syncOrderToPrintJob(row);
  return Boolean(row);
}

export async function findOrderByPin(pin: string): Promise<OrderRow | null> {
  await ensureSeed();
  const hashed = hashPin(pin);

  try {
    const [o] = await db
      .select()
      .from(orders)
      .where(
        and(
          or(eq(orders.pin, pin), eq(orders.pinHash, hashed)),
          eq(orders.status, "paid"),
          // A demo order (PIN 4827) was seeded into production by earlier builds.
          isProduction() ? eq(orders.isDemo, false) : undefined,
        ),
      )
      .orderBy(desc(orders.id));
    if (o) return o;
    if (isProduction()) return null;
  } catch (err) {
    if (process.env.NODE_ENV === "production") {
      console.error("[orders] Database error in findOrderByPin:", err);
      throw err;
    }
  }

  for (const o of memoryOrders.values()) {
    if (
      (o.pin === pin || o.pinHash === hashed) &&
      o.status === "paid"
    ) {
      return o;
    }
}
  return null;
}

export async function recordFailedPinAttempt(orderId: string): Promise<{ locked: boolean; lockedUntil?: Date }> {
  try {
    const [order] = await db.select().from(orders).where(eq(orders.orderId, orderId));
    if (!order) return { locked: false };

    const newAttempts = (order.pinAttempts ?? 0) + 1;
    let lockedUntil: Date | null = null;
    if (newAttempts >= 5) {
      lockedUntil = new Date(Date.now() + 15 * 60 * 1000); // 15-minute lock
    }

    await db
      .update(orders)
      .set({
        pinAttempts: newAttempts,
        pinLockedUntil: lockedUntil,
        updatedAt: new Date(),
      })
      .where(eq(orders.orderId, orderId));

    return { locked: !!lockedUntil, lockedUntil: lockedUntil ?? undefined };
  } catch {
    return { locked: false };
  }
}

export async function updateOrderStatus(orderId: string, status: typeof orders.$inferSelect["status"]): Promise<OrderRow | null> {
  try {
    const res = await transitionOrder({ orderId, to: status, actor: "system:orders", reason: "updateOrderStatus" });
    if (res.ok) return res.order;
    if (res.code === "invalid_transition" || res.code === "stale") {
      const [cur] = await db.select().from(orders).where(eq(orders.orderId, orderId));
      // Local demo simulation only (paid -> printing without a device). Never in production, never a real order.
      if (cur?.isDemo && !isProduction()) {
        const [u] = await db.update(orders).set({ status, updatedAt: new Date() }).where(eq(orders.orderId, orderId)).returning();
        if (u) {
          await syncOrderToPrintJob(u);
          return u;
        }
      }
      console.warn(`[orders] updateOrderStatus refused for ${orderId}: ${res.message}`);
      return cur ?? null;
    }
  } catch (err) {
    if (process.env.NODE_ENV === "production") {
      console.error("[orders] Database error in updateOrderStatus:", err);
      throw err;
    }
  }

  const mem = memoryOrders.get(orderId);
  if (mem) {
    mem.status = status;
    mem.updatedAt = new Date();
    return mem;
  }
  return null;
}

export async function listRecentOrders(limit = 50): Promise<OrderRow[]> {
  await ensureSeed();

  try {
    const list = await db.select().from(orders).orderBy(desc(orders.id)).limit(limit);
    if (list.length > 0) return list;
  } catch (err) {
    if (process.env.NODE_ENV === "production") {
      console.error("[orders] Database error in listRecentOrders:", err);
      throw err;
    }
  }

  return Array.from(memoryOrders.values())
    .sort((a, b) => b.id - a.id)
    .slice(0, limit);
}

// ─── Public order shape ───────────────────────────────────────────────────────

function currentDocument(o: OrderRow): string | null {
  const activeStatuses = ["printing", "fallback_printing", "failed", "fallback_pending"];
  if (!activeStatuses.includes(o.status)) return null;
  let pos = o.pagesPrinted % Math.max(1, o.pagesPerCopy);
  for (const d of (o.docs as OrderDoc[])) {
    if (pos < d.selected) return d.name;
    pos -= d.selected;
  }
  return (o.docs as OrderDoc[])[o.docs.length - 1]?.name ?? null;
}

export function toPublic(o: OrderRow, withPin: boolean) {
  const docs = (o.docs as OrderDoc[]) || [];
  const showPin = withPin && (o.status === "paid" || o.status === "pin_accepted");
  const progress = o.pagesToPrint ? Math.round((o.pagesPrinted / o.pagesToPrint) * 100) : 0;

  return {
    orderId:          o.orderId,
    status:           o.status,
    docs:             docs.map((d) => ({
      name:     d.name,
      pages:    d.pages,
      selected: d.selected,
      range:    d.range,
      size:     d.size,
    })),
    pagesPerCopy:     o.pagesPerCopy,
    copies:           o.copies,
    colorMode:        o.colorMode as "bw" | "color",
    paperSize:        o.paperSize,
    sides:            o.sides as "single" | "double",
    orientation:      o.orientation,
    pagesPerSheet:    o.pagesPerSheet ?? 1,
    physicalSheets:   o.physicalSheets ?? Math.ceil(o.pagesToPrint / (o.pagesPerSheet ?? 1)),
    billingBasis:     o.billingBasis ?? "sheet",
    amount:           o.amount,
    amountPaise:      o.amountPaise ?? Math.round(o.amount * 100),
    totalPages:       o.pagesToPrint,
    pagesPrinted:     o.pagesPrinted,
    sheetsPrinted:    o.sheetsPrinted ?? 0,
    pagesRemaining:   Math.max(0, o.pagesToPrint - o.pagesPrinted),
    progress,
    // Server-side age of the print, so every screen estimates from the same clock (src/lib/print-progress.ts).
    printingForMs:    o.printStartedAt ? Math.max(0, Date.now() - new Date(o.printStartedAt).getTime()) : null,
    expectedPrintMs:  expectedPrintMs({ totalPages: o.pagesToPrint, pagesPerSheet: o.pagesPerSheet ?? 1, colorMode: o.colorMode }),
    currentDocument:  currentDocument(o),
    failureReason:    o.failureReason,
    refundStatus:     o.refundStatus ?? "NOT_REQUIRED",
    refundedAmount:   o.refundedAmount ?? 0,
    refundableAmount: o.refundableAmount ?? 0,
    cleanupStatus:    o.cleanupStatus ?? "PENDING",
    filesDeleted:     o.filesDeleted,
    pin:              showPin ? o.pin : null,
    paidAt:           o.paidAt,
    expiresAt:        o.expiresAt,
    completedAt:      o.completedAt,
  };
}

export type PublicOrder = ReturnType<typeof toPublic>;

// ─── Device / kiosk state ─────────────────────────────────────────────────────

export async function getDevicePrinterStatus(deviceId: string) {
  try {
    const [d] = await db.select().from(devices).where(eq(devices.id, deviceId));
    if (d) {
      return {
        kyoceraReady:    d.kyoceraReady ?? false,
        canonReady:      d.canonReady ?? false,
        maintenanceMode: d.maintenanceMode,
        lastHeartbeat:   d.lastHeartbeat,
      };
    }
  } catch {
    /* fallback to memory */
  }

  const mem = memoryDevices.get(deviceId);
  if (mem) {
    return {
      kyoceraReady:    mem.kyoceraReady ?? true,
      canonReady:      mem.canonReady ?? true,
      maintenanceMode: mem.maintenanceMode,
      lastHeartbeat:   mem.lastHeartbeat,
    };
  }

  return {
    kyoceraReady:    true,
    canonReady:      true,
    maintenanceMode: false,
    lastHeartbeat:   new Date(),
  };
}

export async function setDeviceMaintenance(deviceId: string, maintenanceMode: boolean) {
  try {
    await db
      .update(devices)
      .set({ maintenanceMode, updatedAt: new Date() })
      .where(eq(devices.id, deviceId));
  } catch {
    const mem = memoryDevices.get(deviceId);
    if (mem) {
      mem.maintenanceMode = maintenanceMode;
      mem.updatedAt = new Date();
    }
  }
}

// ─── Audit logging ────────────────────────────────────────────────────────────

export async function logAuditEvent(params: {
  eventType: typeof auditEvents.$inferInsert["eventType"];
  orderId?: string;
  deviceId?: string;
  actorId?: string;
  details?: Record<string, unknown>;
  ipAddress?: string;
}) {
  try {
    await db.insert(auditEvents).values({
      eventType:  params.eventType,
      orderId:    params.orderId,
      deviceId:   params.deviceId,
      actorId:    params.actorId,
      details:    params.details,
      ipAddress:  params.ipAddress,
    });
  } catch {
    // Fail silently in memory fallback mode
  }
}


const RESERVATION_STALE_MS = 2 * 60_000;

/**
 * Failed PIN lookups across ALL clients in the last `windowMs`.
 * Stored in audit_events, so it survives restarts and cannot be dodged by
 * spoofing X-Forwarded-For. Throws on DB error so callers fail closed.
 */
export async function countRecentPinFailures(windowMs: number): Promise<number> {
  const since = new Date(Date.now() - windowMs);
  // A reservation row that is still `attempt_reserved` after RESERVATION_STALE_MS was never finalised (the request
  // crashed between reserve and outcome), so it counts as a failure. Fresh ones are in-flight and not counted yet.
  const staleBefore = new Date(Date.now() - RESERVATION_STALE_MS);
  const [row] = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(auditEvents)
    .where(
      and(
        eq(auditEvents.eventType, "pin_verified"),
        gt(auditEvents.createdAt, since),
        or(
          sql`${auditEvents.details}->>'outcome' = 'failed_not_found'`,
          and(sql`${auditEvents.details}->>'outcome' = 'attempt_reserved'`, lt(auditEvents.createdAt, staleBefore)),
        ),
      ),
    );
  return row?.n ?? 0;
}
