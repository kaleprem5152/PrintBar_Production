import "server-only";
import { eq, sql } from "drizzle-orm";
import { db } from "@/db";
import { devices, maintenanceRecords, printers } from "@/db/schema";
import { audit } from "@/lib/api";
import { authorizeAdmin } from "@/lib/server/admin-auth";
import { logAuditEvent } from "@/lib/server/orders";
import { isCanonPrinter } from "@/lib/server/paper-sync";

export const dynamic = "force-dynamic";

/** Paper tray capacity in sheets (printers.paper_capacity default). A refill never exceeds it. */
const PAPER_CAPACITY = 250;

/**
 * Adds sheets to a device's paper counters. The device row (`devices.*_paper`) is what the Pi agent adopts on every
 * heartbeat, so it is updated first; the matching `printers` rows of the same kiosk are then set to the SAME absolute
 * level (not "+amount" independently) so the two tables cannot drift apart.
 */
export async function POST(req: Request) {
  const authz = await authorizeAdmin("inventory.manage");
  if (!authz.ok) return authz.res;
  const admin = authz.actor;

  const body = (await req.json().catch(() => ({}))) as { deviceId?: unknown; printer?: unknown; amount?: unknown };
  const deviceId = typeof body.deviceId === "string" && body.deviceId.trim() ? body.deviceId.trim().slice(0, 40) : "PB-K01";
  const printer = body.printer;
  const amount = typeof body.amount === "number" ? body.amount : body.amount === undefined ? 250 : Number.NaN;

  if (printer !== "kyocera" && printer !== "canon" && printer !== "both") {
    return Response.json({ error: "printer must be 'kyocera', 'canon', or 'both'" }, { status: 400 });
  }
  if (!Number.isInteger(amount) || amount < 1 || amount > 5000) {
    return Response.json({ error: "amount must be a whole number between 1 and 5000" }, { status: 400 });
  }

  try {
    const [current] = await db.select().from(devices).where(eq(devices.id, deviceId));
    if (!current) {
      return Response.json({ error: `Device ${deviceId} not found` }, { status: 404 });
    }

    const rows = await db.select().from(printers).where(eq(printers.kioskId, deviceId));
    const capOf = (canon: boolean) => rows.filter((p) => isCanonPrinter(p) === canon).reduce((m, p) => Math.min(m, p.paperCapacity), PAPER_CAPACITY);
    const capKyocera = capOf(false);
    const capCanon = capOf(true);
    const doK = printer === "kyocera" || printer === "both";
    const doC = printer === "canon" || printer === "both";

    // Atomic, capped at the tray capacity (250): LEAST(capacity, current + amount) in one statement.
    const [updated] = await db
      .update(devices)
      .set({
        kyoceraPaper: doK ? sql`least(${capKyocera}, ${devices.kyoceraPaper} + ${amount})` : devices.kyoceraPaper,
        canonPaper: doC ? sql`least(${capCanon}, ${devices.canonPaper} + ${amount})` : devices.canonPaper,
        paperReady: sql`(${doK ? sql`least(${capKyocera}, ${devices.kyoceraPaper} + ${amount})` : devices.kyoceraPaper} > 0 or ${doC ? sql`least(${capCanon}, ${devices.canonPaper} + ${amount})` : devices.canonPaper} > 0)`,
        updatedAt: new Date(),
      })
      .where(eq(devices.id, deviceId))
      .returning();
    const newKyocera = updated.kyoceraPaper;
    const newCanon = updated.canonPaper;
    const addedK = doK ? newKyocera - (current.kyoceraPaper ?? 0) : 0;
    const addedC = doC ? newCanon - (current.canonPaper ?? 0) : 0;

    // Mirror the same absolute level onto this kiosk's printer rows (admin dashboard view) and write a maintenance record
    // (operator + timestamp) per printer. A refill is a MANUAL (operator-entered) level, not a measurement.
    for (const prn of rows) {
      const canon = isCanonPrinter(prn);
      if ((canon && doC) || (!canon && doK)) {
        const level = canon ? newCanon : newKyocera;
        await db.update(printers).set({ paperRemaining: level, paperSource: "manual" }).where(eq(printers.id, prn.id));
        await db.insert(maintenanceRecords).values({
          printerId: prn.id,
          type: "paper_refill",
          note: `Refill requested +${amount} sheets; tray now ${level}/${prn.paperCapacity} (added ${canon ? addedC : addedK}${amount > (canon ? addedC : addedK) ? ", capped at tray capacity" : ""})`,
          performedBy: admin,
        });
      }
    }

    const details = { action: "paper_refill", printer, amountRequested: amount, addedKyocera: addedK, addedCanon: addedC, capped: (doK && addedK < amount) || (doC && addedC < amount), kyoceraPaper: newKyocera, canonPaper: newCanon };
    await logAuditEvent({ eventType: "admin_action", deviceId, actorId: admin, details });
    await audit({ user: authz.user, ip: authz.ip }, "inventory.paper_refill", "device", deviceId, details);

    return Response.json({
      ok: true,
      deviceId,
      kyoceraPaper: updated.kyoceraPaper,
      canonPaper: updated.canonPaper,
      paperReady: updated.paperReady,
      capped: details.capped,
      message: `Refilled ${printer} (requested +${amount}, tray capacity ${PAPER_CAPACITY}${details.capped ? ", capped" : ""}). Current Kyocera: ${updated.kyoceraPaper}, Canon: ${updated.canonPaper}.`,
    });
  } catch (err) {
    console.error("[refill-paper]", err);
    return Response.json({ error: "Could not record the refill" }, { status: 500 });
  }
}
