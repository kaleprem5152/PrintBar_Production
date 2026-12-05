import { eq, or } from "drizzle-orm";
import { cookies } from "next/headers";
import type { NextRequest } from "next/server";
import { db } from "@/db";
import { adminUsers, auditLogs } from "@/db/schema";
import { clientIp } from "@/lib/api";
import { createSession, hashPassword, SESSION_COOKIE, SESSION_HOURS, verifyPassword } from "@/lib/auth";
import { ensureBootstrap } from "@/lib/seed";

export const dynamic = "force-dynamic";

// Constant work for unknown users so response time does not reveal which emails exist.
const DUMMY_HASH = hashPassword("printbar-dummy-password-not-used");

export async function POST(req: NextRequest) {
  await ensureBootstrap();
  const body = (await req.json().catch(() => ({}))) as { email?: string; password?: string };
  const ip = clientIp(req);
  const fail = (msg: string, status = 401) => Response.json({ error: msg }, { status });

  const rawInput = String(body.email ?? "").trim();
  const cleanInput = rawInput.toLowerCase();
  const password = String(body.password ?? "").trim();
  if (!rawInput || !password) return fail("Enter your email or username and password", 400);

  const [user] = await db
    .select()
    .from(adminUsers)
    .where(or(eq(adminUsers.email, cleanInput), eq(adminUsers.username, cleanInput)))
    .limit(1);

  if (user?.lockedUntil && user.lockedUntil.getTime() > Date.now()) {
    return fail(
      `Account temporarily locked due to multiple failed attempts. Try again in ${Math.ceil(
        (user.lockedUntil.getTime() - Date.now()) / 60000
      )} min.`,
      429
    );
  }

  const isValidPass = verifyPassword(password, user?.passwordHash ?? DUMMY_HASH) && !!user;

  if (!user || !user.active || !isValidPass) {
    if (user) {
      const n = (user.failedLogins ?? 0) + 1;
      await db
        .update(adminUsers)
        .set({ failedLogins: n, lockedUntil: n >= 5 ? new Date(Date.now() + 15 * 60_000) : null })
        .where(eq(adminUsers.id, user.id));
    }
    await db.insert(auditLogs).values({
      userId: user?.id ?? null,
      userName: user?.name ?? cleanInput.slice(0, 120),
      action: "auth.login_failed",
      entity: "session",
      ip,
      details: {},
    });
    return fail("Invalid email or password");
  }

  // Reset lockout; re-hash legacy "salt:hash" entries into the current scrypt$ format
  // using the password the user just proved they know.
  const updates: Record<string, unknown> = { failedLogins: 0, lockedUntil: null, lastLoginAt: new Date() };
  if (!user.passwordHash.startsWith("scrypt$")) updates.passwordHash = hashPassword(password);
  await db.update(adminUsers).set(updates).where(eq(adminUsers.id, user.id));

  const { token, expiresAt } = await createSession(user.id, ip, req.headers.get("user-agent"));

  const jar = await cookies();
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
    ip,
    details: { method: "form" },
  });

  return Response.json({
    ok: true,
    role: user.role,
    user: { id: user.id, email: user.email, name: user.name, role: user.role },
  });
}
