import { and, desc, eq, inArray, isNull, max } from "drizzle-orm";
import { db } from "@/db";
import { deviceCommands, devicePrintJobs, jobLogs, kiosks, orders, payments, printAttempts, printJobs, printers, refundTransactions, refunds } from "@/db/schema";
import { CashfreeApiError } from "./server/cashfree";
import { ADMIN_CANCELLABLE_STATUSES } from "./server/order-state";
import { syncOrderToPrintJob, transitionOrder } from "./server/orders";
import { ApiError } from "./api";
import { cashfreeStatus, cfGetOrderPayments, GatewayError } from "./cashfree";
import { gatewayOrderId } from "./refunds";
import { listRefunds } from "./server/refund-ledger";
import { syncOrderRefunds } from "./server/refund-gateway";
import { getGroup } from "./settings";

type Job = typeof printJobs.$inferSelect;
type Payment = typeof payments.$inferSelect;
type Attempt = typeof printAttempts.$inferSelect;

export function retryEligibility(job: Job, payment: Payment | undefined, rs: { status: string }[], attempts: Attempt[], maxRetries: number) {
  const no = (reason: string) => ({ ok: false, reason });
  if (!["failed", "partially_completed"].includes(job.status)) return no("Only failed or partially completed jobs can be retried");
  if (!payment || payment.status !== "success") return no("Payment is not confirmed — an unpaid job is never printed");
  if (rs.some((r) => r.status !== "failed")) return no("A refund exists or is in progress — retrying could print AND refund the same job");
  if (attempts.some((a) => ["queued", "printing"].includes(a.status))) return no("A print attempt is already in progress");
  if (job.documentDeletedAt) return no("Customer document was already deleted under the retention policy — it cannot be reprinted. Offer a refund instead.");
  if (job.retryCount >= maxRetries) return no(`Retry limit (${maxRetries}) reached`);
  return { ok: true as const, reason: undefined };
}

export function cancelEligibility(job: Job) {
  if (["created", "uploaded", "awaiting_payment", "payment_successful", "queued"].includes(job.status)) return { ok: true as const, reason: undefined };
  return { ok: false, reason: "Only jobs that have not started printing can be cancelled" };
}

export async function retryJob(jobId: string, user: { name: string }) {
  const g = await getGroup("processing");
  return db.transaction(async (tx) => {
    const [job] = await tx.select().from(printJobs).where(eq(printJobs.id, jobId)).for("update");
    if (!job) throw new ApiError(404, "Job not found");
    const [payment] = await tx.select().from(payments).where(eq(payments.jobId, jobId)).orderBy(desc(payments.id)).limit(1).for("update");
    const rs = payment ? await tx.select().from(refunds).where(eq(refunds.paymentId, payment.id)) : [];
    const attempts = await tx.select().from(printAttempts).where(eq(printAttempts.jobId, jobId));
    const el = retryEligibility(job, payment, rs, attempts, g.maxRetries);
    if (!el.ok) throw new ApiError(409, el.reason!);

    // Choose printer: assigned one if healthy, otherwise failover (if enabled)
    const all = await tx.select().from(printers).where(job.kioskId ? eq(printers.kioskId, job.kioskId) : undefined);
    const usable = all.filter((p) => p.enabled && !p.paused && p.connected && p.state !== "error" && (job.colorMode === "bw" || p.supportsColor));
    const assigned = usable.find((p) => p.id === job.printerId);
    const failover = g.autoFailover ? usable.filter((p) => p.autoFailover).sort((a, b) => a.priority - b.priority)[0] : undefined;
    const target = assigned ?? failover;
    if (!target) throw new ApiError(409, "No enabled, connected printer is available for this job. Resolve the printer issue first.");
    const kiosk = target.kioskId ? (await tx.select().from(kiosks).where(eq(kiosks.id, target.kioskId)))[0] : undefined;
    if (kiosk && (!kiosk.enabled || kiosk.printingPaused || kiosk.maintenance)) {
      throw new ApiError(409, "Kiosk is disabled, paused or in maintenance mode — resume printing first");
    }

    const [{ n }] = await tx.select({ n: max(printAttempts.attemptNo) }).from(printAttempts).where(eq(printAttempts.jobId, jobId));
    const attemptNo = (n ?? 0) + 1;
    await tx.insert(printAttempts).values({ jobId, attemptNo, printerId: target.id, status: "queued" }); // unique "one live attempt" index guards races
    await tx
      .update(printJobs)
      .set({ status: "queued", printerId: target.id, kioskId: target.kioskId, retryCount: job.retryCount + 1, errorCode: null, errorMessage: null, updatedAt: new Date() })
      .where(eq(printJobs.id, jobId));
    await tx.insert(deviceCommands).values({
      kioskId: target.kioskId,
      printerId: target.id,
      command: "print_job",
      payload: { jobId, attemptNo, alreadyPrintedPages: job.pagesPrinted, paymentId: payment!.id },
      idempotencyKey: `retry:${jobId}:${attemptNo}`,
      requestedBy: user.name,
    });
    await tx.insert(jobLogs).values({
      jobId,
      message: `Retry #${attemptNo} queued on ${target.id} by ${user.name}${target.id !== job.printerId ? " (failover printer)" : ""}. No new payment created.`,
    });
    return { attemptNo, printerId: target.id, failover: target.id !== job.printerId };
  });
}

export async function cancelJob(jobId: string, user: { name: string }) {
  return db.transaction(async (tx) => {
    const [job] = await tx.select().from(printJobs).where(eq(printJobs.id, jobId)).for("update");
    if (!job) throw new ApiError(404, "Job not found");
    const el = cancelEligibility(job);
    if (!el.ok) throw new ApiError(409, el.reason!);
    const now = new Date();
    // AUTHORITATIVE ledger first: the order row decides. Cancelling only the mirror used to leave a live PIN
    // and a printable order behind. CAS + status guard: a job a device already started cannot be cancelled.
    const [ord] = await tx.select({ status: orders.status }).from(orders).where(eq(orders.orderId, jobId)).for("update");
    if (ord) {
      const r = await transitionOrder(
        {
          orderId: jobId,
          to: "cancelled",
          from: ADMIN_CANCELLABLE_STATUSES,
          actor: `admin:${user.name}`,
          reason: "cancelled_by_admin",
          set: { failureReason: "cancelled_by_admin" },
          now,
        },
        tx as unknown as Parameters<typeof transitionOrder>[1],
      );
      if (!r.ok) throw new ApiError(409, `Order is '${r.current ?? ord.status}' and can no longer be cancelled (${r.message})`);
      // Unstarted device attempts must never print (the PIN is already released by the transition).
      await tx
        .update(devicePrintJobs)
        .set({ status: "superseded", failedAt: now, failureReason: "Cancelled by admin" })
        .where(and(eq(devicePrintJobs.orderId, jobId), eq(devicePrintJobs.status, "queued"), isNull(devicePrintJobs.cupsJobId)));
    }
    await tx.update(printAttempts).set({ status: "cancelled", endedAt: now }).where(and(eq(printAttempts.jobId, jobId), inArray(printAttempts.status, ["queued"])));
    // Withdraw queued device commands so the kiosk can never print a cancelled job
    const cmds = await tx.select().from(deviceCommands).where(and(eq(deviceCommands.command, "print_job"), eq(deviceCommands.status, "queued")));
    for (const c of cmds) {
      if ((c.payload as { jobId?: string })?.jobId === jobId) {
        await tx.update(deviceCommands).set({ status: "cancelled", completedAt: now, result: "Job cancelled by admin" }).where(eq(deviceCommands.id, c.id));
      }
    }
    await tx.update(printJobs).set({ status: "cancelled", errorCode: "cancelled", updatedAt: now }).where(eq(printJobs.id, jobId));
    await tx.insert(jobLogs).values({ jobId, message: `Cancelled by ${user.name}` });
    const [pay] = await tx.select().from(payments).where(eq(payments.jobId, jobId)).orderBy(desc(payments.id)).limit(1);
    if (pay) {
      await tx
        .update(payments)
        .set({ customerStatus: pay.status === "success" ? "Cancelled – refund eligible" : "Cancelled" })
        .where(eq(payments.id, pay.id));
    }
    return { paid: pay?.status === "success" };
  });
}

/**
 * Admin resolution of an order parked in requires_manual_review (stuck sweep, unproven fallback, uncertain print).
 * The operator inspected the kiosk output:
 *  - "printed":     paper came out        -> completed (only with no refund in flight on either ledger);
 *  - "not_printed": nothing came out      -> failed (then the normal admin refund applies; never auto-reprint).
 * Both go through the central transition (CAS on requires_manual_review, audited, PIN already released), close the
 * flagged device attempts, and require a written note.
 */
export async function resolveManualReview(jobId: string, user: { name: string }, resolution: "printed" | "not_printed", note: string) {
  const out = await db.transaction(async (tx) => {
    const [ord] = await tx.select().from(orders).where(eq(orders.orderId, jobId)).for("update");
    if (!ord) throw new ApiError(404, "Order not found");
    if (ord.status !== "requires_manual_review") throw new ApiError(409, `Order is '${ord.status}', not awaiting manual review`);
    if (resolution === "printed") {
      const rt = await tx.select({ status: refundTransactions.status }).from(refundTransactions).where(eq(refundTransactions.orderId, jobId));
      const ar = await tx.select({ status: refunds.status }).from(refunds).where(eq(refunds.jobId, jobId));
      if ([...rt, ...ar].some((r) => !["REFUND_FAILED", "failed"].includes(String(r.status))) || (ord.refundedAmount ?? 0) > 0) {
        throw new ApiError(409, "A refund exists or is in progress - the job cannot be marked printed");
      }
    }
    const now = new Date();
    const to = resolution === "printed" ? "completed" : "failed";
    const r = await transitionOrder(
      {
        orderId: jobId,
        to,
        from: ["requires_manual_review"],
        actor: `admin:${user.name}`,
        reason: `manual_review_resolved:${resolution}: ${note}`.slice(0, 500),
        set: {
          completedAt: resolution === "printed" ? now : null,
          failureReason: resolution === "printed" ? null : `manual_review: not printed (${note})`.slice(0, 500),
          refundStatus: resolution === "printed" ? "NOT_REQUIRED" : "NOT_REQUIRED",
          refundableAmount: 0,
        },
        details: { resolution, note },
        now,
      },
      tx as unknown as Parameters<typeof transitionOrder>[1],
    );
    if (!r.ok) throw new ApiError(409, r.message);
    await tx
      .update(devicePrintJobs)
      .set(resolution === "printed" ? { status: "completed", completedAt: now, failedAt: null, notes: `Resolved by ${user.name}: ${note}`.slice(0, 300) } : { status: "failed", notes: `Resolved by ${user.name}: ${note}`.slice(0, 300) })
      .where(and(eq(devicePrintJobs.orderId, jobId), eq(devicePrintJobs.status, "manual_review")));
    await tx.insert(jobLogs).values({ jobId, message: `Manual review resolved by ${user.name}: ${resolution} - ${note}`.slice(0, 900) });
    return { status: to };
  });
  await syncOrderToPrintJob(jobId);
  return out;
}

/** Reconcile print ↔ payment state. Optionally pulls truth from Cashfree. Safe fixes only; never creates charges or prints. */
export async function reconcileJob(jobId: string, user: { name: string }) {
  const findings: { level: "ok" | "info" | "warn" | "fixed"; text: string }[] = [];
  let [job] = await db.select().from(printJobs).where(eq(printJobs.id, jobId));
  if (!job) throw new ApiError(404, "Job not found");
  let [payment] = await db.select().from(payments).where(eq(payments.jobId, jobId)).orderBy(desc(payments.id)).limit(1);
  if (!payment) {
    findings.push({ level: "info", text: "No payment record exists for this job" });
    return { findings };
  }

  if (cashfreeStatus().configured) {
    try {
      const gatewayId = await gatewayOrderId(payment);
      const list = await cfGetOrderPayments(gatewayId);
      const wasPaid = payment.status === "success" || payment.status === "refunded";
      const ok = list.find((p) => p.payment_status === "SUCCESS");
      const gw = ok ? "success" : list.some((p) => p.payment_status === "PENDING") ? "pending" : list.length ? "failed" : "pending";
      if (gw !== payment.status && !wasPaid) {
        await db.update(payments).set({ status: gw, transactionId: ok ? String(ok.cf_payment_id) : payment.transactionId, paidAt: ok ? new Date() : payment.paidAt }).where(eq(payments.id, payment.id));
        findings.push({ level: "fixed", text: `Payment status updated from gateway: ${payment.status} → ${gw}` });
        payment = { ...payment, status: gw };
      } else if (wasPaid && gw !== "success") {
        findings.push({ level: "warn", text: `Gateway reports "${gw}" but local record says paid — investigate in the Cashfree dashboard (not auto-changed)` });
      } else findings.push({ level: "ok", text: "Payment status matches Cashfree" });
      if (gatewayId === jobId) {
        const changed = await syncOrderRefunds(jobId, "reconcile");
        if (changed) {
          findings.push({ level: "fixed", text: `${changed} refund${changed > 1 ? "s" : ""} updated from Cashfree` });
          [job] = await db.select().from(printJobs).where(eq(printJobs.id, jobId));
          [payment] = await db.select().from(payments).where(eq(payments.id, payment.id));
        }
      }
      await db.update(payments).set({ reconciledAt: new Date() }).where(eq(payments.id, payment.id));
    } catch (e) {
      findings.push({ level: "warn", text: `Gateway check failed: ${e instanceof GatewayError || e instanceof CashfreeApiError ? e.message : "unknown error"}` });
    }
  } else {
    findings.push({ level: "info", text: "Cashfree not configured — reconciled against internal records only" });
  }

  const total = job.pages * job.copies;
  const rs = await listRefunds({ jobId });
  const set = async (status: string, why: string, extra: Partial<Job> = {}) => {
    await db.update(printJobs).set({ status, updatedAt: new Date(), ...extra }).where(eq(printJobs.id, jobId));
    findings.push({ level: "fixed", text: `Job status ${job.status} → ${status}: ${why}` });
  };

  if (payment.status === "success" && ["uploaded", "awaiting_payment"].includes(job.status)) {
    await set("payment_successful", "payment confirmed", { paymentStatus: "success" });
  } else if (payment.status === "failed" && ["payment_successful", "queued", "processing", "printing"].includes(job.status)) {
    findings.push({ level: "warn", text: "Payment failed but job is active — cancel it so it cannot print unpaid" });
  } else if (job.status === "completed" && job.pagesPrinted < total) {
    await set("partially_completed", `only ${job.pagesPrinted}/${total} pages printed`);
  } else if (job.status === "failed" && payment.status === "success" && !rs.some((r) => r.status !== "failed")) {
    findings.push({ level: "warn", text: "Paid job failed and no refund exists — retry the job or issue a refund" });
  } else if (job.status === "refund_pending" && payment.refundedPaise >= payment.amountPaise && rs.some((r) => r.status === "success")) {
    await set("refunded", "refund confirmed by gateway", { paymentStatus: "refunded" });
  } else if (job.status === "completed" && payment.status !== "refunded" && rs.some((r) => r.status !== "failed")) {
    findings.push({ level: "warn", text: "Job completed AND a refund exists — manual review required" });
  } else {
    findings.push({ level: "ok", text: "Print state and payment state are consistent" });
  }
  await db.insert(jobLogs).values({ jobId, message: `Reconciliation run by ${user.name}: ${findings.map((f) => f.text).join("; ")}`.slice(0, 900) });
  return { findings };
}
