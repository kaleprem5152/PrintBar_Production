/**
 * GET /kiosk/enter?token=...
 * Exchanges the one-time token (minted by the Pi via signed POST /api/device/session) for an
 * HttpOnly, SameSite=Strict kiosk session cookie, then redirects (303) to /kiosk with the token
 * stripped from the URL. Invalid / used / expired token, or a revoked device -> plain
 * "only available on a PrintBar kiosk" page.
 */
import { KIOSK_COOKIE, redeemEnterToken } from "@/lib/server/kiosk-identity-core";
import { identityStore } from "@/lib/server/kiosk-identity";
import { clientIpFromHeaders } from "@/lib/server/security";

export const dynamic = "force-dynamic";

function redirectTo(location: string, setCookie?: string): Response {
  const h = new Headers({ Location: location, "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" });
  if (setCookie) h.append("Set-Cookie", setCookie);
  return new Response(null, { status: 303, headers: h });
}

export async function GET(req: Request) {
  const url = new URL(req.url);
  const token = url.searchParams.get("token") ?? "";
  let r: Awaited<ReturnType<typeof redeemEnterToken>>;
  try {
    r = await redeemEnterToken(identityStore, token, clientIpFromHeaders(req.headers));
  } catch {
    r = { ok: false };
  }
  if (!r.ok) return redirectTo("/kiosk-unavailable");

  const https = process.env.NODE_ENV === "production" || url.protocol === "https:" || req.headers.get("x-forwarded-proto") === "https";
  const cookie = [
    `${KIOSK_COOKIE}=${r.cookie}`,
    "Path=/",
    `Max-Age=${r.maxAgeSec}`,
    "HttpOnly",
    "SameSite=Strict",
    https ? "Secure" : "",
  ].filter(Boolean).join("; ");
  return redirectTo("/kiosk", cookie);
}
