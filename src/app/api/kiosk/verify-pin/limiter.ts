/**
 * Sliding-window failure limiter for the kiosk PIN endpoint. Plain module (no imports) so it can
 * be unit-tested. In-memory and per server process: it is the first, cheap layer. The binding limits
 * (global wrong-PIN cap and per-order lock) live in the database and are enforced in route.ts.
 */
export type SlidingLimiter = {
  /** Returns whether `key` may attempt now, and how many seconds until it may. */
  check(key: string, now: number): { allowed: boolean; retryAfterSec: number };
  /** Records a failed attempt for `key`. */
  record(key: string, now: number): void;
  /** Number of tracked keys (for tests / memory bounds). */
  size(): number;
};

export function createSlidingLimiter(max: number, windowMs: number, maxKeys = 500): SlidingLimiter {
  const hits = new Map<string, number[]>();

  function live(key: string, now: number): number[] {
    const arr = (hits.get(key) ?? []).filter((t) => now - t < windowMs);
    if (arr.length) hits.set(key, arr);
    else hits.delete(key);
    return arr;
  }

  function prune(now: number): void {
    for (const k of hits.keys()) live(k, now);
    // Hard bound: drop the oldest keys if a flood of distinct keys still exceeds the cap.
    while (hits.size > maxKeys) {
      const first = hits.keys().next();
      if (first.done) break;
      hits.delete(first.value);
    }
  }

  return {
    check(key, now) {
      const arr = live(key, now);
      if (arr.length < max) return { allowed: true, retryAfterSec: 0 };
      return { allowed: false, retryAfterSec: Math.max(1, Math.ceil((arr[0] + windowMs - now) / 1000)) };
    },
    record(key, now) {
      const arr = live(key, now);
      arr.push(now);
      hits.set(key, arr);
      if (hits.size > maxKeys) prune(now);
    },
    size: () => hits.size,
  };
}

/**
 * Per-terminal escalating lockout, driven by DB-recorded wrong-PIN attempts (so it survives
 * restarts and multiple server instances and cannot be reset from the browser). The first
 * DEVICE_FREE_FAILURES wrong PINs in the window are free; every further wrong PIN doubles the
 * lock: 30s, 60s, 120s ... capped at 15 min. Counted per device AND per client IP.
 */
export const DEVICE_FREE_FAILURES = 5;
export const DEVICE_WINDOW_MS = 15 * 60_000;
export const DEVICE_BASE_LOCK_SEC = 30;
export const DEVICE_MAX_LOCK_SEC = 15 * 60;

export function deviceLockRemainingSec(failures: number, lastFailureMs: number, now: number): number {
  if (!Number.isFinite(failures) || failures < DEVICE_FREE_FAILURES) return 0;
  const lockSec = Math.min(DEVICE_MAX_LOCK_SEC, DEVICE_BASE_LOCK_SEC * 2 ** Math.min(20, failures - DEVICE_FREE_FAILURES));
  return Math.max(0, Math.ceil((lastFailureMs + lockSec * 1000 - now) / 1000));
}

/**
 * A client IP shared by several kiosks (one NAT) must not let one terminal lock the others, so the per-IP bound is a
 * looser SECONDARY limit (4x the free failures); the binding lock is per authenticated device id.
 */
export const IP_FREE_FAILURES = DEVICE_FREE_FAILURES * 4;

/**
 * Remaining lock (seconds) from the counted attempts of this device and of this client IP. A "counted attempt" is a
 * wrong PIN OR a reserved-but-unfinished attempt: the slot is taken BEFORE the PIN lookup (see route.ts), so a burst of
 * parallel guesses sees its own in-flight siblings.
 */
export function reservationLockSec(
  device: { n: number; lastMs: number | null },
  ip: { n: number; lastMs: number | null } | null,
  now: number,
): number {
  const dev = device.lastMs != null ? deviceLockRemainingSec(device.n, device.lastMs, now) : 0;
  const byIp =
    ip && ip.lastMs != null && ip.n >= IP_FREE_FAILURES ? deviceLockRemainingSec(ip.n - IP_FREE_FAILURES + DEVICE_FREE_FAILURES, ip.lastMs, now) : 0;
  return Math.max(dev, byIp);
}

/**
 * Lost-response recovery: if the kiosk's request was accepted but the answer never arrived, the
 * retry must see the same order instead of "invalid PIN". Allowed only for the SAME device and only
 * shortly after acceptance.
 */
export const REPLAY_WINDOW_MS = 2 * 60_000;

export function isReplayOfAcceptedPin(
  o: { status: string; deviceId: string | null; updatedAt: Date | string | null },
  deviceId: string,
  now: number,
): boolean {
  // The agent may already have claimed it (pin_accepted -> queued -> claimed) before the retry arrives.
  if (!["pin_accepted", "queued", "claimed"].includes(o.status) || o.deviceId !== deviceId || !o.updatedAt) return false;
  const age = now - new Date(o.updatedAt).getTime();
  return age >= 0 && age <= REPLAY_WINDOW_MS;
}
