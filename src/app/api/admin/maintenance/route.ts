import { eq } from "drizzle-orm";
import { db } from "@/db";
import { devices } from "@/db/schema";
import { audit } from "@/lib/api";
import { authorizeAdmin } from "@/lib/server/admin-auth";
import { logAuditEvent, setDeviceMaintenance } from "@/lib/server/orders";

export const dynamic = "force-dynamic";

export async function POST(req: Request) {
  const authz = await authorizeAdmin("kiosks.control");
  if (!authz.ok) return authz.res;
  const admin = authz.actor;

  const { deviceId, maintenanceMode } = (await req.json().catch(() => ({}))) as {
    deviceId?: string;
    maintenanceMode?: boolean;
  };

  if (typeof deviceId !== "string" || !deviceId || typeof maintenanceMode !== "boolean") {
    return Response.json({ error: "deviceId and maintenanceMode (true/false) are required." }, { status: 400 });
  }

  const [known] = await db.select({ id: devices.id }).from(devices).where(eq(devices.id, deviceId));
  if (!known) return Response.json({ error: `Device ${deviceId} not found` }, { status: 404 });

  await setDeviceMaintenance(deviceId, maintenanceMode);

  await logAuditEvent({
    eventType: "admin_action",
    deviceId,
    actorId: admin,
    details: { action: "toggle_maintenance", maintenanceMode },
  });

  await audit({ user: authz.user, ip: authz.ip }, "kiosk.maintenance", "device", deviceId, { maintenanceMode });

  return Response.json({ ok: true, deviceId, maintenanceMode });
}
