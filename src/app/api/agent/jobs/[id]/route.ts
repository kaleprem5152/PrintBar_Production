import { and, eq } from "drizzle-orm";
import type { NextRequest } from "next/server";
import { db } from "@/db";
import { jobLogs, orders, printAttempts, printers, printJobs } from "@/db/schema";
import { authenticateAgent } from "@/lib/agent";
import { LIVE_PRINT_STATUSES } from "@/lib/server/order-state";

export const dynamic = "force-dynamic";

/**
 * Agent reports print-attempt progress: { attemptNo, status: printing|succeeded|failed|partial, pagesPrinted, error?, cupsJobId? }
 * Closes the loop for dashboard-queued retries. A terminal attempt can never be re-opened (no duplicate print).
 * The job must belong to the AUTHENTICATED device (print_jobs.kiosk_id) and, when an orders-ledger row exists,
 * that order must still be live: a cancelled / refunded / parked order can never be moved by an agent report.
 */
export async function POST(req: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  const au = await authenticateAgent(req);
  if (!au.ok) return au.res;
  const { id } = await ctx.params;
  const b = (await req.json().catch(() => ({}))) as { attemptNo?: number; status?: string; pagesPrinted?: number; error?: string; cupsJobId?: string };
  if (!["printing", "succeeded", "failed", "partial"].includes(b.status ?? "") || !Number.isInteger(b.attemptNo)) {
    return Response.json({ error: "attemptNo and valid status required" }, { status: 400 });
  }
  const res = await db.transaction(async (tx) => {
    const [job] = await tx.select().from(printJobs).where(eq(printJobs.id, id)).for("update");
    // Another device's job is reported as "not found" (no existence oracle).
    if (!job || job.kioskId !== au.deviceId) return { code: 404, body: { error: "Job not found" } };
    const [ord] = await tx.select({ status: orders.status }).from(orders).where(eq(orders.orderId, id));
    if (ord && !(LIVE_PRINT_STATUSES as readonly string[]).includes(ord.status)) {
      return { code: 409, body: { error: `Order is '${ord.status}'; report rejected` } };
    }
    if (["cancelled", "refund_pending", "refunded"].includes(job.status)) {
      return { code: 409, body: { error: `Job is '${job.status}'; report rejected` } };
    }
    const [a] = await tx.select().from(printAttempts).where(and(eq(printAttempts.jobId, id), eq(printAttempts.attemptNo, b.attemptNo!)));
    if (!a) return { code: 404, body: { error: "Attempt not found" } };
    if (a.printerId) {
      const [p] = await tx.select({ kioskId: printers.kioskId }).from(printers).where(eq(printers.id, a.printerId));
      if (p && p.kioskId !== au.deviceId) return { code: 404, body: { error: "Attempt not found" } };
    }
    if (!["queued", "printing"].includes(a.status)) return { code: 409, body: { error: "Attempt already finished" } };
    const total = job.pages * job.copies;
    const printed = Math.max(0, Math.min(total, Math.round(Number(b.pagesPrinted ?? 0))));
    const terminal = b.status !== "printing";
    await tx.update(printAttempts).set({ status: b.status!, pagesPrinted: printed, error: b.error?.slice(0, 300) ?? null, cupsJobId: b.cupsJobId ?? a.cupsJobId, endedAt: terminal ? new Date() : null }).where(and(eq(printAttempts.id, a.id), eq(printAttempts.status, a.status)));
    const jobStatus = b.status === "printing" ? "printing" : b.status === "succeeded" ? "completed" : printed > 0 ? "partially_completed" : "failed";
    await tx.update(printJobs).set({ status: jobStatus, pagesPrinted: b.status === "succeeded" ? total : Math.max(job.pagesPrinted, printed), errorCode: b.status === "failed" || b.status === "partial" ? "printer_error" : null, errorMessage: b.error?.slice(0, 300) ?? null, updatedAt: new Date() }).where(eq(printJobs.id, id));
    if (b.status === "succeeded" && a.printerId) await tx.update(printers).set({ lastSuccessfulPrintAt: new Date() }).where(eq(printers.id, a.printerId));
    await tx.insert(jobLogs).values({ jobId: id, level: b.status === "failed" ? "error" : "info", message: `Attempt #${a.attemptNo}: ${b.status} (${printed}/${total} pages)${b.error ? ` — ${b.error}` : ""}` });
    return { code: 200, body: { ok: true } };
  });
  return Response.json(res.body, { status: res.code });
}
