/**
 * Next 16 proxy (formerly middleware). OPTIMISTIC kiosk gate only: cookie presence.
 * The authoritative check (hash lookup, revocation, device status) runs in /kiosk pages and in
 * every /api/kiosk/* handler (see lib/server/kiosk-identity.ts). Cheap by design: no DB here.
 * /kiosk/enter (cookie exchange) and /kiosk-unavailable are not matched for gating.
 */
import { NextResponse } from "next/server";
import type { NextRequest } from "next/server";

const KIOSK_COOKIE = "pb_kiosk";

export function proxy(req: NextRequest) {
  const { pathname } = req.nextUrl;
  if (pathname === "/kiosk/enter" || pathname.startsWith("/kiosk/enter/")) return NextResponse.next();
  if (req.cookies.get(KIOSK_COOKIE)?.value) return NextResponse.next();
  if (pathname.startsWith("/api/")) {
    return NextResponse.json({ error: "This endpoint is only available on a PrintBar kiosk." }, { status: 401, headers: { "Cache-Control": "no-store" } });
  }
  return NextResponse.redirect(new URL("/kiosk-unavailable", req.url), 307);
}

export const config = {
  matcher: ["/kiosk", "/kiosk/:path*", "/api/kiosk/:path*"],
};
