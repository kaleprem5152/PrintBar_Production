import { createHash, randomBytes, scryptSync } from "crypto";
import { cache } from "react";
import { cookies, headers } from "next/headers";
import { and, eq, isNull, ne } from "drizzle-orm";
import { db } from "@/db";
import { adminSessions, adminUsers } from "@/db/schema";
import { getRolePermissions } from "./settings";
import type { Permission } from "./rbac";
import { SESSION_ABSOLUTE_HOURS, sessionExpired } from "./server/security";

export const SESSION_COOKIE = "pb_session";
/** Absolute session lifetime. Idle timeout (30 min sliding) is enforced in getAuth via sessionExpired(). */
export const SESSION_HOURS = SESSION_ABSOLUTE_HOURS;

export type AuthUser = {
  id: number;
  email: string;
  name: string;
  role: string;
  permissions: Permission[];
  sessionId: string;
  mustChangePassword: boolean;
};

export function hashPassword(pw: string): string {
  const salt = randomBytes(16).toString("hex");
  const h = scryptSync(pw, salt, 64).toString("hex");
  return `scrypt$${salt}$${h}`;
}

// Only salted scrypt hashes are accepted; see ./server/security.ts.
export { verifyPassword } from "./server/security";

export const sha = (s: string) => createHash("sha256").update(s).digest("hex");

export async function createSession(userId: number, ip: string | null, ua: string | null) {
  const token = randomBytes(32).toString("hex");
  const expiresAt = new Date(Date.now() + SESSION_HOURS * 3600_000);
  await db.insert(adminSessions).values({ id: sha(token), userId, ip, userAgent: ua?.slice(0, 300) ?? null, expiresAt });
  return { token, expiresAt };
}

export async function revokeSession(id: string) {
  await db.update(adminSessions).set({ revokedAt: new Date() }).where(and(eq(adminSessions.id, id), isNull(adminSessions.revokedAt)));
}

/** Revokes the session behind a raw cookie token (used by logout and login rotation). Returns the row if one was live. */
export async function revokeSessionByToken(token: string | undefined | null) {
  if (!token) return null;
  const [row] = await db
    .update(adminSessions)
    .set({ revokedAt: new Date() })
    .where(and(eq(adminSessions.id, sha(token)), isNull(adminSessions.revokedAt)))
    .returning();
  return row ?? null;
}

/** Revokes every live session of one user, or of everyone (optionally keeping one session). Returns the count. */
export async function revokeSessions(opts: { userId?: number; exceptSessionId?: string }) {
  const conds = [isNull(adminSessions.revokedAt)];
  if (opts.userId !== undefined) conds.push(eq(adminSessions.userId, opts.userId));
  if (opts.exceptSessionId) conds.push(ne(adminSessions.id, opts.exceptSessionId));
  const rows = await db.update(adminSessions).set({ revokedAt: new Date() }).where(and(...conds)).returning({ id: adminSessions.id });
  return rows.length;
}

export const getAuth = cache(async (): Promise<AuthUser | null> => {
  const jar = await cookies();
  const token = jar.get(SESSION_COOKIE)?.value;
  if (!token) return null;
  const id = sha(token);
  const [row] = await db
    .select({ s: adminSessions, u: adminUsers })
    .from(adminSessions)
    .innerJoin(adminUsers, eq(adminUsers.id, adminSessions.userId))
    .where(and(eq(adminSessions.id, id), isNull(adminSessions.revokedAt)))
    .limit(1);
  if (!row || !row.u.active) return null;
  if (sessionExpired(row.s)) {
    // idle (30 min without activity) or absolute (12 h) expiry: kill it server-side too
    await db.update(adminSessions).set({ revokedAt: new Date() }).where(and(eq(adminSessions.id, id), isNull(adminSessions.revokedAt)));
    return null;
  }
  // Sliding idle window. Background polling (header x-pb-poll, sent by the dashboard auto-refresh)
  // does not count as activity, otherwise an open tab would keep a session alive forever.
  const isPoll = (await headers()).get("x-pb-poll") === "1";
  if (!isPoll && Date.now() - row.s.lastSeenAt.getTime() > 60_000) {
    await db.update(adminSessions).set({ lastSeenAt: new Date() }).where(eq(adminSessions.id, id));
  }
  return {
    id: row.u.id,
    email: row.u.email,
    name: row.u.name,
    role: row.u.role,
    permissions: await getRolePermissions(row.u.role),
    sessionId: id,
    mustChangePassword: row.u.mustChangePassword,
  };
});
