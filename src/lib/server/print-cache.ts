/**
 * Print-ready files kept in memory between "order created" and "sent to the kiosk", so the printer does not wait for
 * the storage download and the sheet layout after the PIN. Only a shortcut: a miss is prepared on demand.
 *
 * Privacy: nothing is written to disk. An entry goes when the document is deleted from storage (cleanup.ts), and after
 * `ttlMs` at the latest. Access rules stay in the device file route; this module never decides who may read a file.
 *
 * Pure (no "server-only", no database) so node tests can load it.
 */
type Entry<T> = { docId: string; value: Promise<T>; bytes: number; timer: ReturnType<typeof setTimeout> };

export function createPrintCache<T>(opts: { maxBytes: number; ttlMs: number; sizeOf: (value: T) => number }) {
  const entries = new Map<string, Entry<T>>(); // insertion order = age
  let total = 0;

  function drop(key: string, only?: Entry<T>) {
    const e = entries.get(key);
    if (!e || (only && e !== only)) return;
    clearTimeout(e.timer);
    entries.delete(key);
    total -= e.bytes;
  }

  return {
    /** The prepared file, joining work already running for the same key. Failures are not kept. */
    get(docId: string, variant: string, make: () => Promise<T>): Promise<T> {
      const key = `${docId}|${variant}`;
      const hit = entries.get(key);
      if (hit) return hit.value;
      const timer = setTimeout(() => drop(key, entry), opts.ttlMs);
      timer.unref?.();
      const entry: Entry<T> = { docId, value: make(), bytes: 0, timer };
      entries.set(key, entry);
      entry.value.then(
        (value) => {
          if (entries.get(key) !== entry) return; // dropped while it was being prepared
          entry.bytes = opts.sizeOf(value);
          total += entry.bytes;
          for (const [k, e] of entries) {
            if (total <= opts.maxBytes) break;
            if (e.bytes) drop(k); // oldest finished file first
          }
        },
        () => drop(key, entry),
      );
      return entry.value;
    },
    dropDocument(docId: string) {
      for (const [k, e] of [...entries]) if (e.docId === docId) drop(k);
    },
    stats: () => ({ files: entries.size, bytes: total }),
  };
}

export type PrintFile = { bytes: Uint8Array; contentType: string; name: string; imposed: boolean };

const g = globalThis as typeof globalThis & { __printbarPrintCache?: ReturnType<typeof createPrintCache<PrintFile>> };

/** One per process, shared by the order, PIN, file and cleanup code. */
export const printCache = (g.__printbarPrintCache ??= createPrintCache<PrintFile>({
  maxBytes: 64 * 1024 * 1024,
  ttlMs: 20 * 60_000,
  sizeOf: (f) => f.bytes.byteLength,
}));
