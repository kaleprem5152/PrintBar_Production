import "server-only";
import { cookies } from "next/headers";
import { getAuth, revokeSession, SESSION_COOKIE } from "@/lib/auth";
import type { Permission } from "@/lib/rbac";

type Authz = { ok: true; actor: string; userId: number } | { ok: false; res: Response };

/**
 * Server-side admin check for routes that do not use the route() wrapper.
 * Requires a valid, unrevoked DB session AND the given permission.
 * (The old `pb_admin_session` cookie is no longer accepted: any value passed.)
 */
export async function authorizeAdmin(perm: Permission | null): Promise<Authz> {
  const user = await getAuth();
  if (!user) return { ok: false, res: Response.json({ error: "Unauthorized" }, { status: 401 }) };
  if (perm && !user.permissions.includes(perm)) {
    return { ok: false, res: Response.json({ error: "Forbidden" }, { status: 403 }) };
  }
  return { ok: true, actor: user.email || user.name, userId: user.id };
}

/** Logs out: revokes the server-side session (not just the cookie) and clears cookies. */
export async function clearAdminSessionCookie() {
  const user = await getAuth();
  if (user) await revokeSession(user.sessionId);
  const jar = await cookies();
  jar.delete("pb_admin_session");
  jar.delete(SESSION_COOKIE);
}
