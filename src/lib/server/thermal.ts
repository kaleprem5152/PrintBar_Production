import "server-only";
import { eq } from "drizzle-orm";
import { db } from "@/db";
import { devices } from "@/db/schema";
import { raiseAlert, resolveAlerts } from "@/lib/alerts";
import { parseThermal, thermalNeedsAlert } from "@/lib/server/order-state";

/**
 * Validate and persist the heartbeat `thermal` object for the AUTHENTICATED device (devices.thermal jsonb,
 * added by the schema lane). kiosks.id and devices.id are the same identifier, so alerts use it as kioskId.
 * Out-of-contract objects are ignored (the heartbeat itself still succeeds).
 * Alerts (existing alerts mechanism, de-duplicated by raiseAlert per kiosk+type): cpuTempC >= 75 or fault != null.
 * The alert auto-resolves once a valid report is back under the limit with no fault.
 */
export async function recordThermal(deviceId: string, raw: unknown): Promise<{ stored: boolean; alerted: boolean }> {
  if (raw === undefined || raw === null) return { stored: false, alerted: false };
  const t = parseThermal(raw);
  if (!t) {
    console.warn(`[thermal] rejected out-of-contract thermal object from ${deviceId}`);
    return { stored: false, alerted: false };
  }
  try {
    await db.update(devices).set({ thermal: t }).where(eq(devices.id, deviceId));
  } catch (e) {
    console.error(`[thermal] persist failed for ${deviceId}:`, (e as Error).message);
    return { stored: false, alerted: false };
  }
  const n = thermalNeedsAlert(t);
  try {
    if (n.alert) await raiseAlert({ kioskId: deviceId, type: "thermal_warning", details: n.details, source: "agent" });
    else await resolveAlerts({ kioskId: deviceId, types: ["thermal_warning"] });
  } catch (e) {
    console.error(`[thermal] alert failed for ${deviceId}:`, (e as Error).message);
  }
  return { stored: true, alerted: n.alert };
}
