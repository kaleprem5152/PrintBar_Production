/**
 * POST /api/device/pair   { "code": "ABCD-EFGH-JKLM" }
 * Unauthenticated by design (the one-time code is the credential). Redeems an admin-issued,
 * 15-minute, single-use pairing code, returns the device's unique secret ONCE.
 * Bounded by a DB-backed failure cap (all clients), so codes cannot be brute-forced via many IPs.
 * Errors are generic; the precise reason (unknown/used/expired) goes to the audit log only.
 */
import { redeemPairingCode } from "@/lib/server/kiosk-identity-core";
import { clientIpOf, deviceKeyMaster, identityStore } from "@/lib/server/kiosk-identity";

export const dynamic = "force-dynamic";

export async function POST(req: Request) {
  const body = (await req.json().catch(() => ({}))) as { code?: unknown };
  const code = typeof body.code === "string" ? body.code.slice(0, 64) : "";
  try {
    const r = await redeemPairingCode(identityStore, { code, ip: clientIpOf(req), master: deviceKeyMaster() });
    if (!r.ok) {
      return Response.json({ error: r.error }, { status: r.status, headers: { "Cache-Control": "no-store", ...(r.status === 429 ? { "Retry-After": "900" } : {}) } });
    }
    return Response.json(
      { deviceId: r.deviceId, secret: r.secret, name: r.name, location: r.location, authVersion: 2 },
      { headers: { "Cache-Control": "no-store" } },
    );
  } catch (e) {
    console.error("[pair] error:", (e as Error).message);
    return Response.json({ error: "Pairing unavailable." }, { status: 503, headers: { "Cache-Control": "no-store" } });
  }
}
