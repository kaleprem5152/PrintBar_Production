// Pure helpers for src/db/migrate.mjs (no pg import, so they can be unit tested with fake clients).

/** Stable 64-bit key for the "one migration run at a time" advisory lock. */
export const MIGRATE_LOCK_KEY = "7261994051";

/** Postgres error codes worth retrying: the whole migration ran in one transaction, so it was rolled back cleanly. */
const RETRYABLE = new Set([
  "55P03", // lock_not_available (lock_timeout hit: a long query/transaction held a conflicting lock)
  "40P01", // deadlock_detected
  "40001", // serialization_failure
]);

export function isRetryableMigrationError(err) {
  return RETRYABLE.has(err?.code);
}

/** Exponential backoff with a cap: 2s, 4s, 8s, ... max 30s (jitter 0..25% added by the caller-supplied random). */
export function backoffMs(attempt, random = Math.random) {
  const base = Math.min(30_000, 2_000 * 2 ** (attempt - 1));
  return Math.round(base * (1 + random() * 0.25));
}

/** Integer from env with bounds; invalid/absent => fallback. */
export function intFromEnv(raw, fallback, { min = 0, max = Number.MAX_SAFE_INTEGER } = {}) {
  const n = Number(raw);
  return Number.isInteger(n) && n >= min && n <= max ? n : fallback;
}

/**
 * Run fn up to `attempts` times, retrying ONLY lock/deadlock/serialization failures with backoff.
 * Any other error (a real SQL error, statement_timeout) is thrown immediately: retrying it cannot help.
 */
export async function runWithRetry(fn, { attempts = 4, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), log = () => {}, random = Math.random } = {}) {
  for (let attempt = 1; ; attempt++) {
    try {
      return await fn(attempt);
    } catch (err) {
      if (!isRetryableMigrationError(err) || attempt >= attempts) throw err;
      const wait = backoffMs(attempt, random);
      log(`attempt ${attempt}/${attempts} failed (${err.code}: ${String(err.message).slice(0, 120)}); transaction rolled back, retrying in ${wait} ms`);
      await sleep(wait);
    }
  }
}

/**
 * Hold a session-level advisory lock on ONE client for the duration of fn, so two migrators (two deploys, a human and CI)
 * can never interleave the baseline insert or the migration transaction. Polls pg_try_advisory_lock (bounded) instead of
 * blocking forever. Session advisory locks need a direct or session-mode connection (NOT a transaction pooler): we detect
 * the pooler case when the unlock reports the lock was not held by this session, and warn.
 */
export async function withAdvisoryLock(client, fn, { waitMs = 60_000, pollMs = 1_000, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), now = Date.now, log = () => {} } = {}) {
  const deadline = now() + waitMs;
  for (;;) {
    const r = await client.query("select pg_try_advisory_lock($1::bigint) as locked", [MIGRATE_LOCK_KEY]);
    if (r.rows[0]?.locked === true) break;
    if (now() >= deadline) throw new Error(`another migration is running (advisory lock ${MIGRATE_LOCK_KEY} still held after ${Math.round(waitMs / 1000)} s); not proceeding`);
    await sleep(pollMs);
  }
  try {
    return await fn();
  } finally {
    try {
      const u = await client.query("select pg_advisory_unlock($1::bigint) as unlocked", [MIGRATE_LOCK_KEY]);
      if (u.rows[0]?.unlocked !== true) log("warning: advisory lock was not held by this session at release; are you connected through a transaction pooler? Use the direct/session-mode connection for migrations.");
    } catch {
      // connection already gone: the server released the lock with the session
    }
  }
}
