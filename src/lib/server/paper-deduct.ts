import "server-only";
import { eq, sql } from "drizzle-orm";
import { db } from "@/db";
import { deviceEvents, devices, printers } from "@/db/schema";
import { isCanonPrinter } from "@/lib/server/paper-sync";

type DbTx = Parameters<Parameters<typeof db.transaction>[0]>[0];

export type PaperDeduction = {
  deviceId: string;
  attemptId: string;
  orderId: string;
  printer: "kyocera_pa3500x" | "canon_gx6170";
  /** Physical sheets (duplex already halved by the caller via sheetsForPages). */
  sheets: number;
  pages: number;
  /** verified = confirmed by the complete/reconcile evidence; reported = agent counter on a failed attempt. */
  kind: "verified" | "reported";
  now: Date;
};

/**
 * Atomically decrement ESTIMATED paper for one finished print attempt.
 *
 * - Idempotent per attempt: a ledger row (device_events.event_id = `paper:<attemptId>`, action `paper_deduct`)
 *   is inserted first with ON CONFLICT DO NOTHING; when it already exists nothing is deducted again, so a
 *   replayed complete, a complete after reconcile, or a fail after a partial can never double count.
 *   The ledger doubles as the per-printer deduction history (printer, sheets, pages, kind in the payload).
 * - The decrement is a single SQL expression (`GREATEST(0, col - n)`), not read-then-write, so concurrent
 *   completions on the same kiosk cannot lose updates.
 * - Only the printers of THIS kiosk are touched (the old code updated every kiosk's matching printers).
 * - The printer row is marked `estimated` afterwards: a telemetry (measured) level that we subtract from is an
 *   estimate again until the next measurement arrives.
 */
export async function deductPaperForAttempt(tx: DbTx, d: PaperDeduction): Promise<{ deducted: boolean; duplicate: boolean }> {
  if (!Number.isInteger(d.sheets) || d.sheets <= 0) return { deducted: false, duplicate: false };

  const inserted = await tx
    .insert(deviceEvents)
    .values({
      eventId: `paper:${d.attemptId}`,
      orderId: d.orderId,
      deviceId: d.deviceId,
      action: "paper_deduct",
      payload: { attemptId: d.attemptId, printer: d.printer, sheets: d.sheets, pages: d.pages, kind: d.kind },
    })
    .onConflictDoNothing()
    .returning({ eventId: deviceEvents.eventId });
  if (inserted.length === 0) return { deducted: false, duplicate: true };

  const isCanon = d.printer === "canon_gx6170";
  const n = d.sheets;
  if (isCanon) {
    await tx
      .update(devices)
      .set({
        canonPaper: sql`greatest(0, ${devices.canonPaper} - ${n})`,
        paperReady: sql`(${devices.kyoceraPaper} > 0 or greatest(0, ${devices.canonPaper} - ${n}) > 0)`,
        updatedAt: d.now,
      })
      .where(eq(devices.id, d.deviceId));
  } else {
    await tx
      .update(devices)
      .set({
        kyoceraPaper: sql`greatest(0, ${devices.kyoceraPaper} - ${n})`,
        paperReady: sql`(greatest(0, ${devices.kyoceraPaper} - ${n}) > 0 or ${devices.canonPaper} > 0)`,
        updatedAt: d.now,
      })
      .where(eq(devices.id, d.deviceId));
  }

  // Fleet view: only this kiosk's printer(s) of the same family.
  const rows = await tx.select().from(printers).where(eq(printers.kioskId, d.deviceId));
  for (const prn of rows) {
    if (isCanonPrinter(prn) !== isCanon) continue;
    await tx
      .update(printers)
      .set({
        paperRemaining: sql`greatest(0, coalesce(${printers.paperRemaining}, ${printers.paperCapacity}) - ${n})`,
        paperSource: "estimated",
        totalPages: sql`${printers.totalPages} + ${Math.max(0, d.pages)}`,
        lastSuccessfulPrintAt: d.kind === "verified" ? d.now : printers.lastSuccessfulPrintAt,
      })
      .where(eq(printers.id, prn.id));
  }
  return { deducted: true, duplicate: false };
}
