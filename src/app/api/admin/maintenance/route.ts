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

  if (!deviceId || maintenanceMode === undefined) {
    return Response.json({ error: "deviceId and maintenanceMode are required." }, { status: 400 });
  }

  await setDeviceMaintenance(deviceId, maintenanceMode);

  await logAuditEvent({
    eventType: "admin_action",
    deviceId,
    actorId: admin,
    details: { action: "toggle_maintenance", maintenanceMode },
  });

  return Response.json({ ok: true, deviceId, maintenanceMode });
}
