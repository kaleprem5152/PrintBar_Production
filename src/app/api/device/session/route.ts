/**
 * POST /api/device/session   (device-signed, v2 per-device credential only)
 * Mints a one-time, 60-second kiosk enter token. The Pi's launcher opens
 *   <server>/kiosk/enter?token=<token>
 * which exchanges it for an HttpOnly cookie. The device secret never reaches browser JS.
 */
import { authenticateDevice } from "@/lib/server/device-auth";
import { identityStore } from "@/lib/server/kiosk-identity";
import { mintEnterToken } from "@/lib/server/kiosk-identity-core";

export const dynamic = "force-dynamic";

export async function POST(req: Request) {
  const auth = await authenticateDevice(req);
  if (!auth.ok) return Response.json({ error: auth.error }, { status: 401, headers: { "Cache-Control": "no-store" } });
  if (auth.mode !== "v2") {
    return Response.json({ error: "Kiosk sessions require a paired per-device credential." }, { status: 403, headers: { "Cache-Control": "no-store" } });
  }
  const { token, expiresAt } = await mintEnterToken(identityStore, auth.deviceId!);
  return Response.json(
    { token, path: `/kiosk/enter?token=${encodeURIComponent(token)}`, expiresAt: expiresAt.toISOString() },
    { headers: { "Cache-Control": "no-store" } },
  );
}
