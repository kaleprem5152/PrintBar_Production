/** POST /api/admin/kiosks/[id]/revoke — immediately rejects the device and kills its kiosk sessions. */
import { ApiError, route } from "@/lib/api";
import { revokeDevice } from "@/lib/server/kiosk-identity-core";
import { identityStore } from "@/lib/server/kiosk-identity";

export const dynamic = "force-dynamic";

export const POST = route<{ id: string }>("kiosks.configure", async ({ params, user, ip, body }) => {
  const b = await body();
  if (b.confirm !== true) throw new ApiError(400, "Revoking a device requires confirmation");
  const ok = await revokeDevice(identityStore, params.id, user.email || user.name, ip);
  if (!ok) throw new ApiError(404, "Device not found");
  return { ok: true, message: "Device revoked. Its requests are rejected immediately; issue a new pairing code to re-enable it." };
});
