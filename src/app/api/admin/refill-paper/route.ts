import "server-only";
import { eq } from "drizzle-orm";
import { db } from "@/db";
import { devices, printers } from "@/db/schema";
import { audit } from "@/lib/api";
import { authorizeAdmin } from "@/lib/server/admin-auth";
import { logAuditEvent } from "@/lib/server/orders";
import { isCanonPrinter } from "@/lib/server/paper-sync";

export const dynamic = "force-dynamic";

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

    const newKyocera = (current.kyoceraPaper ?? 0) + (printer === "kyocera" || printer === "both" ? amount : 0);
    const newCanon = (current.canonPaper ?? 0) + (printer === "canon" || printer === "both" ? amount : 0);

    const [updated] = await db
      .update(devices)
      .set({ kyoceraPaper: newKyocera, canonPaper: newCanon, paperReady: newKyocera > 0 || newCanon > 0, updatedAt: new Date() })
      .where(eq(devices.id, deviceId))
      .returning();

    // Mirror the same absolute level onto this kiosk's printer rows (admin dashboard view).
    const rows = await db.select().from(printers).where(eq(printers.kioskId, deviceId));
    for (const prn of rows) {
      const canon = isCanonPrinter(prn);
      if ((canon && (printer === "canon" || printer === "both")) || (!canon && (printer === "kyocera" || printer === "both"))) {
        await db.update(printers).set({ paperRemaining: canon ? newCanon : newKyocera, paperSource: "manual" }).where(eq(printers.id, prn.id));
      }
    }

    const details = { action: "paper_refill", printer, amountAdded: amount, kyoceraPaper: newKyocera, canonPaper: newCanon };
    await logAuditEvent({ eventType: "admin_action", deviceId, actorId: admin, details });
    await audit({ user: authz.user, ip: authz.ip }, "inventory.paper_refill", "device", deviceId, details);

    return Response.json({
      ok: true,
      deviceId,
      kyoceraPaper: updated.kyoceraPaper,
      canonPaper: updated.canonPaper,
      paperReady: updated.paperReady,
      message: `Successfully refilled ${amount} sheets to ${printer}. Current Kyocera: ${updated.kyoceraPaper}, Canon: ${updated.canonPaper}.`,
    });
  } catch (err) {
    console.error("[refill-paper]", err);
    return Response.json({ error: "Could not record the refill" }, { status: 500 });
  }
}
