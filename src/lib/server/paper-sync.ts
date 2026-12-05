import "server-only";
import { eq } from "drizzle-orm";
import { db } from "@/db";
import { devices } from "@/db/schema";

type PrinterLike = { id: string; model: string; name: string; supportsColor?: boolean | null };

export function isCanonPrinter(p: PrinterLike): boolean {
  const s = `${p.id} ${p.model} ${p.name}`.toLowerCase();
  return !!p.supportsColor || s.includes("canon") || s.includes("colour") || s.includes("color");
}

/**
 * The Pi agent treats `devices.kyocera_paper / canon_paper` as the source of truth: every heartbeat it adopts
 * those values and then reports them back, overwriting `printers.paper_remaining` ("telemetry").
 * So any admin paper change MUST also write the absolute level to the device row of the printer's own kiosk,
 * otherwise the next heartbeat silently reverts it.
 */
export async function setDevicePaperLevel(kioskId: string, printer: PrinterLike, level: number) {
  const [dev] = await db.select().from(devices).where(eq(devices.id, kioskId));
  if (!dev) return { synced: false as const, reason: `No device row for kiosk ${kioskId}; the agent will keep reporting its old paper count` };
  const canon = isCanonPrinter(printer);
  const kyoceraPaper = canon ? dev.kyoceraPaper ?? 0 : level;
  const canonPaper = canon ? level : dev.canonPaper ?? 0;
  await db
    .update(devices)
    .set({ kyoceraPaper, canonPaper, paperReady: kyoceraPaper > 0 || canonPaper > 0, updatedAt: new Date() })
    .where(eq(devices.id, kioskId));
  return { synced: true as const };
}
