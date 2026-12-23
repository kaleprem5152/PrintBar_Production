/**
 * Wakes the kiosk's waiting job request the moment a PIN is accepted, instead of leaving the job for its next poll.
 * In-process only: with more than one app instance the waiting request still re-reads the database every RECHECK_MS.
 *
 * Pure (no "server-only", no database) so node tests can load it.
 */
export const MAX_WAIT_S = 25; // must stay below the read timeout in raspberry-pi-agent/agent.py
const RECHECK_MS = 2_000;

type Signal = { version: number; waiting: Set<() => void> };
const g = globalThis as typeof globalThis & { __printbarJobSignal?: Signal };
const signal = (g.__printbarJobSignal ??= { version: 0, waiting: new Set() });

export function announceJob(): void {
  signal.version++;
  for (const wake of [...signal.waiting]) wake();
}

function nextJob(seen: number, ms: number, abort: AbortSignal): Promise<void> {
  if (signal.version !== seen || abort.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      signal.waiting.delete(done);
      abort.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.waiting.add(done);
    abort.addEventListener("abort", done, { once: true });
  });
}

/** Runs `list` until it returns something, `waitMs` passes or the caller goes away. */
export async function waitForJobs<T>(list: () => Promise<T[]>, waitMs: number, abort: AbortSignal, recheckMs = RECHECK_MS): Promise<T[]> {
  const deadline = Date.now() + waitMs;
  for (;;) {
    const seen = signal.version; // read before the query, so a PIN accepted during it is not missed
    const jobs = await list();
    const left = deadline - Date.now();
    if (jobs.length || left <= 0 || abort.aborted) return jobs;
    await nextJob(seen, Math.min(recheckMs, left), abort);
  }
}
