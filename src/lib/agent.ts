import type { NextRequest } from "next/server";
import { authenticateDevice } from "@/lib/server/device-auth";

/**
 * Unified Kiosk-Agent Authentication Middleware.
 * Strictly enforces canonical HMAC-SHA256 signature verification.
 * Raw secret headers (x-agent-key) are completely eliminated.
 *
 * The authenticated deviceId is RETURNED and is the only identity the routes may use: a kiosk id taken
 * from the query string or body is just a claim and must equal it (see `kioskMatches`). Device A's
 * valid signature can therefore never read, ack or report for device B's commands/jobs.
 */
export async function authenticateAgent(
  req: NextRequest,
  opts: { queryDependent?: boolean } = {},
): Promise<{ ok: true; deviceId: string } | { ok: false; res: Response }> {
  const result = await authenticateDevice(req, opts);
  if (!result.ok || !result.deviceId) {
    return {
      ok: false,
      res: Response.json({ error: result.error || "Unauthorized: invalid device signature" }, { status: 401 }),
    };
  }
  return { ok: true, deviceId: result.deviceId };
}

/** kiosks.id and devices.id are the same identifier (the Pi sends kioskId = DEVICE_ID). */
export function kioskMatches(deviceId: string, claimedKioskId: unknown): boolean {
  return typeof claimedKioskId === "string" && claimedKioskId.length > 0 && claimedKioskId === deviceId;
}

export function kioskForbidden(): Response {
  return Response.json({ error: "kioskId does not match the authenticated device" }, { status: 403 });
}

/** Back-compat wrapper: null when authorised. Prefer authenticateAgent (it also yields the deviceId). */
export async function agentAuth(req: NextRequest): Promise<Response | null> {
  const a = await authenticateAgent(req);
  return a.ok ? null : a.res;
}
