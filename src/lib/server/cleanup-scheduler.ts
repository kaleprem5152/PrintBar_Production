/**
 * In-process fallback for the document-deletion sweep (privacy promise: unpaid/abandoned documents go within 30 min).
 *
 * WHY: the primary trigger is an external cron calling POST /api/internal/cleanup. If that cron is mis-configured or
 * dead, nothing deletes files. This keeps a bounded sweep running inside the long-lived Railway web process too.
 * WHY IT IS SAFE on Next standalone (a single long-running Node server, started from src/instrumentation.ts):
 *  - single-flight per process (one run at a time, never overlapping itself);
 *  - cross-replica "lease" = one atomic UPDATE/INSERT on the settings row 'cleanup.scheduler' guarded by its
 *    updated_at. No session advisory locks (they break behind Supabase's transaction pooler) and no new table.
 *    The lease is for efficiency only: runCleanup is itself idempotent and every order is claimed per-row, so a
 *    double run can never double-delete or lose data;
 *  - bounded: runCleanup caps work per run (CLEANUP_BATCH) and the interval is >= 60 s;
 *  - timers are unref'd and stop on SIGTERM; a failing sweep only logs and waits for the next tick.
 * NOT a replacement for monitoring: /api/ready reports the last successful sweep (info only, never a 503).
 * Disable with CLEANUP_SCHEDULER=off (e.g. while the external cron is the only trigger).
 */

const LEASE_KEY = "cleanup.scheduler";
const MIN_INTERVAL_SEC = 60;

export type SchedulerConfig = { enabled: boolean; intervalMs: number };

export function schedulerConfig(env: Record<string, string | undefined> = process.env): SchedulerConfig {
  const flag = (env.CLEANUP_SCHEDULER ?? "").trim().toLowerCase();
  const enabled = flag ? flag !== "off" && flag !== "false" && flag !== "0" : env.NODE_ENV === "production";
  const raw = Number(env.CLEANUP_INTERVAL_SEC);
  const sec = Number.isFinite(raw) && raw >= MIN_INTERVAL_SEC ? Math.floor(raw) : 300;
  return { enabled, intervalMs: sec * 1000 };
}

type G = typeof globalThis & { __printbarCleanupScheduler?: { timer?: ReturnType<typeof setTimeout>; stopped: boolean; running: boolean } };

export type LastRun = { startedAt: string; finishedAt?: string; ok?: boolean; deleted?: number; failed?: number; error?: string };

/** Atomically claim the right to run now. True for exactly one replica per interval. */
async function claimLease(intervalMs: number): Promise<boolean> {
  const { db } = await import("@/db");
  const { sql } = await import("drizzle-orm");
  const value = JSON.stringify({ startedAt: new Date().toISOString() });
  // Only claim when the previous claim is older than 80% of the interval (clock-skew margin).
  const r = await db.execute(sql`
    INSERT INTO settings (key, value, updated_at, updated_by_name)
    VALUES (${LEASE_KEY}, ${value}::jsonb, now(), 'scheduler')
    ON CONFLICT (key) DO UPDATE
      SET value = EXCLUDED.value, updated_at = now(), updated_by_name = 'scheduler'
      WHERE settings.updated_at < now() - (${Math.floor((intervalMs * 0.8) / 1000)}::int * interval '1 second')
    RETURNING key`);
  return (r.rows?.length ?? 0) === 1;
}

async function recordResult(last: LastRun): Promise<void> {
  const { db } = await import("@/db");
  const { sql } = await import("drizzle-orm");
  await db.execute(sql`UPDATE settings SET value = ${JSON.stringify(last)}::jsonb WHERE key = ${LEASE_KEY}`);
}

/** Last sweep recorded by any replica (for /api/ready). Never throws. */
export async function readLastCleanupRun(): Promise<LastRun | null> {
  try {
    const { db } = await import("@/db");
    const { sql } = await import("drizzle-orm");
    const r = await db.execute(sql`SELECT value FROM settings WHERE key = ${LEASE_KEY}`);
    return ((r.rows?.[0] as { value?: LastRun } | undefined)?.value as LastRun) ?? null;
  } catch {
    return null;
  }
}

const WIDE_REFUND_CHECK_MS = 60 * 60_000;
let lastWideRefundCheck = 0;

/**
 * Refund status from Cashfree. Open refunds are asked about on every tick; once an hour also every order paid in the
 * last 14 days, which finds refunds made in the Cashfree dashboard. Read-only at the gateway; failures only log.
 */
async function checkRefunds(): Promise<void> {
  try {
    const wide = Date.now() - lastWideRefundCheck >= WIDE_REFUND_CHECK_MS;
    if (wide) lastWideRefundCheck = Date.now();
    const { syncRefunds } = await import("./refund-gateway");
    const r = await syncRefunds({ scope: wide ? "all" : "open", days: 14 });
    if (r.updated || r.failed) console.log(JSON.stringify({ svc: "refund-sync", evt: "done", ...r }));
  } catch (err) {
    console.error(JSON.stringify({ svc: "refund-sync", evt: "error", error: (err as Error).message.slice(0, 200) }));
  }
}

async function tick(state: NonNullable<G["__printbarCleanupScheduler"]>, cfg: SchedulerConfig) {
  if (state.stopped || state.running) return;
  state.running = true;
  let leased = false;
  const startedAt = new Date().toISOString();
  try {
    if (!(await claimLease(cfg.intervalMs))) return; // another replica (or the cron path) ran recently
    leased = true;
    const { createDefaultDeps, runCleanup } = await import("./cleanup");
    const deps = await createDefaultDeps();
    // Orphan deletion stays governed by CLEANUP_ORPHAN_DELETE, exactly like the cron endpoint.
    const metrics = await runCleanup(deps, { deleteOrphans: process.env.CLEANUP_ORPHAN_DELETE === "true" });
    await recordResult({ startedAt, finishedAt: new Date().toISOString(), ok: true, deleted: metrics.deleted, failed: metrics.failed });
  } catch (err) {
    const msg = (err as Error).message.slice(0, 200);
    // Drizzle wraps DB errors as "Failed query: ..."; the real Postgres reason is only on err.cause.
    const cause = ((err as Error).cause as Error | undefined)?.message?.slice(0, 200);
    console.error(JSON.stringify({ svc: "cleanup", evt: "scheduler.error", ...(cause ? { cause } : {}), error: msg }));
    await recordResult({ startedAt, finishedAt: new Date().toISOString(), ok: false, error: msg }).catch(() => {});
  } finally {
    if (leased) await checkRefunds();
    state.running = false;
  }
}

export type SignalProcess = {
  pid: number;
  once(sig: NodeJS.Signals, fn: () => void): unknown;
  listenerCount(sig: NodeJS.Signals): number;
  kill(pid: number, sig: NodeJS.Signals): unknown;
};

/**
 * Stop our timer on SIGTERM/SIGINT without changing how the process exits. Node's default (terminate) only applies while
 * NO listener exists for the signal, so merely registering ours would turn SIGTERM into a no-op if nothing else handles it.
 * `once` removes our listener before it runs; if no other listener remains we re-raise the signal so the default
 * action (exit) happens. When Next.js (or anything else) handles the signal, we leave the shutdown to it.
 */
export function installShutdownHooks(proc: SignalProcess, stop: () => void): void {
  for (const sig of ["SIGTERM", "SIGINT"] as const) {
    proc.once(sig, () => {
      stop();
      if (proc.listenerCount(sig) === 0) proc.kill(proc.pid, sig);
    });
  }
}

/** Idempotent: safe to call from register() repeatedly (dev reloads). Returns false when disabled/already started. */
export function startCleanupScheduler(env: Record<string, string | undefined> = process.env): boolean {
  const cfg = schedulerConfig(env);
  if (!cfg.enabled) return false;
  const g = globalThis as G;
  if (g.__printbarCleanupScheduler) return false;
  const state = { stopped: false, running: false } as NonNullable<G["__printbarCleanupScheduler"]>;
  g.__printbarCleanupScheduler = state;

  const schedule = (delayMs: number) => {
    if (state.stopped) return;
    state.timer = setTimeout(async () => {
      await tick(state, cfg);
      schedule(cfg.intervalMs);
    }, delayMs);
    state.timer.unref?.();
  };
  // First sweep shortly after boot (jittered so replicas do not collide), then every interval.
  schedule(20_000 + Math.floor(Math.random() * 20_000));

  const stop = () => {
    state.stopped = true;
    if (state.timer) clearTimeout(state.timer);
  };
  installShutdownHooks(process, stop);
  console.log(JSON.stringify({ svc: "cleanup", evt: "scheduler.started", intervalSec: cfg.intervalMs / 1000 }));
  return true;
}
