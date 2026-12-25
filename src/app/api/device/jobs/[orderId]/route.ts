/**
 * PATCH /api/device/jobs/[orderId]  — Report printing progress for a specific attempt
 * POST  /api/device/jobs/[orderId]  — processing, attempt, bind, complete, reconcile, fail, or fallback actions
 *
 * Production Hardened (Print-Attempt Identity & CUPS Ownership Spec):
 * - Every print attempt has a unique backend-generated attemptId
 * - Progress & completion resolve strictly by attemptId (never by orderId+deviceId alone or .limit(1))
 * - CUPS job ID must be bound to an attempt before progress or completion events are accepted
 * - Unique DB constraint enforces 1-to-1 ownership between (deviceId, cupsJobId) and attempt
 * - Late events from failed/superseded/completed attempts cannot modify newer attempts or order state
 * - Partial completion is routed to refund_pending / requires_manual_review (never marked completed)
 * - Paper inventory & fleet statistics deduct strictly from the attempt's validated actual printer,
 *   atomically and at most once per attempt (lib/server/paper-deduct.ts)
 * - Fail-closed durable event idempotency via device_events
 *
 * State-machine rules (docs/ORDER_STATE_MACHINE.md):
 * - Every order status change goes through transitionOrder() INSIDE the transaction, after the order row
 *   was locked FOR UPDATE and its CURRENT status checked. No update trusts a status read made earlier,
 *   and every UPDATE is a compare-and-set whose affected row is checked.
 * - A previous print attempt may only be superseded / replaced by a fallback when it is PROVABLY unstarted
 *   (queued, no CUPS job bound, nothing confirmed). Otherwise the order goes to requires_manual_review;
 *   it is never reprinted on another printer automatically.
 */
import "server-only";
import { and, eq, inArray } from "drizzle-orm";
import { randomBytes } from "crypto";
import { db } from "@/db";
import {
  devices,
  orders,
  devicePrintJobs,
  deviceEvents,
  printers as adminPrinters,
  refundTransactions,
  refunds as adminRefunds,
} from "@/db/schema";
import { cupsNumberWasReused, evaluateReconcile } from "@/lib/server/print-reconcile";
import { authenticateDevice } from "@/lib/server/device-auth";
import { logAuditEvent, syncOrderToPrintJob, transitionOrder } from "@/lib/server/orders";
import { attemptProvablyUnstarted, canonFallbackBlocker, failNeedsManualReview, isOrderStatus, sheetsForPages, type OrderStatus } from "@/lib/server/order-state";
import { deductPaperForAttempt } from "@/lib/server/paper-deduct";
import { isCanonPrinter } from "@/lib/server/paper-sync";
import { cleanupOrderFiles } from "@/lib/server/files";
import { calculateRefundAmount, executeOrderRefund } from "@/lib/server/refunds";

export const dynamic = "force-dynamic";

type Params = { params: Promise<{ orderId: string }> };
type DbTx = Parameters<Parameters<typeof db.transaction>[0]>[0];
type OrderRow = typeof orders.$inferSelect;
type AttemptRow = typeof devicePrintJobs.$inferSelect;

/** Order statuses in which a print may legitimately be in flight on a device. */
const LIVE_ORDER_STATES = ["queued", "claimed", "processing", "printing", "fallback_pending", "fallback_printing"] as const;
/** Order statuses from which a device may report a failure. */
const FAILABLE_ORDER_STATES = ["pin_accepted", ...LIVE_ORDER_STATES] as const;
/** Order statuses in which a device failure report is moot (already decided); acknowledged and ignored. */
const SETTLED_ORDER_STATES = ["completed", "failed", "refund_pending", "refunded", "cancelled", "requires_manual_review"] as const;

const isLive = (s: string) => (LIVE_ORDER_STATES as readonly string[]).includes(s);

class OrderStateError extends Error {
  constructor(
    readonly code: string,
    readonly current: string | undefined,
    message: string,
  ) {
    super(message);
  }
}

function conflictResponse(err: unknown): Response | null {
  if (err instanceof OrderStateError) {
    const status = err.code === "order_not_found" ? 404 : 409;
    return Response.json({ error: err.message, code: err.code, status: err.current }, { status });
  }
  return null;
}

function normalizePrinter(raw?: unknown): "kyocera_pa3500x" | "canon_gx6170" | null {
  if (typeof raw !== "string") return null;
  const v = raw.trim().toLowerCase();
  if (v === "kyocera_pa3500x" || v === "printbar-kyocera" || v === "kyocera") return "kyocera_pa3500x";
  if (v === "canon_gx6170" || v === "printbar-canon" || v === "canon") return "canon_gx6170";
  return null;
}

function isPgUniqueViolation(err: unknown): boolean {
  const e = err as { code?: string; cause?: { code?: string } };
  return e?.code === "23505" || e?.cause?.code === "23505";
}

async function checkEventIdempotency(eventId: string) {
  try {
    const [ev] = await db
      .select()
      .from(deviceEvents)
      .where(eq(deviceEvents.eventId, eventId));
    return { ok: true as const, existing: ev ?? null };
  } catch (dbErr) {
    console.error(`[jobs] Durable event lookup failed for eventId ${eventId}:`, (dbErr as Error).message);
    return {
      ok: false as const,
      response: Response.json(
        { error: "Durable idempotency store unavailable. Request rejected to prevent duplicate operations.", eventId },
        { status: 503 }
      ),
    };
  }
}

/** Lock the order row (this device's order only) for the rest of the transaction and return its CURRENT state. */
async function lockOrder(tx: DbTx, orderId: string, deviceId: string): Promise<OrderRow> {
  const [row] = await tx
    .select()
    .from(orders)
    .where(and(eq(orders.orderId, orderId), eq(orders.deviceId, deviceId)))
    .for("update");
  if (!row) throw new OrderStateError("order_not_found", undefined, "Order not found or device mismatch.");
  return row;
}

/** transitionOrder inside the caller's transaction; an invalid/stale transition aborts it with a 409. */
async function moveOrder(
  tx: DbTx,
  req: Parameters<typeof transitionOrder>[0],
): Promise<{ order: OrderRow; from: string; noop: boolean }> {
  const res = await transitionOrder(req, tx as unknown as Parameters<typeof transitionOrder>[1]);
  if (!res.ok) throw new OrderStateError(`order_${res.code}`, res.current, res.message);
  return { order: res.order, from: res.from, noop: res.noop };
}

/**
 * Cannot prove the earlier attempt never printed: park the order for a human (never auto reprint, never auto refund).
 * Flags the attempts so any late event from the device is rejected, and keeps the PIN released.
 */
async function forceManualReview(tx: DbTx, order: OrderRow, deviceId: string, attemptIds: string[], reason: string, now: Date) {
  if (attemptIds.length) {
    await tx
      .update(devicePrintJobs)
      .set({ status: "manual_review", failedAt: now, failureReason: reason.slice(0, 300), cupsStatus: "manual_review" })
      .where(and(inArray(devicePrintJobs.attemptId, attemptIds), inArray(devicePrintJobs.status, ["queued", "printing"])));
  }
  const res = await transitionOrder(
    {
      orderId: order.orderId,
      to: "requires_manual_review",
      actor: `device:${deviceId}`,
      reason,
      set: {
        failureReason: reason.slice(0, 500),
        refundStatus: (order.refundStatus ?? "NOT_REQUIRED") === "NOT_REQUIRED" ? "REFUND_REQUIRES_REVIEW" : order.refundStatus,
      },
      now,
    },
    tx as unknown as Parameters<typeof transitionOrder>[1],
  );
  return res.ok;
}

// ─── PATCH: Attempt-scoped progress update ────────────────────────────────────

export async function PATCH(req: Request, ctx: Params) {
  const auth = await authenticateDevice(req);
  if (!auth.ok) return Response.json({ error: auth.error }, { status: 401 });

  const { orderId } = await ctx.params;
  const body = (await req.json().catch(() => ({}))) as {
    eventId?:      string;
    attemptId?:    string;
    printer?:      string;
    cupsJobId?:    string;
    pagesPrinted?: number;
    status?:       "processing" | "printing";
  };

  const eventId = body.eventId;
  if (!eventId || typeof eventId !== "string" || !/^[A-Za-z0-9_-]{8,64}$/.test(eventId)) {
    return Response.json({ error: "Missing or invalid progress eventId." }, { status: 400 });
  }

  const idem = await checkEventIdempotency(eventId);
  if (!idem.ok) return idem.response;
  if (idem.existing) {
    return Response.json({
      ok: true,
      acknowledged: true,
      eventId,
      duplicateEvent: true,
      ...(idem.existing.payload ?? {}),
    });
  }

  const [order] = await db
    .select()
    .from(orders)
    .where(and(eq(orders.orderId, orderId), eq(orders.deviceId, auth.deviceId!)));

  if (!order) return Response.json({ error: "Order not found or device mismatch." }, { status: 404 });

  // Require exact attempt identity, printer, and bound CUPS job ID
  const attemptId = typeof body.attemptId === "string" ? body.attemptId.trim() : "";
  if (!attemptId) {
    return Response.json({ error: "Explicit attemptId is required on progress events." }, { status: 400 });
  }

  const canonicalPrinter = normalizePrinter(body.printer);
  if (!canonicalPrinter) {
    return Response.json(
      { error: `Invalid or missing printer '${String(body.printer ?? "")}' for kiosk ${auth.deviceId}.` },
      { status: 400 }
    );
  }

  const cupsJobId = typeof body.cupsJobId === "string" ? body.cupsJobId.trim().slice(0, 100) : "";
  if (!cupsJobId) {
    return Response.json({ error: "Explicit cupsJobId is required on progress events." }, { status: 400 });
  }

  // Resolve exact attempt strictly by unique attemptId
  const [attempt] = await db
    .select()
    .from(devicePrintJobs)
    .where(eq(devicePrintJobs.attemptId, attemptId));

  if (!attempt || attempt.orderId !== orderId || attempt.deviceId !== auth.deviceId!) {
    return Response.json(
      { error: `Attempt '${attemptId}' not found for order '${orderId}' on device '${auth.deviceId}'.` },
      { status: 404 }
    );
  }

  if (attempt.printerName !== canonicalPrinter) {
    return Response.json(
      { error: `Printer mismatch for attempt '${attemptId}': recorded '${attempt.printerName}', got '${canonicalPrinter}'.` },
      { status: 422 }
    );
  }

  if (!attempt.cupsJobId) {
    return Response.json(
      { error: `Attempt '${attemptId}' has no persisted CUPS job ID yet. Bind CUPS job ID before sending progress.` },
      { status: 422 }
    );
  }

  if (attempt.cupsJobId !== cupsJobId) {
    return Response.json(
      { error: `CUPS job ID mismatch for attempt '${attemptId}': expected '${attempt.cupsJobId}', got '${cupsJobId}'.` },
      { status: 422 }
    );
  }

  if (!["queued", "printing"].includes(attempt.status)) {
    return Response.json(
      { error: `Attempt '${attemptId}' is already in state '${attempt.status}'; late progress rejected.` },
      { status: 409 }
    );
  }

  const now = new Date();
  const attemptMaxPages = attempt.pagesAttempted > 0 ? attempt.pagesAttempted : order.pagesToPrint;
  const requestedPages = typeof body.pagesPrinted === "number" ? Math.max(0, body.pagesPrinted) : attempt.pagesConfirmed;
  const monotonicAttemptPages = Math.max(attempt.pagesConfirmed || 0, Math.min(attemptMaxPages, requestedPages));
  const monotonicAttemptSheets = Math.max(attempt.sheetsConfirmed || 0, sheetsForPages(monotonicAttemptPages, order.pagesPerSheet || 1, order.sides));

  try {
    await db.transaction(async (tx) => {
      // The order's CURRENT status decides, not the read above: a late progress event must not revive an order
      // that completed, was refunded, cancelled or parked for review in the meantime.
      const locked = await lockOrder(tx, orderId, auth.deviceId!);
      if (!isLive(locked.status)) {
        throw new OrderStateError("order_not_live", locked.status, `Order is '${locked.status}'; late progress rejected.`);
      }

      await tx.insert(deviceEvents).values({
        eventId,
        orderId,
        deviceId: auth.deviceId!,
        action: "progress",
        payload: {
          attemptId,
          cupsJobId,
          printer: canonicalPrinter,
          pagesConfirmed: monotonicAttemptPages,
        },
      });

      const [progressed] = await tx
        .update(devicePrintJobs)
        .set({
          pagesConfirmed: monotonicAttemptPages,
          sheetsConfirmed: monotonicAttemptSheets,
          status: "printing",
          cupsStatus: "printing",
        })
        .where(and(eq(devicePrintJobs.attemptId, attemptId), inArray(devicePrintJobs.status, ["queued", "printing"])))
        .returning({ id: devicePrintJobs.id });
      if (!progressed) {
        throw new OrderStateError("attempt_not_active", locked.status, `Attempt '${attemptId}' is no longer active; late progress rejected.`);
      }

      // Aggregate monotonic confirmed pages across active/completed attempts
      const allAttempts = await tx
        .select()
        .from(devicePrintJobs)
        .where(eq(devicePrintJobs.orderId, orderId));

      const aggregatePages = Math.min(
        locked.pagesToPrint,
        allAttempts
          .filter((a) => ["printing", "completed", "partial"].includes(a.status))
          .reduce((acc, a) => acc + (a.attemptId === attemptId ? monotonicAttemptPages : (a.pagesConfirmed || 0)), 0)
      );

      const starting = ["queued", "claimed", "processing", "fallback_pending"].includes(locked.status);
      const to: OrderStatus = starting ? (locked.fallbackPrinter ? "fallback_printing" : "printing") : (locked.status as OrderStatus);
      await moveOrder(tx, {
        orderId,
        to,
        actor: `device:${auth.deviceId}`,
        reason: "progress",
        set: {
          pagesPrinted: Math.max(locked.pagesPrinted || 0, aggregatePages),
          ...(starting ? { printStartedAt: locked.printStartedAt || now } : {}),
        },
        now,
      });
    });
  } catch (dbErr) {
    const conflict = conflictResponse(dbErr);
    if (conflict) return conflict;
    console.error(`[jobs] Progress transaction failed for ${attemptId}:`, (dbErr as Error).message);
    return Response.json({ error: "Database unavailable while persisting progress." }, { status: 503 });
  }

  await syncOrderToPrintJob(orderId);

  return Response.json({
    ok: true,
    acknowledged: true,
    eventId,
    orderId,
    attemptId,
    cupsJobId,
    printer: canonicalPrinter,
    pagesPrinted: monotonicAttemptPages,
    status: "printing",
  });
}

// ─── POST: processing | attempt | bind | complete | fail | fallback ───────────

export async function POST(req: Request, ctx: Params) {
  const auth = await authenticateDevice(req, { queryDependent: true }); // ?action= selects the operation
  if (!auth.ok) return Response.json({ error: auth.error }, { status: 401 });

  const { orderId } = await ctx.params;
  const url = new URL(req.url);
  const action = url.searchParams.get("action");

  const [order] = await db
    .select()
    .from(orders)
    .where(and(eq(orders.orderId, orderId), eq(orders.deviceId, auth.deviceId!)));

  if (!order) return Response.json({ error: "Order not found or device mismatch." }, { status: 404 });

  const body = (await req.json().catch(() => ({}))) as Record<string, any>;
  const eventId = body.eventId;

  if (!eventId || typeof eventId !== "string" || !/^[A-Za-z0-9_-]{8,64}$/.test(eventId)) {
    return Response.json({ error: "Missing or invalid eventId." }, { status: 400 });
  }

  if (body.orderId && body.orderId !== orderId) {
    return Response.json(
      { error: `Order ID mismatch: URL '${orderId}', payload '${String(body.orderId)}'.` },
      { status: 422 }
    );
  }

  // ══════════════════════════════════════════════════════════════════════════
  // Action: Processing (pre-submission download state transition)
  // ══════════════════════════════════════════════════════════════════════════
  if (action === "processing") {
    const idem = await checkEventIdempotency(eventId);
    if (!idem.ok) return idem.response;
    if (idem.existing) {
      return Response.json({ ok: true, acknowledged: true, eventId, status: order.status, duplicateEvent: true });
    }

    const now = new Date();
    let resultingStatus = order.status as string;
    try {
      await db.transaction(async (tx) => {
        const locked = await lockOrder(tx, orderId, auth.deviceId!);
        await tx.insert(deviceEvents).values({
          eventId,
          orderId,
          deviceId: auth.deviceId!,
          action: "processing",
          payload: {},
        });
        resultingStatus = locked.status;
        if (locked.status === "queued" || locked.status === "claimed") {
          const r = await moveOrder(tx, { orderId, to: "processing", actor: `device:${auth.deviceId}`, reason: "download_started", now });
          resultingStatus = r.order.status;
        }
      });
    } catch (dbErr) {
      const conflict = conflictResponse(dbErr);
      if (conflict) return conflict;
      return Response.json({ error: `Database unavailable: ${(dbErr as Error).message}` }, { status: 503 });
    }

    await syncOrderToPrintJob(orderId);
    return Response.json({ ok: true, acknowledged: true, eventId, status: resultingStatus });
  }

  // ══════════════════════════════════════════════════════════════════════════
  // Action: Attempt (Create a new unique print attempt for retry/fallback/reroute)
  // ══════════════════════════════════════════════════════════════════════════
  if (action === "attempt") {
    const idem = await checkEventIdempotency(eventId);
    if (!idem.ok) return idem.response;
    if (idem.existing) {
      return Response.json({
        ok: true,
        acknowledged: true,
        eventId,
        duplicateEvent: true,
        ...(idem.existing.payload ?? {}),
      });
    }

    const canonicalPrinter = normalizePrinter(body.printer);
    if (!canonicalPrinter) {
      return Response.json(
        { error: `Printer '${String(body.printer ?? "")}' does not belong to kiosk ${auth.deviceId}.` },
        { status: 400 }
      );
    }

    const isFallback = Boolean(body.isFallback);
    const docId = typeof body.docId === "string" && body.docId.trim() ? body.docId.trim().slice(0, 100) : null;
    const supersedeAttemptId = typeof body.supersedeAttemptId === "string" ? body.supersedeAttemptId.trim() : null;
    const reason = typeof body.reason === "string" ? body.reason.slice(0, 300) : null;
    const pagesAttempted = Math.max(
      1,
      typeof body.pagesAttempted === "number" && body.pagesAttempted > 0 ? body.pagesAttempted : order.pagesToPrint
    );
    const sheetsAttempted = Math.max(1, sheetsForPages(pagesAttempted, order.pagesPerSheet || 1, order.sides));
    const now = new Date();

    let outcome: { kind: "created"; attempt: AttemptRow } | { kind: "manual_review"; reason: string };
    try {
      outcome = await db.transaction(async (tx) => {
        const locked = await lockOrder(tx, orderId, auth.deviceId!);
        if (!isLive(locked.status)) {
          throw new OrderStateError("order_not_live", locked.status, `Cannot create a print attempt for an order in state '${locked.status}'.`);
        }

        if (isFallback && canonicalPrinter === "canon_gx6170") {
          const blocker = await canonBlocker(tx, auth.deviceId!);
          if (blocker) throw new OrderStateError("fallback_blocked", locked.status, `Canon fallback refused: ${blocker}.`);
        }

        if (supersedeAttemptId) {
          const [prior] = await tx
            .select()
            .from(devicePrintJobs)
            .where(eq(devicePrintJobs.attemptId, supersedeAttemptId));

          if (!prior || prior.orderId !== orderId || prior.deviceId !== auth.deviceId!) {
            throw new Error(`SUPERSEDE_NOT_FOUND:${supersedeAttemptId}`);
          }

          // A printing attempt with a CUPS job bound (or any confirmed output) may already have put paper
          // out: never mark it superseded and queue another printer. A human decides.
          if (!attemptProvablyUnstarted(prior)) {
            const why = `supersede_unproven: attempt ${prior.attemptId} is '${prior.status}'${prior.cupsJobId ? ` with CUPS job ${prior.cupsJobId}` : ""} and cannot be proven unstarted`;
            await forceManualReview(tx, locked, auth.deviceId!, [prior.attemptId], why, now);
            return { kind: "manual_review" as const, reason: why };
          }

          if (prior.status === "queued") {
            const [sup] = await tx
              .update(devicePrintJobs)
              .set({
                status: "superseded",
                failedAt: now,
                failureReason: reason || "Superseded by retry or fallback attempt",
              })
              .where(and(eq(devicePrintJobs.attemptId, supersedeAttemptId), eq(devicePrintJobs.status, "queued"), eq(devicePrintJobs.pagesConfirmed, 0)))
              .returning({ id: devicePrintJobs.id });
            if (!sup) throw new OrderStateError("attempt_changed", locked.status, `Prior attempt '${supersedeAttemptId}' changed while superseding.`);
          }
        }

        const existingAttempts = await tx
          .select({ attemptNo: devicePrintJobs.attemptNo, jobRef: devicePrintJobs.jobRef })
          .from(devicePrintJobs)
          .where(eq(devicePrintJobs.orderId, orderId));

        const maxNo = existingAttempts.reduce((m, r) => Math.max(m, r.attemptNo || 0), 0);
        const jobRef = existingAttempts[0]?.jobRef || `JOB-${randomBytes(6).toString("hex").toUpperCase()}`;
        const attemptId = `ATT-${randomBytes(8).toString("hex").toUpperCase()}`;

        const [inserted] = await tx
          .insert(devicePrintJobs)
          .values({
            attemptId,
            orderId,
            attemptNo: maxNo + 1,
            docId,
            jobRef,
            deviceId: auth.deviceId!,
            printerName: canonicalPrinter,
            cupsJobId: null,
            status: "queued",
            isFallback,
            pagesAttempted,
            sheetsAttempted,
          })
          .returning();

        await tx.insert(deviceEvents).values({
          eventId,
          orderId,
          deviceId: auth.deviceId!,
          action: "attempt",
          payload: {
            attemptId: inserted.attemptId,
            attemptNo: inserted.attemptNo,
            printerName: canonicalPrinter,
            docId,
            isFallback,
          },
        });

        if (isFallback) {
          const [fb] = await tx
            .update(orders)
            .set({
              fallbackPrinter: canonicalPrinter,
              fallbackAt: now,
              updatedAt: now,
            })
            .where(and(eq(orders.orderId, orderId), inArray(orders.status, [...LIVE_ORDER_STATES])))
            .returning({ id: orders.id });
          if (!fb) throw new OrderStateError("order_not_live", locked.status, "Order left the live print states while creating the fallback attempt.");
        }

        return { kind: "created" as const, attempt: inserted };
      });
    } catch (err) {
      const conflict = conflictResponse(err);
      if (conflict) return conflict;
      const msg = (err as Error).message || "";
      if (msg.startsWith("SUPERSEDE_NOT_FOUND:")) {
        return Response.json({ error: `Prior attempt '${supersedeAttemptId}' not found for order.` }, { status: 404 });
      }
      if (isPgUniqueViolation(err)) {
        return Response.json({ error: "Concurrent attempt creation for this order; retry." }, { status: 409 });
      }
      console.error(`[jobs] Attempt creation failed for ${orderId}:`, msg);
      return Response.json({ error: "Database unavailable while creating print attempt." }, { status: 503 });
    }

    if (outcome.kind === "manual_review") {
      await logAuditEvent({ eventType: "print_failed", orderId, deviceId: auth.deviceId, details: { reason: outcome.reason, eventId, forced: "requires_manual_review" } });
      await syncOrderToPrintJob(orderId);
      return Response.json(
        { error: outcome.reason, code: "supersede_unproven", status: "requires_manual_review", requiresManualReview: true },
        { status: 409 }
      );
    }

    const createdAttempt = outcome.attempt;
    return Response.json({
      ok: true,
      acknowledged: true,
      eventId,
      attemptId: createdAttempt.attemptId,
      attemptNo: createdAttempt.attemptNo,
      docId: createdAttempt.docId,
      printerName: createdAttempt.printerName,
      status: createdAttempt.status,
    });
  }

  // ══════════════════════════════════════════════════════════════════════════
  // Action: Bind (Persist 1-to-1 CUPS job ID ownership onto exact attempt)
  // ══════════════════════════════════════════════════════════════════════════
  if (action === "bind") {
    const idem = await checkEventIdempotency(eventId);
    if (!idem.ok) return idem.response;
    if (idem.existing) {
      return Response.json({
        ok: true,
        acknowledged: true,
        eventId,
        duplicateEvent: true,
        ...(idem.existing.payload ?? {}),
      });
    }

    const attemptId = typeof body.attemptId === "string" ? body.attemptId.trim() : "";
    const cupsJobId = typeof body.cupsJobId === "string" ? body.cupsJobId.trim().slice(0, 100) : "";
    const canonicalPrinter = normalizePrinter(body.printer);

    if (!attemptId || !cupsJobId || !canonicalPrinter) {
      return Response.json(
        { error: "attemptId, valid printer, and cupsJobId are required to bind a CUPS job." },
        { status: 400 }
      );
    }

    const now = new Date();
    try {
      const outcome = await db.transaction(async (tx) => {
        const locked = await lockOrder(tx, orderId, auth.deviceId!);
        if (!isLive(locked.status)) {
          throw new OrderStateError("order_not_live", locked.status, `Cannot bind a CUPS job: order is '${locked.status}'.`);
        }

        const [attempt] = await tx
          .select()
          .from(devicePrintJobs)
          .where(eq(devicePrintJobs.attemptId, attemptId));

        if (!attempt || attempt.orderId !== orderId || attempt.deviceId !== auth.deviceId!) {
          return { status: 404 as const, error: `Attempt '${attemptId}' not found for order '${orderId}'.` };
        }

        if (attempt.printerName !== canonicalPrinter) {
          return {
            status: 422 as const,
            error: `Printer mismatch binding attempt '${attemptId}': attempt belongs to '${attempt.printerName}', got '${canonicalPrinter}'.`,
          };
        }

        if (!["queued", "printing"].includes(attempt.status)) {
          return {
            status: 409 as const,
            error: `Cannot bind CUPS job ID to inactive attempt '${attemptId}' in state '${attempt.status}'.`,
          };
        }

        if (attempt.cupsJobId) {
          if (attempt.cupsJobId === cupsJobId) {
            await tx.insert(deviceEvents).values({
              eventId,
              orderId,
              deviceId: auth.deviceId!,
              action: "bind",
              payload: { attemptId, cupsJobId, printerName: canonicalPrinter, alreadyBound: true },
            });
            return { status: 200 as const, alreadyBound: true };
          }
          return {
            status: 409 as const,
            error: `Attempt '${attemptId}' is already bound to CUPS job '${attempt.cupsJobId}'. Overwriting with '${cupsJobId}' is forbidden.`,
          };
        }

        // Enforce 1-to-1 CUPS job ownership across all attempts on this device
        const [conflict] = await tx
          .select({ attemptId: devicePrintJobs.attemptId, orderId: devicePrintJobs.orderId, startedAt: devicePrintJobs.startedAt, orderStatus: orders.status })
          .from(devicePrintJobs)
          .innerJoin(orders, eq(orders.orderId, devicePrintJobs.orderId))
          .where(
            and(
              eq(devicePrintJobs.deviceId, auth.deviceId!),
              eq(devicePrintJobs.cupsJobId, cupsJobId)
            )
          );

        if (
          conflict &&
          cupsNumberWasReused(
            { orderId: conflict.orderId, orderIsLive: isLive(conflict.orderStatus), startedAt: conflict.startedAt },
            { orderId, now },
          )
        ) {
          // The earlier print keeps its number for the record, marked so that it can never match this new job.
          await tx
            .update(devicePrintJobs)
            .set({ cupsJobId: `${cupsJobId}#${conflict.attemptId}` })
            .where(and(eq(devicePrintJobs.attemptId, conflict.attemptId), eq(devicePrintJobs.cupsJobId, cupsJobId)));
          console.warn(`[jobs] CUPS numbering restarted on ${auth.deviceId}: '${cupsJobId}' moves from ${conflict.orderId} to ${orderId}.`);
        } else if (conflict && conflict.attemptId !== attemptId) {
          return {
            status: 409 as const,
            error: `CUPS job '${cupsJobId}' is already bound to attempt '${conflict.attemptId}'. Duplicate CUPS claims are forbidden.`,
          };
        }

        const [bound] = await tx
          .update(devicePrintJobs)
          .set({
            cupsJobId,
            status: "printing",
            cupsStatus: "pending",
          })
          .where(and(eq(devicePrintJobs.attemptId, attemptId), inArray(devicePrintJobs.status, ["queued", "printing"]), eq(devicePrintJobs.printerName, canonicalPrinter)))
          .returning({ id: devicePrintJobs.id });
        if (!bound) {
          return { status: 409 as const, error: `Attempt '${attemptId}' changed state while binding; bind rejected.` };
        }

        await tx.insert(deviceEvents).values({
          eventId,
          orderId,
          deviceId: auth.deviceId!,
          action: "bind",
          payload: { attemptId, cupsJobId, printerName: canonicalPrinter },
        });

        const starting = ["queued", "claimed", "processing", "fallback_pending"].includes(locked.status);
        const to: OrderStatus = starting ? (attempt.isFallback ? "fallback_printing" : "printing") : (locked.status as OrderStatus);
        await moveOrder(tx, {
          orderId,
          to,
          actor: `device:${auth.deviceId}`,
          reason: "cups_job_bound",
          set: {
            printStartedAt: locked.printStartedAt || now,
            cupsJobId: locked.cupsJobId || cupsJobId,
            printerUsed: locked.printerUsed || canonicalPrinter,
          },
          now,
        });

        return { status: 200 as const, alreadyBound: false };
      });

      if (outcome.status !== 200) {
        return Response.json({ error: outcome.error }, { status: outcome.status });
      }
    } catch (dbErr) {
      const conflict = conflictResponse(dbErr);
      if (conflict) return conflict;
      if (isPgUniqueViolation(dbErr)) {
        return Response.json(
          { error: `CUPS job '${cupsJobId}' is already claimed by another attempt (unique constraint violation).` },
          { status: 409 }
        );
      }
      console.error(`[jobs] Bind transaction failed for ${attemptId}:`, (dbErr as Error).message);
      return Response.json({ error: "Database unavailable while binding CUPS job ID." }, { status: 503 });
    }

    await syncOrderToPrintJob(orderId);

    return Response.json({
      ok: true,
      acknowledged: true,
      eventId,
      attemptId,
      cupsJobId,
      printerName: canonicalPrinter,
      status: "printing",
    });
  }

  // ══════════════════════════════════════════════════════════════════════════
  // Action: Complete (Strict attempt-level verification & transactional accounting)
  // ══════════════════════════════════════════════════════════════════════════
  if (action === "complete") {
    const idem = await checkEventIdempotency(eventId);
    if (!idem.ok) return idem.response;
    if (idem.existing) {
      return Response.json({
        ok: true,
        acknowledged: true,
        eventId,
        status: order.status,
        alreadyCompleted: order.status === "completed",
        duplicateEvent: true,
        ...(idem.existing.payload ?? {}),
      });
    }

    const attemptId = typeof body.attemptId === "string" ? body.attemptId.trim() : "";
    if (!attemptId) {
      return Response.json({ error: "Explicit attemptId is required for completion." }, { status: 400 });
    }

    const cupsJobId = typeof body.cupsJobId === "string" ? body.cupsJobId.trim().slice(0, 100) : "";
    if (!cupsJobId) {
      return Response.json({ error: "Explicit CUPS job ID evidence is required for completion." }, { status: 400 });
    }

    const canonicalPrinter = normalizePrinter(body.printer);
    if (!canonicalPrinter) {
      return Response.json(
        { error: `Printer '${String(body.printer ?? "")}' does not belong to kiosk ${auth.deviceId}.` },
        { status: 400 }
      );
    }

    if (typeof body.pagesPrinted !== "number" || body.pagesPrinted <= 0) {
      return Response.json(
        { error: "Explicit verified pagesPrinted counter (>0) is required for completion." },
        { status: 400 }
      );
    }

    // Resolve the exact recorded attempt by unique attemptId (NEVER .limit(1) by orderId)
    const [attempt] = await db
      .select()
      .from(devicePrintJobs)
      .where(eq(devicePrintJobs.attemptId, attemptId));

    if (!attempt || attempt.orderId !== orderId || attempt.deviceId !== auth.deviceId!) {
      return Response.json(
        { error: `Recorded print attempt '${attemptId}' not found for order '${orderId}' on device '${auth.deviceId}'.` },
        { status: 404 }
      );
    }

    // Validate printer ownership against recorded attempt
    if (attempt.printerName !== canonicalPrinter) {
      return Response.json(
        { error: `Printer mismatch with recorded attempt '${attemptId}': attempt is for '${attempt.printerName}', completion reported '${canonicalPrinter}'.` },
        { status: 422 }
      );
    }

    // Validate persisted CUPS job ownership
    if (!attempt.cupsJobId) {
      return Response.json(
        { error: `Attempt '${attemptId}' has no persisted CUPS job ID bound. Bind CUPS job ID before completing.` },
        { status: 422 }
      );
    }

    if (attempt.cupsJobId !== cupsJobId) {
      return Response.json(
        { error: `CUPS job ownership verification failed for attempt '${attemptId}': expected '${attempt.cupsJobId}', got '${cupsJobId}'.` },
        { status: 422 }
      );
    }

    // Attempt idempotency: already completed/partial attempt returns ack WITHOUT re-deducting paper
    if (attempt.status === "completed" || attempt.status === "partial") {
      await db
        .insert(deviceEvents)
        .values({
          eventId,
          orderId,
          deviceId: auth.deviceId!,
          action: "complete",
          payload: { attemptId, cupsJobId, printerUsed: canonicalPrinter, alreadyCompleted: true },
        })
        .onConflictDoNothing();

      return Response.json({
        ok: true,
        acknowledged: true,
        eventId,
        attemptId,
        attemptStatus: attempt.status,
        status: order.status,
        alreadyCompleted: true,
      });
    }

    // Reject late completion from failed/superseded/manual_review attempts
    if (!["queued", "printing"].includes(attempt.status)) {
      return Response.json(
        { error: `Cannot complete attempt '${attemptId}' from inactive state '${attempt.status}'.` },
        { status: 409 }
      );
    }

    if (!isLive(order.status)) {
      return Response.json(
        { error: `Cannot complete order from state '${order.status}'. Allowed states: ${LIVE_ORDER_STATES.join(", ")}.` },
        { status: 409 }
      );
    }

    const attemptExpectedPages = attempt.pagesAttempted > 0 ? attempt.pagesAttempted : order.pagesToPrint;
    const verifiedPages = Math.min(attemptExpectedPages, Math.max(0, body.pagesPrinted));
    const isAttemptPartial = verifiedPages < attemptExpectedPages;
    const attemptStatus = isAttemptPartial ? "partial" : "completed";
    // Physical sheets (duplex halves, N-up divides) - the same formula the price was computed with.
    const sheetsConsumed = Math.max(1, sheetsForPages(verifiedPages, order.pagesPerSheet || 1, order.sides));
    const now = new Date();

    let txOutcome: {
      orderStatus: "printing" | "fallback_printing" | "completed" | "refund_pending" | "requires_manual_review";
      totalConfirmedPages: number;
      totalConfirmedSheets: number;
      refundCalc: ReturnType<typeof calculateRefundAmount> | null;
      refundStatus: string;
    };

    try {
      txOutcome = await db.transaction(async (tx) => {
        // Lock the order and decide on its CURRENT status (not the read above).
        const locked = await lockOrder(tx, orderId, auth.deviceId!);
        if (!isLive(locked.status)) {
          throw new OrderStateError("order_not_live", locked.status, `Cannot complete order from state '${locked.status}'. Allowed states: ${LIVE_ORDER_STATES.join(", ")}.`);
        }

        // Re-verify attempt inside transaction with atomic CAS update
        const [updatedAttempt] = await tx
          .update(devicePrintJobs)
          .set({
            status: attemptStatus,
            completedAt: isAttemptPartial ? null : now,
            failedAt: isAttemptPartial ? now : null,
            failureReason: isAttemptPartial
              ? `Partial output verified: ${verifiedPages}/${attemptExpectedPages} pages printed.`
              : null,
            pagesConfirmed: verifiedPages,
            sheetsConfirmed: sheetsConsumed,
            cupsStatus: attemptStatus,
          })
          .where(
            and(
              eq(devicePrintJobs.attemptId, attemptId),
              inArray(devicePrintJobs.status, ["queued", "printing"])
            )
          )
          .returning();

        if (!updatedAttempt) {
          throw new Error("ATTEMPT_STATE_RACE");
        }

        // Aggregate verified output across all completed/partial attempts for this order
        const orderAttempts = await tx
          .select()
          .from(devicePrintJobs)
          .where(eq(devicePrintJobs.orderId, orderId));

        const confirmedRows = orderAttempts.filter((a) => a.status === "completed" || a.status === "partial");
        const totalConfirmedPages = Math.min(
          locked.pagesToPrint,
          confirmedRows.reduce((s, a) => s + (a.pagesConfirmed || 0), 0)
        );
        const totalConfirmedSheets = confirmedRows.reduce((s, a) => s + (a.sheetsConfirmed || 0), 0);

        let orderStatus: "printing" | "fallback_printing" | "completed" | "refund_pending" | "requires_manual_review" = "printing";
        let refundStatus = locked.refundStatus ?? "NOT_REQUIRED";
        let refundCalc: ReturnType<typeof calculateRefundAmount> | null = null;

        if (isAttemptPartial) {
          refundCalc = calculateRefundAmount(locked, totalConfirmedSheets);
          if (refundCalc.requiresReview) {
            orderStatus = "requires_manual_review";
            refundStatus = "REFUND_REQUIRES_REVIEW";
          } else if (refundCalc.refundableAmount > 0) {
            orderStatus = "refund_pending";
            refundStatus = "REFUND_REQUESTED";
          } else {
            orderStatus = "requires_manual_review";
            refundStatus = "REFUND_REQUIRES_REVIEW";
          }
        } else if (totalConfirmedPages >= locked.pagesToPrint) {
          orderStatus = "completed";
          refundStatus = "NOT_REQUIRED";
        } else {
          // Multi-document order: this document completed, more documents remain (keep the printer path)
          orderStatus = locked.status === "fallback_printing" ? "fallback_printing" : "printing";
        }

        await tx.insert(deviceEvents).values({
          eventId,
          orderId,
          deviceId: auth.deviceId!,
          action: "complete",
          payload: {
            attemptId,
            cupsJobId,
            printerUsed: canonicalPrinter,
            pagesPrinted: verifiedPages,
            sheetsConsumed,
            partial: isAttemptPartial,
            orderStatus,
          },
        });

        // Compare-and-set through the central transition (PIN released when the order leaves the PIN-holding set).
        await moveOrder(tx, {
          orderId,
          to: orderStatus,
          actor: `device:${auth.deviceId}`,
          reason: isAttemptPartial ? "attempt_partial" : "attempt_completed",
          set: {
            pagesPrinted: totalConfirmedPages,
            sheetsPrinted: totalConfirmedSheets,
            cupsJobId,
            printerUsed: canonicalPrinter,
            completedAt: orderStatus === "completed" ? now : null,
            failureReason: isAttemptPartial
              ? `Partial output verified: ${totalConfirmedPages}/${locked.pagesToPrint} pages printed.`
              : null,
            refundableAmount: refundCalc?.refundableAmount ?? 0,
            refundStatus,
          },
          now,
        });

        // Decrement estimated paper once for this attempt, on its validated printer (verified sheets only)
        await deductPaperForAttempt(tx, {
          deviceId: auth.deviceId!,
          attemptId,
          orderId,
          printer: canonicalPrinter,
          sheets: sheetsConsumed,
          pages: verifiedPages,
          kind: "verified",
          now,
        });

        return { orderStatus, totalConfirmedPages, totalConfirmedSheets, refundCalc, refundStatus };
      });
    } catch (dbErr) {
      const conflict = conflictResponse(dbErr);
      if (conflict) return conflict;
      if ((dbErr as Error).message === "ATTEMPT_STATE_RACE") {
        return Response.json(
          { error: `Attempt '${attemptId}' state changed concurrently; completion rejected.` },
          { status: 409 }
        );
      }
      console.error(`[jobs] Completion transaction failed for ${attemptId}:`, (dbErr as Error).message);
      return Response.json({ error: "Database unavailable while completing print attempt." }, { status: 503 });
    }

    // Automatic partial refund only after commit
    if (isAttemptPartial && txOutcome.refundCalc && txOutcome.refundCalc.refundableAmount > 0 && !txOutcome.refundCalc.requiresReview) {
      try {
        await executeOrderRefund({
          orderId,
          amount: txOutcome.refundCalc.refundableAmount,
          reason: txOutcome.refundCalc.reason,
          scenario: "hardware_failure_partial_print",
          initiatedBy: "system_partial_print",
        });
      } catch (refundErr) {
        console.error(`[jobs] Automatic partial refund failed for ${orderId}:`, (refundErr as Error).message);
      }
    }

    // Document cleanup only when the entire order has reached terminal completion/refund/manual-review
    if (["completed", "refund_pending", "requires_manual_review"].includes(txOutcome.orderStatus)) {
      try {
        await cleanupOrderFiles(orderId);
      } catch (cleanErr) {
        console.error(`[jobs] Cloud cleanup failed for ${orderId}:`, (cleanErr as Error).message);
      }
    }

    await logAuditEvent({
      eventType: isAttemptPartial ? "print_failed" : "print_completed",
      orderId,
      deviceId: auth.deviceId,
      details: {
        attemptId,
        pagesPrinted: verifiedPages,
        totalOrderPagesConfirmed: txOutcome.totalConfirmedPages,
        pagesExpected: order.pagesToPrint,
        cupsJobId,
        printerUsed: canonicalPrinter,
        partial: isAttemptPartial,
        orderStatus: txOutcome.orderStatus,
        refundStatus: txOutcome.refundStatus,
        refundableAmount: txOutcome.refundCalc?.refundableAmount ?? 0,
        eventId,
      },
    });

    await syncOrderToPrintJob(orderId);

    return Response.json({
      ok: true,
      acknowledged: true,
      eventId,
      attemptId,
      attemptStatus,
      status: txOutcome.orderStatus,
      partial: isAttemptPartial,
      pagesPrinted: verifiedPages,
      totalOrderPagesConfirmed: txOutcome.totalConfirmedPages,
      pagesExpected: order.pagesToPrint,
      sheetsConsumed,
      printerUsed: canonicalPrinter,
      refundStatus: txOutcome.refundStatus,
      refundableAmount: txOutcome.refundCalc?.refundableAmount ?? 0,
    });
  }

  // ══════════════════════════════════════════════════════════════════════════
  // Action: Fail (Attempt-aware failure & partial/full refund calculation)
  // ══════════════════════════════════════════════════════════════════════════
  if (action === "fail") {
    const idem = await checkEventIdempotency(eventId);
    if (!idem.ok) return idem.response;
    if (idem.existing) {
      return Response.json({
        ok: true,
        acknowledged: true,
        eventId,
        status: order.status,
        alreadyFailed: order.status === "failed",
        duplicateEvent: true,
      });
    }

    const attemptId = typeof body.attemptId === "string" && body.attemptId.trim() ? body.attemptId.trim() : null;
    const reason = String(body.reason || "hardware_failure").slice(0, 500);
    // The agent's flag is only a HINT toward manual review. Server-side evidence (below) can force it, never relax it.
    const agentRequestedManualReview = Boolean(body.manualReview) || reason.toLowerCase().includes("manual_review") || reason.toLowerCase().includes("uncertain");
    const pagesPerSheet = Math.max(1, order.pagesPerSheet || 1);
    const reportedPages = typeof body.pagesPrinted === "number" ? Math.max(0, body.pagesPrinted) : 0;
    const now = new Date();

    type FailOutcome =
      | { kind: "ignored"; status: string }
      | {
          kind: "applied";
          finalOrderStatus: "failed" | "requires_manual_review" | "refund_pending";
          refundCalc: ReturnType<typeof calculateRefundAmount>;
          refundStatus: string;
          totalConfirmedPages: number;
          manualReview: boolean;
        };
    let failOutcome: FailOutcome;

    try {
      failOutcome = await db.transaction(async (tx): Promise<FailOutcome> => {
        const locked = await lockOrder(tx, orderId, auth.deviceId!);

        // A late or stale failure report must never overwrite a completed print, a refund in flight, a
        // cancellation or a human review (for example a fail queued in the agent outbox before a reconcile
        // landed). It is acknowledged (so the agent outbox drains) and ignored.
        if ((SETTLED_ORDER_STATES as readonly string[]).includes(locked.status)) {
          await tx
            .insert(deviceEvents)
            .values({ eventId, orderId, deviceId: auth.deviceId!, action: "fail", payload: { ignored: true, orderStatus: locked.status } })
            .onConflictDoNothing();
          return { kind: "ignored", status: locked.status };
        }
        if (!(FAILABLE_ORDER_STATES as readonly string[]).includes(locked.status)) {
          throw new OrderStateError("order_not_failable", locked.status, `Cannot fail an order in state '${locked.status}'.`);
        }

        let attemptPrinter: "kyocera_pa3500x" | "canon_gx6170" | null = null;
        let isManualReview = agentRequestedManualReview;
        let attemptRow: typeof devicePrintJobs.$inferSelect | null = null;
        if (attemptId) {
          const [att] = await tx
            .select()
            .from(devicePrintJobs)
            .where(eq(devicePrintJobs.attemptId, attemptId));

          if (!att || att.orderId !== orderId || att.deviceId !== auth.deviceId!) {
            throw new Error(`ATTEMPT_NOT_FOUND:${attemptId}`);
          }
          attemptPrinter = normalizePrinter(att.printerName);
          attemptRow = att;
        }

        // Server-side evidence (R12): a plain `fail` (manualReview=false) is only an automatic failure + refund when
        // we can PROVE nothing was printed. A bound CUPS job, confirmed pages on any attempt, or pages reported by
        // the agent mean paper may have come out: force a human review regardless of the agent flag.
        if (!isManualReview) {
          const priorAttempts = await tx.select().from(devicePrintJobs).where(eq(devicePrintJobs.orderId, orderId));
          if (failNeedsManualReview(priorAttempts, reportedPages)) isManualReview = true;
        }

        if (attemptId && attemptRow) {
          if (["queued", "printing"].includes(attemptRow.status)) {
            await tx
              .update(devicePrintJobs)
              .set({
                status: isManualReview ? "manual_review" : "failed",
                failedAt: now,
                failureReason: reason,
                pagesConfirmed: reportedPages,
                sheetsConfirmed: sheetsForPages(reportedPages, pagesPerSheet, locked.sides),
                cupsStatus: isManualReview ? "manual_review" : "failed",
              })
              .where(and(eq(devicePrintJobs.attemptId, attemptId), inArray(devicePrintJobs.status, ["queued", "printing"])));
          }
        }

        const allAttempts = await tx
          .select()
          .from(devicePrintJobs)
          .where(eq(devicePrintJobs.orderId, orderId));

        const confirmedRows = allAttempts.filter((a) => a.status === "completed" || a.status === "partial");
        const totalConfirmedPages = Math.min(
          locked.pagesToPrint,
          confirmedRows.reduce((s, a) => s + (a.pagesConfirmed || 0), 0)
        );
        const totalConfirmedSheets = confirmedRows.reduce((s, a) => s + (a.sheetsConfirmed || 0), 0);

        const finalOrderStatus: "failed" | "requires_manual_review" | "refund_pending" = isManualReview
          ? "requires_manual_review"
          : totalConfirmedSheets > 0
            ? "refund_pending"
            : "failed";

        const refundCalc = calculateRefundAmount(
          { ...locked, status: finalOrderStatus },
          isManualReview && reportedPages > 0 ? totalConfirmedSheets + sheetsForPages(reportedPages, pagesPerSheet, locked.sides) : totalConfirmedSheets
        );

        let refundStatus = locked.refundStatus ?? "NOT_REQUIRED";
        if (refundCalc.requiresReview || isManualReview) {
          refundStatus = "REFUND_REQUIRES_REVIEW";
        } else if (refundCalc.refundableAmount > 0) {
          refundStatus = "REFUND_REQUESTED";
        }

        await tx.insert(deviceEvents).values({
          eventId,
          orderId,
          deviceId: auth.deviceId!,
          action: "fail",
          payload: { attemptId, pagesPrinted: totalConfirmedPages, reason, finalOrderStatus },
        });

        await moveOrder(tx, {
          orderId,
          to: finalOrderStatus,
          actor: `device:${auth.deviceId}`,
          reason,
          set: {
            pagesPrinted: totalConfirmedPages,
            sheetsPrinted: totalConfirmedSheets,
            failureReason: reason,
            refundableAmount: refundCalc.refundableAmount,
            refundStatus,
          },
          now,
        });

        // Paper physically left the tray for pages the agent counted before failing. Not for manual-review
        // (unverified) reports: a later CUPS-history reconcile deducts the verified sheets instead (once per attempt).
        if (!isManualReview && attemptId && attemptPrinter && reportedPages > 0) {
          await deductPaperForAttempt(tx, {
            deviceId: auth.deviceId!,
            attemptId,
            orderId,
            printer: attemptPrinter,
            sheets: sheetsForPages(reportedPages, pagesPerSheet, locked.sides),
            pages: reportedPages,
            kind: "reported",
            now,
          });
        }

        return { kind: "applied", finalOrderStatus, refundCalc, refundStatus, totalConfirmedPages, manualReview: isManualReview };
      });
    } catch (dbErr) {
      const conflict = conflictResponse(dbErr);
      if (conflict) return conflict;
      const msg = (dbErr as Error).message || "";
      if (msg.startsWith("ATTEMPT_NOT_FOUND:")) {
        return Response.json({ error: `Attempt '${attemptId}' not found for order '${orderId}'.` }, { status: 404 });
      }
      console.error(`[jobs] Fail transaction failed for ${orderId}:`, msg);
      return Response.json({ error: "Database unavailable while failing print job." }, { status: 503 });
    }

    if (failOutcome.kind === "ignored") {
      console.warn(`[jobs] Ignoring fail event ${eventId} for order ${orderId} already in '${failOutcome.status}'.`);
      return Response.json({
        ok: true,
        acknowledged: true,
        eventId,
        status: failOutcome.status,
        alreadyCompleted: failOutcome.status === "completed",
        alreadyFailed: failOutcome.status === "failed",
        ignored: true,
      });
    }

    if (failOutcome.refundCalc.refundableAmount > 0 && !failOutcome.refundCalc.requiresReview && !failOutcome.manualReview && failOutcome.finalOrderStatus !== "requires_manual_review") {
      try {
        await executeOrderRefund({
          orderId,
          amount: failOutcome.refundCalc.refundableAmount,
          reason: failOutcome.refundCalc.reason,
          scenario: failOutcome.totalConfirmedPages > 0 ? "hardware_failure_partial_print" : "hardware_failure_before_print",
          initiatedBy: "system_printer_failure",
        });
      } catch (refundErr) {
        console.error(`[jobs] Automatic refund trigger failed for ${orderId}:`, (refundErr as Error).message);
      }
    }

    try {
      await cleanupOrderFiles(orderId);
    } catch {}

    await logAuditEvent({
      eventType: "print_failed",
      orderId,
      deviceId: auth.deviceId,
      details: {
        attemptId,
        reason,
        pagesPrinted: failOutcome.totalConfirmedPages,
        refundStatus: failOutcome.refundStatus,
        eventId,
      },
    });

    await syncOrderToPrintJob(orderId);

    return Response.json({
      ok: true,
      acknowledged: true,
      eventId,
      attemptId,
      status: failOutcome.finalOrderStatus,
      refundStatus: failOutcome.refundStatus,
      refundableAmount: failOutcome.refundCalc.refundableAmount,
    });
  }

  // ══════════════════════════════════════════════════════════════════════════
  // Action: Reconcile (manual_review -> completed, proven by CUPS job history)
  //
  // Only for an attempt the agent flagged because it could not confirm completion,
  // where CUPS history later shows the SAME bound CUPS job completed successfully.
  // Rules live in lib/server/print-reconcile.ts and fail closed: wrong state,
  // wrong attempt/printer/CUPS job, missing evidence, or any refund all refuse.
  // ══════════════════════════════════════════════════════════════════════════
  if (action === "reconcile") {
    const idem = await checkEventIdempotency(eventId);
    if (!idem.ok) return idem.response;
    if (idem.existing) {
      return Response.json({
        ok: true,
        acknowledged: true,
        eventId,
        status: order.status,
        duplicateEvent: true,
        ...(idem.existing.payload ?? {}),
      });
    }

    const attemptId = typeof body.attemptId === "string" ? body.attemptId.trim() : "";
    const cupsJobId = typeof body.cupsJobId === "string" ? body.cupsJobId.trim().slice(0, 100) : "";
    const canonicalPrinter = normalizePrinter(body.printer);

    let attempt: typeof devicePrintJobs.$inferSelect | undefined;
    let ledgerRefundStatuses: string[] = [];
    try {
      if (attemptId) {
        [attempt] = await db.select().from(devicePrintJobs).where(eq(devicePrintJobs.attemptId, attemptId));
      }
      const rt = await db
        .select({ status: refundTransactions.status })
        .from(refundTransactions)
        .where(eq(refundTransactions.orderId, orderId));
      const ar = await db
        .select({ status: adminRefunds.status })
        .from(adminRefunds)
        .where(eq(adminRefunds.jobId, orderId));
      ledgerRefundStatuses = [...rt.map((r) => String(r.status)), ...ar.map((r) => String(r.status))];
    } catch (dbErr) {
      console.error(`[jobs] Reconcile lookup failed for ${orderId}:`, (dbErr as Error).message);
      return Response.json({ error: "Database unavailable while checking reconciliation." }, { status: 503 });
    }

    const decision = evaluateReconcile({
      request: {
        orderId,
        deviceId: auth.deviceId!,
        attemptId,
        cupsJobId,
        printer: canonicalPrinter,
        pagesPrinted: body.pagesPrinted,
        evidence: body.evidence,
      },
      order: {
        orderId: order.orderId,
        status: order.status,
        deviceId: order.deviceId,
        refundStatus: order.refundStatus,
        refundedAmount: order.refundedAmount,
      },
      attempt: attempt
        ? {
            attemptId: attempt.attemptId,
            orderId: attempt.orderId,
            deviceId: attempt.deviceId,
            status: attempt.status,
            printerName: attempt.printerName,
            cupsJobId: attempt.cupsJobId,
          }
        : null,
      ledgerRefundStatuses,
    });

    if (!decision.ok) {
      console.warn(`[jobs] Reconcile refused for ${orderId}/${attemptId}: ${decision.error}`);
      return Response.json({ error: decision.error }, { status: decision.status });
    }

    const att = attempt!;
    const attemptExpectedPages = att.pagesAttempted > 0 ? att.pagesAttempted : order.pagesToPrint;
    const verifiedPages = Math.min(attemptExpectedPages, decision.pagesPrinted);
    if (verifiedPages < attemptExpectedPages) {
      // CUPS reports a clean finish; a lower page claim is an inconsistency for a human to look at.
      return Response.json(
        { error: `Reconcile reported ${verifiedPages}/${attemptExpectedPages} pages; partial output cannot be reconciled automatically.` },
        { status: 422 }
      );
    }
    const sheetsConsumed = Math.max(1, sheetsForPages(verifiedPages, order.pagesPerSheet || 1, order.sides));
    const now = new Date();

    let recOutcome: { orderStatus: "completed" | "requires_manual_review"; totalConfirmedPages: number };
    try {
      recOutcome = await db.transaction(async (tx) => {
        // Lock the order row, then re-check both refund ledgers inside the transaction so a
        // refund started after the pre-check cannot slip past it.
        const [lockedOrder] = await tx.select().from(orders).where(eq(orders.orderId, orderId)).for("update");
        if (!lockedOrder || lockedOrder.status !== "requires_manual_review" || (lockedOrder.refundedAmount ?? 0) > 0) {
          throw new Error("RECONCILE_STATE_RACE");
        }
        const rtNow = await tx
          .select({ status: refundTransactions.status })
          .from(refundTransactions)
          .where(eq(refundTransactions.orderId, orderId));
        const arNow = await tx
          .select({ status: adminRefunds.status })
          .from(adminRefunds)
          .where(eq(adminRefunds.jobId, orderId));
        const liveRefund = [...rtNow, ...arNow].some((r) => !["REFUND_FAILED", "failed"].includes(String(r.status)));
        if (liveRefund || !["REFUND_REQUIRES_REVIEW", "NOT_REQUIRED"].includes(lockedOrder.refundStatus ?? "NOT_REQUIRED")) {
          throw new Error("RECONCILE_STATE_RACE");
        }

        // CAS: the attempt must still be manual_review
        const [updatedAttempt] = await tx
          .update(devicePrintJobs)
          .set({
            status: "completed",
            completedAt: now,
            failedAt: null,
            failureReason: null,
            pagesConfirmed: verifiedPages,
            sheetsConfirmed: sheetsConsumed,
            cupsStatus: "completed",
            notes: `Reconciled from CUPS history (${decision.evidence.source}: ${decision.evidence.reason}). Previous failure: ${String(att.failureReason ?? "").slice(0, 300)}`,
          })
          .where(and(eq(devicePrintJobs.attemptId, att.attemptId), eq(devicePrintJobs.status, "manual_review")))
          .returning();
        if (!updatedAttempt) throw new Error("RECONCILE_STATE_RACE");

        const orderAttempts = await tx.select().from(devicePrintJobs).where(eq(devicePrintJobs.orderId, orderId));
        const confirmedRows = orderAttempts.filter((a) => a.status === "completed" || a.status === "partial");
        const totalConfirmedPages = Math.min(
          order.pagesToPrint,
          confirmedRows.reduce((s, a) => s + (a.pagesConfirmed || 0), 0)
        );
        const totalConfirmedSheets = confirmedRows.reduce((s, a) => s + (a.sheetsConfirmed || 0), 0);
        const stillOpen = orderAttempts.some((a) => a.status === "manual_review" || a.status === "queued" || a.status === "printing");
        const orderStatus: "completed" | "requires_manual_review" =
          totalConfirmedPages >= order.pagesToPrint && !stillOpen ? "completed" : "requires_manual_review";

        await tx.insert(deviceEvents).values({
          eventId,
          orderId,
          deviceId: auth.deviceId!,
          action: "reconcile",
          payload: {
            attemptId: att.attemptId,
            cupsJobId,
            printerUsed: canonicalPrinter,
            pagesPrinted: verifiedPages,
            sheetsConsumed,
            evidence: decision.evidence,
            previousAttemptStatus: att.status,
            previousOrderStatus: order.status,
            previousRefundStatus: order.refundStatus,
            previousFailureReason: order.failureReason,
            orderStatus,
          },
        });

        if (orderStatus === "completed") {
          // Central transition (CAS on requires_manual_review, audited).
          await moveOrder(tx, {
            orderId,
            to: "completed",
            from: ["requires_manual_review"],
            actor: `device:${auth.deviceId}`,
            reason: "reconciled_from_cups_history",
            set: {
              pagesPrinted: totalConfirmedPages,
              sheetsPrinted: totalConfirmedSheets,
              cupsJobId,
              printerUsed: canonicalPrinter,
              completedAt: now,
              failureReason: null,
              refundableAmount: 0,
              refundStatus: "NOT_REQUIRED",
            },
            now,
          });
        } else {
          // Still open attempts: order stays in review; update counters only (CAS: must still be in review).
          const [updatedOrder] = await tx
            .update(orders)
            .set({
              pagesPrinted: totalConfirmedPages,
              sheetsPrinted: totalConfirmedSheets,
              cupsJobId,
              printerUsed: canonicalPrinter,
              updatedAt: now,
            })
            .where(and(eq(orders.orderId, orderId), eq(orders.status, "requires_manual_review")))
            .returning();
          if (!updatedOrder) throw new Error("RECONCILE_STATE_RACE");
        }

        // Deduct once for the verified sheets (the earlier manual-review fail deliberately did not).
        await deductPaperForAttempt(tx, {
          deviceId: auth.deviceId!,
          attemptId: att.attemptId,
          orderId,
          printer: canonicalPrinter!,
          sheets: sheetsConsumed,
          pages: verifiedPages,
          kind: "verified",
          now,
        });

        return { orderStatus, totalConfirmedPages };
      });
    } catch (dbErr) {
      const conflict = conflictResponse(dbErr);
      if (conflict) return conflict;
      if ((dbErr as Error).message === "RECONCILE_STATE_RACE") {
        return Response.json(
          { error: `Order, attempt '${att.attemptId}' or refund state changed concurrently; reconcile rejected.` },
          { status: 409 }
        );
      }
      console.error(`[jobs] Reconcile transaction failed for ${att.attemptId}:`, (dbErr as Error).message);
      return Response.json({ error: "Database unavailable while reconciling print attempt." }, { status: 503 });
    }

    // Files were already removed when the attempt was flagged; this is a no-op safety net.
    if (recOutcome.orderStatus === "completed") {
      try {
        await cleanupOrderFiles(orderId);
      } catch (cleanErr) {
        console.error(`[jobs] Cloud cleanup failed for ${orderId}:`, (cleanErr as Error).message);
      }
    }

    await logAuditEvent({
      eventType: "reconciliation_matched",
      orderId,
      deviceId: auth.deviceId,
      details: {
        kind: "print_reconciled_from_cups_history",
        attemptId: att.attemptId,
        cupsJobId,
        printerUsed: canonicalPrinter,
        pagesPrinted: verifiedPages,
        evidence: decision.evidence,
        previousOrderStatus: order.status,
        previousFailureReason: order.failureReason,
        orderStatus: recOutcome.orderStatus,
        eventId,
      },
    });

    await syncOrderToPrintJob(orderId);

    return Response.json({
      ok: true,
      acknowledged: true,
      eventId,
      attemptId: att.attemptId,
      attemptStatus: "completed",
      status: recOutcome.orderStatus,
      pagesPrinted: verifiedPages,
      totalOrderPagesConfirmed: recOutcome.totalConfirmedPages,
      pagesExpected: order.pagesToPrint,
      reconciled: true,
    });
  }

  // ══════════════════════════════════════════════════════════════════════════
  // Action: Fallback (supersede an UNSTARTED primary attempt & queue a Canon fallback attempt)
  //
  // Only valid while the order is live and the primary attempt is provably unstarted. If any relevant
  // attempt may have printed (CUPS job bound, pages confirmed, printing) the order is parked in
  // requires_manual_review instead: a second printer must never double-print a paid job.
  // ══════════════════════════════════════════════════════════════════════════
  if (action === "fallback") {
    const idem = await checkEventIdempotency(eventId);
    if (!idem.ok) return idem.response;
    if (idem.existing) {
      return Response.json({
        ok: true,
        acknowledged: true,
        eventId,
        duplicateEvent: true,
        ...(idem.existing.payload ?? {}),
      });
    }

    if (order.colorMode !== "bw") {
      return Response.json(
        { error: "Colour jobs cannot fall back — Canon GX6170 is already the primary colour printer." },
        { status: 400 }
      );
    }

    const now = new Date();
    const reason = String(body.reason || "kyocera_offline_prior_to_job").slice(0, 300);
    const priorAttemptId = typeof body.attemptId === "string" ? body.attemptId.trim() : null;
    const docId = typeof body.docId === "string" ? body.docId.trim() : null;
    const pagesAttempted = Math.max(
      1,
      typeof body.pagesAttempted === "number" && body.pagesAttempted > 0 ? body.pagesAttempted : order.pagesToPrint
    );

    let outcome: { kind: "created"; attempt: AttemptRow } | { kind: "manual_review"; reason: string };
    try {
      outcome = await db.transaction(async (tx) => {
        const locked = await lockOrder(tx, orderId, auth.deviceId!);
        // Status predicate: a fallback can only start from a live, not-yet-fallback order.
        if (locked.status === "fallback_pending" || locked.status === "fallback_printing") {
          throw new OrderStateError("fallback_in_progress", locked.status, `A fallback is already in progress for this order ('${locked.status}').`);
        }
        if (!(["queued", "claimed", "processing", "printing"] as string[]).includes(locked.status)) {
          throw new OrderStateError("order_not_live", locked.status, `Cannot start a fallback for an order in state '${locked.status}'.`);
        }

        const attemptsNow = await tx.select().from(devicePrintJobs).where(eq(devicePrintJobs.orderId, orderId));
        let prior: AttemptRow | undefined;
        if (priorAttemptId) {
          prior = attemptsNow.find((a) => a.attemptId === priorAttemptId);
          if (!prior || prior.deviceId !== auth.deviceId!) throw new Error(`PRIOR_NOT_FOUND:${priorAttemptId}`);
        }
        // Every attempt that could be the one being replaced: the named prior, plus any other open attempt of the same document.
        const relevant = attemptsNow.filter(
          (a) =>
            a.attemptId === priorAttemptId ||
            (["queued", "printing"].includes(a.status) && (!docId || !a.docId || a.docId === docId)),
        );
        const unproven = relevant.filter((a) => !attemptProvablyUnstarted(a));
        if (unproven.length > 0) {
          const why = `fallback_unproven: attempt ${unproven.map((a) => `${a.attemptId}(${a.status}${a.cupsJobId ? `, cups ${a.cupsJobId}` : ""})`).join(", ")} may already have printed`;
          await forceManualReview(tx, locked, auth.deviceId!, unproven.map((a) => a.attemptId), why, now);
          return { kind: "manual_review" as const, reason: why };
        }

        // Canon must actually be able to print right now (paper, paused, maintenance).
        const blocker = await canonBlocker(tx, auth.deviceId!);
        if (blocker) throw new OrderStateError("fallback_blocked", locked.status, `Canon fallback refused: ${blocker}.`);

        for (const a of relevant.filter((x) => x.status === "queued")) {
          const [sup] = await tx
            .update(devicePrintJobs)
            .set({ status: "failed", failedAt: now, failureReason: reason })
            .where(and(eq(devicePrintJobs.attemptId, a.attemptId), eq(devicePrintJobs.status, "queued"), eq(devicePrintJobs.pagesConfirmed, 0)))
            .returning({ id: devicePrintJobs.id });
          if (!sup) throw new OrderStateError("attempt_changed", locked.status, `Attempt '${a.attemptId}' changed while starting the fallback.`);
        }

        const maxNo = attemptsNow.reduce((m, r) => Math.max(m, r.attemptNo || 0), 0);
        const jobRef = attemptsNow[0]?.jobRef || `JOB-${randomBytes(6).toString("hex").toUpperCase()}`;

        const [created] = await tx
          .insert(devicePrintJobs)
          .values({
            attemptId: `ATT-${randomBytes(8).toString("hex").toUpperCase()}`,
            orderId,
            attemptNo: maxNo + 1,
            docId,
            jobRef,
            deviceId: auth.deviceId!,
            printerName: "canon_gx6170",
            cupsJobId: null,
            status: "queued",
            isFallback: true,
            pagesAttempted,
            sheetsAttempted: Math.max(1, sheetsForPages(pagesAttempted, order.pagesPerSheet || 1, order.sides)),
          })
          .returning();

        await tx.insert(deviceEvents).values({
          eventId,
          orderId,
          deviceId: auth.deviceId!,
          action: "fallback",
          payload: {
            attemptId: created.attemptId,
            attemptNo: created.attemptNo,
            fallbackPrinter: "canon_gx6170",
            reason,
          },
        });

        await moveOrder(tx, {
          orderId,
          to: "fallback_pending",
          actor: `device:${auth.deviceId}`,
          reason,
          set: { fallbackPrinter: "canon_gx6170", fallbackAt: now, failureReason: reason },
          now,
        });

        return { kind: "created" as const, attempt: created };
      });
    } catch (dbErr) {
      const conflict = conflictResponse(dbErr);
      if (conflict) return conflict;
      const msg = (dbErr as Error).message || "";
      if (msg.startsWith("PRIOR_NOT_FOUND:")) {
        return Response.json({ error: `Prior attempt '${priorAttemptId}' not found.` }, { status: 404 });
      }
      if (isPgUniqueViolation(dbErr)) {
        return Response.json({ error: "Concurrent attempt creation for this order; retry." }, { status: 409 });
      }
      return Response.json({ error: "Database unavailable while creating fallback attempt." }, { status: 503 });
    }

    if (outcome.kind === "manual_review") {
      await logAuditEvent({ eventType: "print_failed", orderId, deviceId: auth.deviceId, details: { reason: outcome.reason, eventId, forced: "requires_manual_review" } });
      await syncOrderToPrintJob(orderId);
      return Response.json(
        { error: outcome.reason, code: "fallback_unproven", status: "requires_manual_review", requiresManualReview: true },
        { status: 409 }
      );
    }

    const fallbackAttempt = outcome.attempt;
    await logAuditEvent({
      eventType: "fallback_triggered",
      orderId,
      deviceId: auth.deviceId,
      details: { reason, eventId, attemptId: fallbackAttempt.attemptId },
    });

    await syncOrderToPrintJob(orderId);

    return Response.json({
      ok: true,
      acknowledged: true,
      eventId,
      attemptId: fallbackAttempt.attemptId,
      attemptNo: fallbackAttempt.attemptNo,
      status: "fallback_pending",
      fallbackPrinter: "canon_gx6170",
    });
  }

  return Response.json({ error: "Invalid action. Specify action=processing|attempt|bind|complete|reconcile|fail|fallback" }, { status: 400 });
}

/** Returns why the Canon cannot take a fallback job right now (paper, paused, maintenance), or null. */
async function canonBlocker(tx: DbTx, deviceId: string): Promise<string | null> {
  const [dev] = await tx.select().from(devices).where(eq(devices.id, deviceId));
  const prns = await tx.select().from(adminPrinters).where(eq(adminPrinters.kioskId, deviceId));
  return canonFallbackBlocker(
    dev ?? null,
    prns.filter((p) => isCanonPrinter(p)),
  );
}

void isOrderStatus;
