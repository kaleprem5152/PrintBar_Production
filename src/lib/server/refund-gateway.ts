import "server-only";
import { and, desc, eq, inArray, isNotNull, notLike, or, sql } from "drizzle-orm";
import { db } from "@/db";
import { orders, printJobs, refundTransactions, refunds } from "@/db/schema";
import { audit } from "@/lib/api";
import { applyRefundStatus } from "@/lib/refunds";
import { isCashfreeConfigured, listCashfreeRefunds } from "./cashfree";
import { logAuditEvent, syncOrderToPrintJob } from "./orders";
import { ACTIVE_REFUND_STATUSES, ADMIN_ACTIVE_REFUND_STATUSES, isForeignPaymentRefund, isPgUniqueViolation, matchRefundRow, normaliseRefundStatus, planRefundTransition } from "./payments-core";
import { applyRefundCompletionToOrder, markOrderRefundInFlight } from "./refunds";

/** The Cashfree refund entity, as delivered by the webhook and by GET /orders/{order_id}/refunds. */
export type GatewayRefund = {
  cf_refund_id?: unknown;
  refund_id?: unknown;
  cf_payment_id?: unknown;
  refund_amount?: unknown;
  refund_status?: unknown;
  refund_note?: unknown;
  status_description?: unknown;
  created_at?: unknown;
  processed_at?: unknown;
};

type Tx = Parameters<typeof applyRefundCompletionToOrder>[0];
const str = (v: unknown) => (v == null ? "" : String(v));
const dateOr = (v: unknown, fallback: Date) => {
  const d = new Date(str(v));
  return v != null && Number.isFinite(d.getTime()) ? d : fallback;
};

/**
 * Records what Cashfree says about ONE refund, whichever way we learned it (webhook, scheduled check, admin button).
 * Idempotent and monotonic: a done refund is never downgraded and repeats change nothing.
 *  1. known in refund_transactions -> move that row forward
 *  2. known in the admin `refunds` -> applyRefundStatus
 *  3. unknown to both              -> it was made in the Cashfree dashboard: record it, so admin shows it
 */
export async function applyGatewayRefund(orderId: string, refund: GatewayRefund, source: string): Promise<boolean> {
  const gw = normaliseRefundStatus(refund.refund_status);
  const now = new Date();
  const cfId = str(refund.cf_refund_id);
  const merchantId = str(refund.refund_id);

  const rows = await db.select().from(refundTransactions).where(eq(refundTransactions.orderId, orderId));
  const row = matchRefundRow(rows, refund);
  if (row) {
    const plan = planRefundTransition(row.status, gw);
    if (plan === "apply_success") {
      const amount = Number(refund.refund_amount);
      const completed = Number.isFinite(amount) && amount > 0 ? Math.min(Math.round(amount), row.requestedAmount) : row.requestedAmount;
      const applied = await db.transaction(async (t) => {
        const tx = t as unknown as Tx;
        const [done] = await tx
          .update(refundTransactions)
          .set({ status: "REFUNDED", completedAmount: completed, completedAt: dateOr(refund.processed_at, now), updatedAt: now, failureReason: null })
          .where(and(eq(refundTransactions.id, row.id), inArray(refundTransactions.status, ["REFUND_REQUESTED", "REFUND_PROCESSING", "REFUND_FAILED", "PENDING"])))
          .returning();
        if (!done) return false; // a duplicate/concurrent delivery already applied it
        // Summed across both ledgers (never overwritten); the status move is a compare-and-set via transitionOrder.
        await applyRefundCompletionToOrder(tx, { orderId, now, actor: `system:refund-${source}`, reason: `refund ${row.cashfreeRefundId} success` });
        return true;
      });
      if (applied) await logAuditEvent({ eventType: "refund_completed", orderId, details: { cfRefundId: row.cashfreeRefundId, amount: completed, source } });
      return applied;
    }
    if (plan === "apply_failed") {
      const [failed] = await db
        .update(refundTransactions)
        .set({ status: "REFUND_FAILED", failureReason: str(refund.status_description) || "Cashfree reported the refund as failed", updatedAt: now })
        .where(and(eq(refundTransactions.id, row.id), inArray(refundTransactions.status, ["REFUND_REQUESTED", "REFUND_PROCESSING", "PENDING"])))
        .returning();
      if (failed) await db.update(orders).set({ refundStatus: "REFUND_FAILED", updatedAt: now }).where(and(eq(orders.orderId, orderId), inArray(orders.refundStatus, ["REFUND_REQUESTED", "REFUND_PROCESSING"])));
      return !!failed;
    }
    return false;
  }

  const adminRows = await db.select().from(refunds).where(eq(refunds.jobId, orderId));
  const adminRow = adminRows.find((r) => (merchantId && r.refundRef === merchantId) || (cfId && r.gatewayRefundId === cfId));
  if (adminRow) {
    if (adminRow.status === "success" || (gw === "PROCESSING" && adminRow.status === "processing")) return false;
    if (gw !== "SUCCESS" && adminRow.status === "failed") return false;
    // Row-locked and terminal-state aware (success is never downgraded).
    const out = await applyRefundStatus(adminRow.id, gw === "SUCCESS" ? "success" : gw === "FAILED" ? "failed" : "processing", {
      gatewayRefundId: cfId || undefined,
      gatewayStatus: str(refund.refund_status) || undefined,
      message: str(refund.status_description) || undefined,
    });
    await audit({ user: null }, `refund.${source}`, "refund", adminRow.refundRef, { gatewayStatus: refund.refund_status ?? null });
    return !!out;
  }

  // Unknown refund. A failed one moved no money, so there is nothing to show.
  const rupees = Math.round(Number(refund.refund_amount));
  if (gw === "FAILED" || !cfId || !Number.isFinite(rupees) || rupees < 1) return false;
  try {
    const recorded = await db.transaction(async (t) => {
      const tx = t as unknown as Tx;
      const [ord] = await tx.select().from(orders).where(eq(orders.orderId, orderId)).for("update");
      // A second (duplicate) payment on the same order can be refunded on its own: the order itself stays paid.
      if (!ord || isForeignPaymentRefund(ord.cashfreePaymentId, refund.cf_payment_id)) return false;
      const own = merchantId.startsWith(`ref_${orderId}_`);
      await tx.insert(refundTransactions).values({
        orderId,
        cashfreePaymentId: str(refund.cf_payment_id) || ord.cashfreePaymentId || "",
        cashfreeRefundId: cfId,
        requestedAmount: rupees,
        completedAmount: gw === "SUCCESS" ? rupees : 0,
        reason: str(refund.refund_note).slice(0, 300) || (own ? "Automatic refund" : "Refunded in the Cashfree dashboard"),
        status: gw === "SUCCESS" ? "REFUNDED" : "REFUND_PROCESSING",
        initiatedBy: own ? "system" : "cashfree_dashboard",
        idempotencyKey: `idemp_${merchantId || cfId}`,
        cfResponse: { refundId: merchantId || cfId, cfRefundId: cfId, refundStatus: str(refund.refund_status), adoptedFrom: source },
        createdAt: dateOr(refund.created_at, now),
        updatedAt: now,
        completedAt: gw === "SUCCESS" ? dateOr(refund.processed_at, now) : null,
      });
      const p = { orderId, now, actor: `system:refund-${source}`, reason: `refund ${cfId} found at Cashfree` };
      if (gw === "SUCCESS") await applyRefundCompletionToOrder(tx, p);
      else await markOrderRefundInFlight(tx, { ...p, full: rupees * 100 >= (ord.paidAmountPaise || ord.amountPaise || ord.amount * 100) });
      return true;
    });
    if (recorded) await logAuditEvent({ eventType: gw === "SUCCESS" ? "refund_completed" : "refund_initiated", orderId, details: { cfRefundId: cfId, amount: rupees, source, foundAtGateway: true } });
    return recorded;
  } catch (err) {
    // Recorded concurrently, or another refund of this order is still in flight: the next check picks it up.
    if (isPgUniqueViolation(err)) return false;
    throw err;
  }
}

/** Ask Cashfree for every refund of one order and record what changed. Throws when Cashfree cannot be reached. */
export async function syncOrderRefunds(orderId: string, source = "sync"): Promise<number> {
  let changed = 0;
  for (const r of await listCashfreeRefunds(orderId)) if (await applyGatewayRefund(orderId, r, source)) changed++;
  if (changed) await syncOrderToPrintJob(orderId);
  return changed;
}

/** Re-project orders whose admin job row does not show the refund yet (rows written before this was fixed). */
async function repairRefundMirrors(): Promise<number> {
  const stale = await db
    .select({ orderId: orders.orderId })
    .from(orders)
    .innerJoin(printJobs, eq(printJobs.id, orders.orderId))
    .where(
      or(
        and(eq(orders.refundStatus, "REFUNDED"), sql`${printJobs.paymentStatus} <> 'refunded'`),
        and(eq(orders.refundStatus, "PARTIALLY_REFUNDED"), sql`(${printJobs.paymentStatus} not in ('refunded','partially_refunded') or ${printJobs.status} = 'refund_pending')`),
        and(eq(orders.refundStatus, "REFUND_FAILED"), eq(orders.status, "refund_pending"), eq(printJobs.status, "refund_pending")),
      ),
    )
    .limit(200);
  for (const s of stale) await syncOrderToPrintJob(s.orderId);
  return stale.length;
}

/**
 * Bring PrintBar in line with Cashfree.
 *   - "open": orders with a refund in flight on either ledger, or sitting in refund_pending
 *   - "all" : also every order paid in the last `days` days, which finds refunds made in the Cashfree dashboard
 * Never creates a refund. One unreachable order does not stop the rest.
 */
export async function syncRefunds(opts: { scope: "open" | "all"; days?: number; limit?: number }): Promise<{ checked: number; updated: number; failed: number }> {
  const out = { checked: 0, updated: await repairRefundMirrors(), failed: 0 };
  if (!isCashfreeConfigured()) return out;
  const open = or(
    eq(orders.status, "refund_pending"),
    sql`exists (select 1 from ${refundTransactions} where ${refundTransactions.orderId} = ${orders.orderId} and ${inArray(refundTransactions.status, [...ACTIVE_REFUND_STATUSES, "PENDING"])})`,
    sql`exists (select 1 from ${refunds} where ${refunds.jobId} = ${orders.orderId} and ${inArray(refunds.status, [...ADMIN_ACTIVE_REFUND_STATUSES])})`,
  );
  const recent = and(isNotNull(orders.paidAt), sql`${orders.refundStatus} <> 'REFUNDED'`, sql`${orders.paidAt} >= (now() at time zone 'UTC') - make_interval(days => ${opts.days ?? 30}::int)`);
  const list = await db
    .select({ orderId: orders.orderId })
    .from(orders)
    .where(and(eq(orders.isDemo, false), isNotNull(orders.cashfreeOrderId), notLike(orders.cashfreeOrderId, "sim\\_%"), opts.scope === "all" ? or(open, recent) : open))
    .orderBy(desc(open!), desc(orders.id))
    .limit(opts.limit ?? 200);

  let next = 0;
  const worker = async () => {
    while (next < list.length) {
      const { orderId } = list[next++];
      out.checked++;
      try {
        out.updated += await syncOrderRefunds(orderId);
      } catch (e) {
        out.failed++;
        console.warn(`[refund-sync] ${orderId}:`, (e as Error).message);
      }
    }
  };
  await Promise.all(Array.from({ length: 4 }, worker));
  return out;
}
