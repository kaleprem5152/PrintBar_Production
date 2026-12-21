/**
 * POST /api/admin/kiosks/[id]/rotate { invalidateNow?: boolean, confirm: true }
 * Issues a fresh pairing code for this device. The current credential keeps working until the Pi
 * redeems the code with pair.py (no downtime) unless invalidateNow=true (clears it immediately).
 */
import { eq } from "drizzle-orm";
import { db } from "@/db";
import { devices } from "@/db/schema";
import { ApiError, route } from "@/lib/api";
import { rotateDevice } from "@/lib/server/kiosk-identity-core";
import { identityStore } from "@/lib/server/kiosk-identity";

export const dynamic = "force-dynamic";

export const POST = route<{ id: string }>("kiosks.configure", async ({ params, user, ip, body }) => {
  const b = await body();
  if (b.confirm !== true) throw new ApiError(400, "Rotating a device credential requires confirmation");
  const [d] = await db.select().from(devices).where(eq(devices.id, params.id));
  if (!d) throw new ApiError(404, "Device not found");
  const { code, expiresAt } = await rotateDevice(identityStore, {
    deviceId: d.id, name: d.name, location: d.location, actor: user.email || user.name, ip, invalidateNow: b.invalidateNow === true,
  });
  return { deviceId: d.id, code, expiresAt: expiresAt.toISOString(), message: "Shown once. Run pair.py on the Pi with this code to switch to the new credential." };
});
