// Web Push delivery to the phones and browsers admins registered in Settings > Notifications.
import { eq, inArray } from "drizzle-orm";
import { sendNotification } from "web-push";
import { db } from "@/db";
import { adminUsers, pushSubscriptions } from "@/db/schema";
import type { Severity } from "@/lib/constants";
import { log } from "@/lib/log";
import { isGone, wantsPush } from "@/lib/push-rules";

export type PushMessage = { title: string; body?: string; url?: string; tag?: string };
type Sub = typeof pushSubscriptions.$inferSelect;

export const pushConfigured = () => !!(process.env.VAPID_PUBLIC_KEY && process.env.VAPID_PRIVATE_KEY);

/** Sends to each subscription and forgets those the push service reports as gone. Never throws. */
export async function sendPush(subs: Sub[], msg: PushMessage): Promise<{ sent: number; failed: number; reason?: string }> {
  if (!subs.length || !pushConfigured()) return { sent: 0, failed: 0 };
  const base = process.env.APP_BASE_URL;
  const vapidDetails = {
    // Push services want a contact for the sender; the site's own address is accepted.
    subject: base?.startsWith("https://") ? base : "https://localhost",
    publicKey: process.env.VAPID_PUBLIC_KEY!.trim(),
    privateKey: process.env.VAPID_PRIVATE_KEY!.trim(),
  };
  const payload = JSON.stringify(msg);
  const gone: number[] = [];
  let sent = 0;
  let reason: string | undefined;
  await Promise.all(
    subs.map(async (s) => {
      try {
        await sendNotification({ endpoint: s.endpoint, keys: { p256dh: s.p256dh, auth: s.auth } }, payload, {
          vapidDetails, TTL: 6 * 3600, urgency: "high", timeout: 10_000,
        });
        sent++;
      } catch (err) {
        const status = (err as { statusCode?: number }).statusCode;
        if (isGone(status)) gone.push(s.id);
        reason = status ? `push service answered ${status}` : (err as Error).message;
        log.warn("push.send_failed", { subscriptionId: s.id, status, message: (err as Error).message, reply: (err as { body?: string }).body?.slice(0, 200) });
      }
    }),
  );
  if (gone.length) await db.delete(pushSubscriptions).where(inArray(pushSubscriptions.id, gone)).catch((err) => log.warn("push.prune_failed", { err }));
  return { sent, failed: subs.length - sent, reason };
}

/** Pushes one dashboard notification to every active admin whose preferences ask for it. Never throws. */
export async function pushNotification(n: { type: string; severity: Severity } & PushMessage): Promise<void> {
  if (!pushConfigured()) return;
  try {
    const rows = await db
      .select({ sub: pushSubscriptions, prefs: adminUsers.notifyPrefs })
      .from(pushSubscriptions)
      .innerJoin(adminUsers, eq(adminUsers.id, pushSubscriptions.userId))
      .where(eq(adminUsers.active, true));
    await sendPush(rows.filter((r) => wantsPush(r.prefs, n)).map((r) => r.sub), { title: n.title, body: n.body, url: n.url, tag: n.tag });
  } catch (err) {
    log.warn("push.fanout_failed", { err });
  }
}
