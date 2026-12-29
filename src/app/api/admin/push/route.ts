import { and, eq, sql } from "drizzle-orm";
import { db } from "@/db";
import { adminUsers, pushSubscriptions } from "@/db/schema";
import { ApiError, audit, route, str } from "@/lib/api";
import { pushConfigured, sendPush } from "@/lib/server/push";

export const dynamic = "force-dynamic";

/**
 * Web Push registration and test. Subscriptions are stored per admin; delivery (src/lib/server/push.ts) needs
 * VAPID_PUBLIC_KEY + VAPID_PRIVATE_KEY. Until then the UI reports push as "not active".
 */
export const GET = route(null, async ({ user }) => {
  const subs = await db.select({ endpoint: pushSubscriptions.endpoint }).from(pushSubscriptions).where(eq(pushSubscriptions.userId, user.id));
  return {
    vapidPublicKey: process.env.VAPID_PUBLIC_KEY ?? null,
    backendConfigured: pushConfigured(),
    deviceCount: subs.length,
    endpoints: subs.map((s) => s.endpoint),
  };
});

export const POST = route(null, async ({ user, ip, body, req }) => {
  if (!pushConfigured()) throw new ApiError(503, "Push is not configured on the backend (VAPID keys missing)");
  const b = await body();
  if (b.action === "test") {
    const subs = await db.select().from(pushSubscriptions).where(eq(pushSubscriptions.userId, user.id));
    if (!subs.length) throw new ApiError(409, "No device is registered on your account");
    const r = await sendPush(subs, { title: "PrintBar test", body: "Alerts will reach this device.", url: "/admin/notifications?tab=alerts", tag: "test" });
    if (!r.sent) throw new ApiError(502, `The test could not be delivered: ${r.reason ?? "unknown error"}`);
    return { ok: true, message: `Test alert sent to ${r.sent} ${r.sent === 1 ? "device" : "devices"}` };
  }
  const sub = b.subscription as { endpoint?: string; keys?: { p256dh?: string; auth?: string } } | undefined;
  const endpoint = str(sub?.endpoint, "endpoint", { max: 1000 });
  if (!endpoint.startsWith("https://")) throw new ApiError(400, "endpoint must be an https address");
  const p256dh = str(sub?.keys?.p256dh, "p256dh", { max: 300 });
  const auth = str(sub?.keys?.auth, "auth", { max: 100 });
  await db
    .insert(pushSubscriptions)
    .values({ userId: user.id, endpoint, p256dh, auth, userAgent: req.headers.get("user-agent")?.slice(0, 200) })
    .onConflictDoUpdate({ target: pushSubscriptions.endpoint, set: { userId: user.id, p256dh, auth } });
  // Registering a device is the request for pushes, so the "Mobile push notifications" preference follows it.
  await db.update(adminUsers).set({ notifyPrefs: sql`${adminUsers.notifyPrefs} || '{"push": true}'::jsonb` }).where(eq(adminUsers.id, user.id));
  await audit({ user, ip }, "push.subscribe", "user", user.id);
  return { ok: true, message: "This device is registered for push" };
});

export const DELETE = route(null, async ({ user, ip, body }) => {
  const b = await body();
  const endpoint = str(b.endpoint, "endpoint", { max: 1000 });
  await db.delete(pushSubscriptions).where(and(eq(pushSubscriptions.userId, user.id), eq(pushSubscriptions.endpoint, endpoint)));
  await audit({ user, ip }, "push.unsubscribe", "user", user.id);
  return { ok: true };
});
