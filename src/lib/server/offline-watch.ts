/**
 * Notices a kiosk going offline while nobody has the dashboard open. sweepOffline() otherwise only runs when an admin
 * page asks for data, so the "kiosk offline" push would arrive only once someone was already looking.
 */
import { log } from "@/lib/log";

type G = typeof globalThis & { __printbarOfflineWatch?: ReturnType<typeof setInterval> };

export function startOfflineWatch(env: Record<string, string | undefined> = process.env): boolean {
  const g = globalThis as G;
  if (env.NODE_ENV !== "production" || g.__printbarOfflineWatch) return false;
  let running = false;
  g.__printbarOfflineWatch = setInterval(async () => {
    if (running) return;
    running = true;
    try {
      const { sweepOffline } = await import("@/lib/live");
      await sweepOffline();
    } catch (err) {
      log.warn("offline_watch.failed", { err });
    } finally {
      running = false;
    }
  }, 60_000);
  g.__printbarOfflineWatch.unref?.();
  return true;
}
