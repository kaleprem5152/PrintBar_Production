/**
 * POST /api/admin/kiosks/pairing-codes  { deviceId, name?, location? }
 * Admin issues a 15-minute single-use pairing code bound to a device id. The code is shown
 * ONCE in this response; only its hash is stored. Permission: kiosks.configure.
 */
import { eq } from "drizzle-orm";
import { db } from "@/db";
import { devices } from "@/db/schema";
import { ApiError, route, str } from "@/lib/api";
import { DEVICE_ID_RE, createPairingCode } from "@/lib/server/kiosk-identity-core";
import { identityStore } from "@/lib/server/kiosk-identity";

export const dynamic = "force-dynamic";

export const POST = route("kiosks.configure", async ({ user, ip, body }) => {
  const b = await body();
  const deviceId = str(b.deviceId, "Device ID", { max: 32 });
  if (!DEVICE_ID_RE.test(deviceId)) throw new ApiError(400, "Device ID must be 3-32 characters: letters, digits, _ or -");
  const [existing] = await db.select().from(devices).where(eq(devices.id, deviceId));
  const name = existing?.name ?? str(b.name ?? deviceId, "Name", { max: 60 });
  const location = existing?.location ?? str(b.location ?? "Unassigned", "Location", { max: 120 });
  const { code, expiresAt } = await createPairingCode(identityStore, { deviceId, name, location, createdBy: user.email || user.name, ip });
  return {
    deviceId,
    code,
    expiresAt: expiresAt.toISOString(),
    message: "Shown once. On the Pi run: pair.py --server <URL> --code <CODE>. Valid 15 minutes, single use.",
  };
});
