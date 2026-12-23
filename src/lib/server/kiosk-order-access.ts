import "server-only";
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
