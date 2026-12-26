import "server-only";
import { and, eq, gt, sql } from "drizzle-orm";
import { db } from "@/db";
import { auditEvents } from "@/db/schema";
import { isProduction } from "@/lib/server/security";

export const IN_PIPELINE = new Set([
  "pin_accepted",
  "queued",
  "claimed",
  "processing",
  "printing",
  "fallback_pending",
  "fallback_printing",
  "completed",
]);

/** A kiosk may only see orders its own device accepted (null = accepted before per-device binding). */
export function ownedByDevice(o: { deviceId: string | null; status: string; isDemo?: boolean | null }, deviceId: string): boolean {
  if (o.isDemo && !isProduction()) return true;
  return o.deviceId === deviceId || (o.deviceId == null && IN_PIPELINE.has(o.status));
}

/** How long after a correct PIN the print button works. The kiosk's own order screen resets long before this. */
const START_WINDOW_MS = 15 * 60_000;

/** True when this kiosk has just accepted the order's PIN (audit row written by verify-pin). */
export async function pinVerifiedOnDevice(orderId: string, deviceId: string, now = Date.now()): Promise<boolean> {
  const [row] = await db
    .select({ id: auditEvents.id })
    .from(auditEvents)
    .where(
      and(
        eq(auditEvents.eventType, "pin_verified"),
        eq(auditEvents.orderId, orderId),
        eq(auditEvents.deviceId, deviceId),
        gt(auditEvents.createdAt, new Date(now - START_WINDOW_MS)),
        sql`${auditEvents.details}->>'outcome' = 'accepted'`,
      ),
    )
    .limit(1);
  return !!row;
}
