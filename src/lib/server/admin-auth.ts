import "server-only";
import { cookies, headers } from "next/headers";
import { getAuth, revokeSessionByToken, SESSION_COOKIE, type AuthUser } from "@/lib/auth";
import type { Permission } from "@/lib/rbac";
import { eq } from "drizzle-orm";
import { db } from "@/db";
import { adminUsers } from "@/db/schema";
import { audit } from "@/lib/api";
import { checkCrossSite, clientIpFromHeaders, configuredAllowedOrigins, isMutatingMethod } from "@/lib/server/security";

type Authz =
  | { ok: true; actor: string; userId: number; user: Pick<AuthUser, "id" | "name" | "role">; ip: string | null }
  | { ok: false; res: Response };

/**
 * Server-side admin check for routes that do not use the route() wrapper.
 * Requires a valid, unrevoked DB session AND the given permission.
 * (The old `pb_admin_session` cookie is no longer accepted: any value passed.)
 */
export async function authorizeAdmin(perm: Permission | null, req?: Request): Promise<Authz> {
  // CSRF. With `req` we know the real method. Without it (older callers) we cannot, so we apply the
  // state-changing rules whenever the browser sent Origin / Sec-Fetch-Site (cross-site requests always do).
  const h = req ? req.headers : await headers();
  const method = req ? req.method : h.get("origin") !== null || h.get("sec-fetch-site") !== null ? "POST" : "GET";
  if (isMutatingMethod(method) && checkCrossSite(h, method, configuredAllowedOrigins())) {
    return { ok: false, res: Response.json({ error: "Cross-site request blocked" }, { status: 403 }) };
  }
  const user = await getAuth();
  if (!user) return { ok: false, res: Response.json({ error: "Unauthorized" }, { status: 401 }) };
  if (user.mustChangePassword) {
    return { ok: false, res: Response.json({ error: "You must change your temporary password before continuing", code: "password_change_required" }, { status: 403 }) };
  }
  if (perm && !user.permissions.includes(perm)) {
    return { ok: false, res: Response.json({ error: "Forbidden" }, { status: 403 }) };
  }
  return { ok: true, actor: user.email || user.name, userId: user.id, user: { id: user.id, name: user.name, role: user.role }, ip: clientIpFromHeaders(h) };
}

/**
 * Logs out: revokes the server-side session by the cookie token (works even if the session is already
 * idle-expired), clears cookies, and returns the revoked session's user id (null if there was none).
 */
export async function clearAdminSessionCookie(): Promise<number | null> {
  const jar = await cookies();
  const revoked = await revokeSessionByToken(jar.get(SESSION_COOKIE)?.value);
  jar.delete("pb_admin_session");
  jar.delete(SESSION_COOKIE);
  return revoked?.userId ?? null;
}

/** Shared handler for all three logout endpoints: CSRF check, DB revoke, cookie clear, audit entry. */
export async function logoutResponse(req: Request): Promise<Response> {
  if (checkCrossSite(req.headers, req.method, configuredAllowedOrigins())) {
    return Response.json({ error: "Cross-site request blocked" }, { status: 403 });
  }
  const userId = await clearAdminSessionCookie();
  if (userId != null) {
    const [u] = await db.select({ id: adminUsers.id, name: adminUsers.name, role: adminUsers.role }).from(adminUsers).where(eq(adminUsers.id, userId));
    await audit({ user: u ?? null, ip: clientIpFromHeaders(req.headers) }, "auth.logout", "session", userId);
  }
  return Response.json({ ok: true });
}
