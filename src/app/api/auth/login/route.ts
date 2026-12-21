import { and, count, eq, gt, or, sql } from "drizzle-orm";
import { cookies } from "next/headers";
import type { NextRequest } from "next/server";
import { db } from "@/db";
import { adminUsers, auditLogs } from "@/db/schema";
import { clientIp } from "@/lib/api";
import { createSession, hashPassword, revokeSessionByToken, SESSION_COOKIE, SESSION_HOURS, verifyPassword } from "@/lib/auth";
import { ensureBootstrap } from "@/lib/seed";
import {
  checkCrossSite,
  configuredAllowedOrigins,
  isJsonContentType,
  LOGIN_IP_MAX_FAILURES,
  LOGIN_IP_WINDOW_MINUTES,
} from "@/lib/server/security";

export const dynamic = "force-dynamic";

// Constant work for unknown users so response time does not reveal which emails exist.
const DUMMY_HASH = hashPassword("printbar-dummy-password-not-used");

/** One message for every failure (unknown user, wrong password, inactive, locked) so accounts cannot be enumerated. */
const GENERIC_FAIL = "Invalid email or password, or too many attempts. Try again later.";

export async function POST(req: NextRequest) {
  // Login CSRF: reject cross-site posts, and anything that is not a real application/json body
  // (a cross-site <form> can only send text/plain, urlencoded or multipart without a CORS preflight).
  if (checkCrossSite(req.headers, req.method, configuredAllowedOrigins())) {
    return Response.json({ error: "Cross-site request blocked" }, { status: 403 });
  }
  if (!isJsonContentType(req.headers.get("content-type"))) {
    return Response.json({ error: "JSON body required" }, { status: 415 });
  }

  await ensureBootstrap();
  const ip = clientIp(req) ?? "unknown";
  const fail = (msg: string, status = 401, headers?: HeadersInit) => Response.json({ error: msg }, { status, headers });

  // DB-backed per-IP limit (audit_logs is shared by every app instance and survives restarts).
  const since = new Date(Date.now() - LOGIN_IP_WINDOW_MINUTES * 60_000);
  const [{ n: ipFailures }] = await db
    .select({ n: count() })
    .from(auditLogs)
    .where(and(eq(auditLogs.action, "auth.login_failed"), eq(auditLogs.ip, ip), gt(auditLogs.createdAt, since)));
  if (ipFailures >= LOGIN_IP_MAX_FAILURES) {
    return fail(GENERIC_FAIL, 429, { "Retry-After": String(LOGIN_IP_WINDOW_MINUTES * 60) });
  }

  const body = (await req.json().catch(() => ({}))) as { email?: unknown; password?: unknown };
  // The password is NOT trimmed: it must match exactly what the change-password form stored.
  const rawInput = typeof body.email === "string" ? body.email.trim() : "";
  const cleanInput = rawInput.toLowerCase();
  const password = typeof body.password === "string" ? body.password : "";
  if (!rawInput || !password || rawInput.length > 120 || password.length > 256) return fail(GENERIC_FAIL, 400);

  const [user] = await db
    .select()
    .from(adminUsers)
    .where(or(eq(adminUsers.email, cleanInput), eq(adminUsers.username, cleanInput)))
    .limit(1);

  // Always do the scrypt work (dummy hash when the user is unknown) so timing is the same
  // for unknown, locked, inactive and wrong-password cases.
  const passwordOk = verifyPassword(password, user?.passwordHash ?? DUMMY_HASH);
  const locked = !!user?.lockedUntil && user.lockedUntil.getTime() > Date.now();

  if (!user || !user.active || locked || !passwordOk) {
    // Failures while locked do not extend the lock; an unknown/inactive user has no counter.
    if (user && !locked) {
      // Single atomic UPDATE: parallel guesses cannot all read the same counter and dodge the lock.
      await db
        .update(adminUsers)
        .set({
          failedLogins: sql`${adminUsers.failedLogins} + 1`,
          lockedUntil: sql`case when ${adminUsers.failedLogins} + 1 >= 5 then now() + interval '15 minutes' else null end`,
        })
        .where(eq(adminUsers.id, user.id));
    }
    // Never store what was typed unless it looks like an email: people paste passwords into the username box.
    const identifier = /^[^\s@]{1,64}@[^\s@]{1,64}$/.test(cleanInput) ? cleanInput : "(not an email)";
    await db.insert(auditLogs).values({
      userId: user?.id ?? null,
      userName: user?.name ?? identifier,
      action: "auth.login_failed",
      entity: "session",
      ip,
      details: { reason: !user ? "unknown_user" : !user.active ? "inactive" : locked ? "locked" : "bad_password" },
    });
    return fail(GENERIC_FAIL);
  }

  // Reset lockout; re-hash legacy "salt:hash" entries into the current scrypt$ format
  // using the password the user just proved they know (never a default value).
  const updates: Partial<typeof adminUsers.$inferInsert> = { failedLogins: 0, lockedUntil: null, lastLoginAt: new Date() };
  if (!user.passwordHash.startsWith("scrypt$")) updates.passwordHash = hashPassword(password);
  await db.update(adminUsers).set(updates).where(eq(adminUsers.id, user.id));

  // Session rotation: a new random token on every login; any session this browser already held is revoked.
  const jar = await cookies();
  await revokeSessionByToken(jar.get(SESSION_COOKIE)?.value);
  const { token, expiresAt } = await createSession(user.id, ip === "unknown" ? null : ip, req.headers.get("user-agent"));

  const isHttps = req.headers.get("x-forwarded-proto") === "https" || process.env.NODE_ENV === "production";
  jar.set(SESSION_COOKIE, token, {
    httpOnly: true,
    sameSite: "lax",
    secure: isHttps,
    path: "/",
    maxAge: SESSION_HOURS * 3600,
    expires: expiresAt,
  });

  await db.insert(auditLogs).values({
    userId: user.id,
    userName: user.name,
    role: user.role,
    action: "auth.login",
    entity: "session",
    ip: ip === "unknown" ? null : ip,
    details: { method: "form", sessionCreated: true, mustChangePassword: user.mustChangePassword },
  });

  return Response.json(
    {
      ok: true,
      role: user.role,
      mustChangePassword: user.mustChangePassword,
      user: { id: user.id, email: user.email, name: user.name, role: user.role },
    },
    { headers: { "Cache-Control": "no-store" } },
  );
}
