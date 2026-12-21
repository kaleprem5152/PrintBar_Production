import { asc, desc, eq } from "drizzle-orm";
import { db } from "@/db";
import { jobLogs, payments, printAttempts, printJobs, refunds } from "@/db/schema";
import { ApiError, audit, int, oneOf, route, str } from "@/lib/api";
import { cashfreeStatus } from "@/lib/cashfree";
import { cancelEligibility, cancelJob, reconcileJob, resolveManualReview, retryEligibility, retryJob } from "@/lib/jobs";
import { computeEligibility, initiateRefund } from "@/lib/refunds";
import { getGroup } from "@/lib/settings";

export const dynamic = "force-dynamic";

/**
 * Admin "retry" enqueues a `print_job` device command, but the kiosk agent (raspberry-pi-agent/agent.py
 * _execute_command) has no handler for it and answers "Unsupported command". The retry attempt would sit
 * "queued" forever and the customer would never get a print. Disabled until the agent/queue integration exists.
 */
const RETRY_ENABLED = false as boolean;
const RETRY_DISABLED_REASON =
  "Retry is temporarily disabled: the kiosk agent cannot run admin retry commands yet, so the job would never print. Issue a refund or ask the customer to re-print at the kiosk.";

export const GET = route<{ id: string }>("jobs.view", async ({ params, user }) => {
  const [job] = await db.select().from(printJobs).where(eq(printJobs.id, params.id));
  if (!job) throw new ApiError(404, "Job not found");
  const pays = await db.select().from(payments).where(eq(payments.jobId, job.id)).orderBy(desc(payments.id));
  const payment = pays[0];
  const rs = payment ? await db.select().from(refunds).where(eq(refunds.paymentId, payment.id)).orderBy(desc(refunds.id)) : [];
  const attempts = await db.select().from(printAttempts).where(eq(printAttempts.jobId, job.id)).orderBy(asc(printAttempts.attemptNo));
  const logs = await db.select().from(jobLogs).where(eq(jobLogs.jobId, job.id)).orderBy(asc(jobLogs.createdAt)).limit(200);
  const proc = await getGroup("processing");
  const cleanup = await getGroup("cleanup");
  const canPay = user.permissions.includes("payments.view");
  return {
    job,
    payment: canPay ? payment ?? null : null,
    refunds: canPay ? rs : [],
    attempts,
    logs,
    retry: RETRY_ENABLED ? retryEligibility(job, payment, rs, attempts, proc.maxRetries) : { ok: false as const, reason: RETRY_DISABLED_REASON },
    cancel: cancelEligibility(job),
    refund: computeEligibility(job, payment, rs),
    gateway: cashfreeStatus().configured,
    documentPolicy: { deleteAfterMin: cleanup.deleteDocumentsAfterMin, deleted: !!job.documentDeletedAt },
  };
});

export const POST = route<{ id: string }>(["jobs.manage", "refunds.manage"], async ({ params, user, ip, body }) => {
  const b = await body();
  const action = oneOf(b.action, "action", ["retry", "cancel", "reconcile", "refund", "resolve_review"] as const);
  const need = action === "refund" ? "refunds.manage" : "jobs.manage";
  if (!user.permissions.includes(need)) throw new ApiError(403, "You don't have permission to do this");
  const id = params.id;
  if (action === "retry") {
    if (!RETRY_ENABLED) throw new ApiError(409, RETRY_DISABLED_REASON);
    const r = await retryJob(id, user);
    await audit({ user, ip }, "job.retry", "job", id, r);
    return { ok: true, message: `Retry queued on ${r.printerId}${r.failover ? " (failover printer)" : ""}. Waiting for the kiosk agent to pick it up — no new payment was created.` };
  }
  if (action === "resolve_review") {
    const resolution = oneOf(b.resolution, "resolution", ["printed", "not_printed"] as const);
    const note = str(b.note, "Note", { min: 10, max: 300 });
    const r = await resolveManualReview(id, user, resolution, note);
    await audit({ user, ip }, "job.resolve_review", "job", id, { resolution, note, status: r.status });
    return { ok: true, status: r.status, message: resolution === "printed" ? "Marked as printed (completed)." : "Marked as not printed (failed). Issue a refund if appropriate - the job is never reprinted automatically." };
  }
  if (action === "cancel") {
    const r = await cancelJob(id, user);
    await audit({ user, ip }, "job.cancel", "job", id, r);
    return { ok: true, message: r.paid ? "Job cancelled. Payment was captured — a refund is now eligible." : "Job cancelled." };
  }
  if (action === "reconcile") {
    const r = await reconcileJob(id, user);
    await audit({ user, ip }, "job.reconcile", "job", id, { findings: r.findings.length });
    return { ok: true, message: "Reconciliation complete", ...r };
  }
  const reason = str(b.reason, "Reason", { min: 5, max: 200 });
  const amountPaise = b.amountPaise != null && b.amountPaise !== "" ? int(b.amountPaise, "Amount", { min: 100 }) : undefined;
  const refund = await initiateRefund(user, { jobId: id, amountPaise, reason });
  await audit({ user, ip }, "refund.initiate", "job", id, { refundRef: refund.refundRef, amountPaise: refund.amountPaise, reason, status: refund.status });
  return {
    ok: true,
    refund,
    message:
      refund.status === "success"
        ? "Refund confirmed by the gateway."
        : refund.status === "failed"
          ? `Gateway rejected the refund: ${refund.gatewayMessage ?? "unknown"}`
          : refund.status === "processing"
            ? "Refund accepted by Cashfree and is processing. It will show as refunded only after gateway confirmation."
            : "Refund recorded. It is NOT complete — " + (refund.gatewayMessage ?? "awaiting gateway submission"),
  };
});
