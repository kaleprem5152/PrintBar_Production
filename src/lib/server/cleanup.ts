/**
 * Document cleanup worker core (privacy).
 *
 * Stateless and idempotent: all state lives in the orders table
 * (cleanup_status / cleanup_attempts / cleanup_next_at / cleanup_claimed_until /
 * files_deleted). Safe to run concurrently: each order is claimed with a
 * conditional UPDATE (lease) before any storage call is made.
 *
 * Deliberately has NO static imports of app modules so that tests can import it
 * directly; real DB / Supabase / Cashfree adapters are created lazily in
 * createDefaultDeps().
 *
 * Never touches payment, refund, audit or any other financial
 * record. Only Storage objects and the cleanup_* / files_deleted columns of
 * orders (plus the one-way unpaid expiry transition, see expireUnpaid).
 */

import { createHash, timingSafeEqual } from "node:crypto";

/** Bearer CRON_SECRET check. Fails closed when the secret is unset/short. Constant-time. */
export function isCronAuthorized(authHeader: string | null | undefined, secret = process.env.CRON_SECRET): boolean {
  if (!secret || secret.length < 16) return false;
  const m = /^Bearer (.+)$/.exec(authHeader ?? "");
  if (!m) return false;
  const a = createHash("sha256").update(m[1]).digest();
  const b = createHash("sha256").update(secret).digest();
  return timingSafeEqual(a, b);
}

export type OrderDocRef = { id: string };

export type CleanupOrder = {
  orderId: string;
  status: string;
  docs: OrderDocRef[];
  createdAt: Date;
  updatedAt: Date;
  paidAt: Date | null;
  cashfreeOrderId: string | null;
  filesDeleted: boolean;
  cleanupAttempts: number;
};

export type StoredObject = { name: string; createdAt: Date | null };

export interface StorageClient {
  /** List objects whose name contains `search` (or all objects), paginated. */
  list(opts: { search?: string; limit: number; offset: number }): Promise<StoredObject[]>;
  remove(names: string[]): Promise<void>;
}

/** "active" = the gateway order exists and can still be paid (never deleted); "unknown" = could not tell. */
export type PaymentCheck = "paid" | "unpaid_final" | "active" | "unknown";

export interface CleanupRepo {
  /** Orders with files_deleted=false that are due (backoff/lease respected). */
  listCandidates(now: Date, limit: number): Promise<CleanupOrder[]>;
  /** One order if it is due for cleanup (files not deleted, backoff/lease respected). */
  getDue(orderId: string, now: Date): Promise<CleanupOrder | null>;
  /** Counts of orders whose files are intentionally being kept. */
  countHeld(): Promise<{ active: number; review: number }>;
  /** Conditional lease claim. Returns false if status changed or another run owns it. */
  claim(order: CleanupOrder, now: Date, leaseMs: number, requireUnpaid: boolean): Promise<boolean>;
  /** Conditional one-way unpaid -> cancelled/payment_failed. false if no longer unpaid. */
  expireUnpaid(order: CleanupOrder, now: Date): Promise<boolean>;
  markCleaned(orderId: string, now: Date): Promise<void>;
  markFailed(orderId: string, error: string, nextAt: Date): Promise<void>;
  /** Subset of ids referenced by any order's docs (any status) or by an uploads row. Throws if unsure. */
  referencedDocIds(ids: string[]): Promise<Set<string>>;
  /** Pre-order uploads that must go: expired/rejected, or ready but never attached to an order. */
  listStaleUploads?(now: Date, unattachedOlderThan: Date, limit: number): Promise<string[]>;
  /**
   * Called after the objects of these uploads were deleted and verified gone. The real repo keeps a short-lived
   * "tombstone" row for uploads that never finalised (Supabase signed upload URLs live ~2h, so a late PUT can
   * re-create the object); the tombstone is swept again at the end of that window and only then dropped.
   */
  deleteUploadRows?(ids: string[]): Promise<void>;
  /**
   * Subset of `ids` that another order (any order_id other than `orderId`, files not yet deleted) still lists in
   * its docs. One upload can be attached to several orders (retry after a failed payment), so cleaning an
   * abandoned order must never delete a file that a paid order still needs.
   */
  docIdsHeldByOtherOrders?(orderId: string, ids: string[]): Promise<Set<string>>;
  /** Bounded delete of replay-protection nonces older than `olderThan`. Returns rows removed. */
  purgeDeviceNonces?(olderThan: Date, limit: number): Promise<number>;
}

export type CleanupDeps = {
  repo: CleanupRepo;
  storage: StorageClient;
  now: () => Date;
  log: (event: Record<string, unknown>) => void;
  /** Optional: reconcile uncertain payments first. Errors are logged, never fatal. */
  reconcile?: () => Promise<unknown>;
  /** Optional: authoritative gateway check for orders that have a payment session. */
  checkPayment?: (order: CleanupOrder) => Promise<PaymentCheck>;
  /** Optional hook after an order's files are verified gone (e.g. resync print job). */
  afterCleaned?: (orderId: string) => Promise<void>;
  /** Optional: stuck/expired order recovery (orders.ts sweepStuckOrders). Errors are logged, never fatal. */
  sweepStuck?: () => Promise<unknown>;
};

/** Device request nonces only need to outlive the signed-timestamp window (120 s); keep them 30x longer. */
export const NONCE_RETENTION_MS = 60 * 60_000;
/** Max nonce rows deleted per run so a backlog never holds a long lock. */
export const NONCE_PURGE_BATCH = 5000;

export type CleanupConfig = {
  unpaidTtlMs: number;
  terminalGraceMs: number;
  batch: number;
  leaseMs: number;
  orphanMinAgeMs: number;
  orphanScanMax: number;
  maxBackoffMs: number;
};

export type CleanupOptions = Partial<CleanupConfig> & {
  /** Delete clearly-orphaned objects. Default false (report only). */
  deleteOrphans?: boolean;
  /** Skip the orphan scan entirely. */
  skipOrphans?: boolean;
};

export type CleanupMetrics = {
  startedAt: string;
  durationMs: number;
  scanned: number;
  deleted: number;
  retried: number;
  failed: number;
  expired_unpaid: number;
  skipped_active: number;
  skipped_review: number;
  skipped_uncertain: number;
  skipped_young: number;
  skipped_claimed: number;
  held_uncertain_overdue: number;
  /** Unpaid orders whose gateway order is still ACTIVE (payable) and so cannot be deleted yet. */
  held_gateway_active: number;
  /** Doc ids not deleted because another live order still references the same upload. */
  shared_docs_kept: number;
  nonces_purged: number;
  sweep_stuck: { ran: boolean; error?: string };
  uploads: { stale_found: number; deleted: number; failed: number; error?: string };
  orphans: {
    scanned: boolean;
    found: number;
    deleted: number;
    skipped_referenced: number;
    skipped_young: number;
    skipped_unrecognised: number;
    dryRun: boolean;
  };
  reconcile: { ran: boolean; error?: string };
};

const MIN = 60_000;
const HOUR = 60 * MIN;
/** Supabase signed upload URLs live ~2h (fixed by Supabase); tombstone upload rows for that long plus margin. */
export const SIGNED_URL_WINDOW_MS = 130 * MIN;

/** Statuses where the order may still print or is mid-print: files are NEVER deleted. */
export const ACTIVE_STATUSES = [
  "paid",
  "pin_accepted",
  "queued",
  "claimed",
  "processing",
  "printing",
  "fallback_pending",
  "fallback_printing",
] as const;

/** Uncertain physical/financial outcome: files are kept for a human. */
export const REVIEW_STATUSES = ["requires_manual_review", "refund_pending"] as const;

const UNPAID_STATUSES = ["created", "pending_payment", "payment_pending"] as const;
const TERMINAL_FAILED = ["payment_failed", "failed", "cancelled", "refunded"] as const;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function envNum(name: string, fallback: number, min: number): number {
  const raw = process.env[name];
  const n = raw === undefined || raw === "" ? NaN : Number(raw);
  return Number.isFinite(n) && n >= min ? n : fallback;
}

export function loadConfig(overrides: Partial<CleanupConfig> = {}): CleanupConfig {
  return {
    // Cron runs every 5 min, so 20 min TTL guarantees deletion < 30 min.
    unpaidTtlMs: envNum("CLEANUP_UNPAID_TTL_MIN", 20, 1) * MIN,
    terminalGraceMs: envNum("CLEANUP_TERMINAL_GRACE_MIN", 15, 0) * MIN,
    batch: envNum("CLEANUP_BATCH", 100, 1),
    leaseMs: 10 * MIN,
    // Floor of 1h so a customer still building an order is never hit.
    orphanMinAgeMs: envNum("CLEANUP_ORPHAN_MIN_AGE_HOURS", 24, 1) * HOUR,
    orphanScanMax: envNum("CLEANUP_ORPHAN_SCAN_MAX", 5000, 1),
    maxBackoffMs: 60 * MIN,
    ...overrides,
  };
}

export type Decision =
  | { action: "delete"; reason: string; requireUnpaid: boolean; expire: boolean; checkPayment: boolean }
  | { action: "skip"; kind: "active" | "review" | "uncertain" | "young" | "done"; reason: string };

function hasRealPaymentSession(o: CleanupOrder): boolean {
  return !!o.cashfreeOrderId && !o.cashfreeOrderId.startsWith("sim_");
}

/**
 * Cashfree keys orders by OUR merchant order id (orders.orderId, "PB-YYYY-NNNNN"), the same value sent as
 * order_id at creation. orders.cashfreeOrderId is Cashfree's numeric cf_order_id and is NOT accepted by
 * GET /orders/{order_id}; it only tells us that a gateway session exists.
 */
export function gatewayLookupId(o: Pick<CleanupOrder, "orderId">): string {
  return o.orderId;
}

/**
 * Maps Cashfree's order_status to a deletion verdict. Only a gateway order that can no longer be paid counts as
 * "unpaid_final"; PAID is kept; ACTIVE (still payable) and anything unrecognised are held.
 * UNCHECKED against Cashfree's current status list: EXPIRED was already used by this worker, TERMINATED is
 * assumed from the Cashfree order lifecycle - verify in staging before relying on it.
 */
export function verdictFromGatewayStatus(status: string | null | undefined): PaymentCheck {
  switch ((status ?? "").toUpperCase()) {
    case "PAID":
      return "paid";
    case "EXPIRED":
    case "TERMINATED":
      return "unpaid_final";
    case "ACTIVE":
      return "active";
    default:
      return "unknown";
  }
}

/** Pure policy function. Everything about "may we delete this order's files" is here. */
export function classifyOrder(o: CleanupOrder, now: Date, cfg: CleanupConfig): Decision {
  if (o.filesDeleted) return { action: "skip", kind: "done", reason: "already_cleaned" };
  const s = o.status;
  if ((ACTIVE_STATUSES as readonly string[]).includes(s)) {
    return { action: "skip", kind: "active", reason: `status_${s}` };
  }
  if ((REVIEW_STATUSES as readonly string[]).includes(s)) {
    return { action: "skip", kind: "review", reason: `status_${s}` };
  }
  if (s === "completed") {
    return { action: "delete", reason: "completed", requireUnpaid: false, expire: false, checkPayment: false };
  }
  if ((TERMINAL_FAILED as readonly string[]).includes(s)) {
    const age = now.getTime() - o.updatedAt.getTime();
    if (age < cfg.terminalGraceMs) return { action: "skip", kind: "young", reason: "terminal_grace" };
    // payment_failed may still be retried by the customer inside the grace window only.
    return { action: "delete", reason: s, requireUnpaid: s === "payment_failed", expire: false, checkPayment: false };
  }
  if ((UNPAID_STATUSES as readonly string[]).includes(s)) {
    if (o.paidAt) return { action: "skip", kind: "uncertain", reason: "paid_at_set_but_unpaid_status" };
    const age = now.getTime() - o.createdAt.getTime();
    if (age < cfg.unpaidTtlMs) return { action: "skip", kind: "young", reason: "unpaid_ttl" };
    return {
      action: "delete",
      reason: "unpaid_expired",
      requireUnpaid: true,
      expire: true,
      checkPayment: hasRealPaymentSession(o),
    };
  }
  return { action: "skip", kind: "uncertain", reason: `unknown_status_${s}` };
}

export function backoffMs(attempts: number, cfg: Pick<CleanupConfig, "maxBackoffMs">): number {
  return Math.min(cfg.maxBackoffMs, 30_000 * 2 ** Math.max(0, attempts - 1));
}

/** Delete every storage object belonging to doc ids, then verify by re-listing. */
export async function deleteAndVerify(
  storage: StorageClient,
  ids: string[]
): Promise<{ ok: boolean; remaining: string[] }> {
  const remaining: string[] = [];
  for (const id of ids) {
    if (!UUID.test(id)) continue; // never build a storage path from unvalidated input
    const found = (await storage.list({ search: id, limit: 100, offset: 0 }))
      .map((o) => o.name)
      .filter((n) => n === id || n.startsWith(`${id}.`));
    if (found.length) await storage.remove(found);
    const after = (await storage.list({ search: id, limit: 100, offset: 0 }))
      .map((o) => o.name)
      .filter((n) => n === id || n.startsWith(`${id}.`));
    if (after.length) remaining.push(...after);
  }
  return { ok: remaining.length === 0, remaining };
}

function emptyMetrics(start: Date): CleanupMetrics {
  return {
    startedAt: start.toISOString(),
    durationMs: 0,
    scanned: 0,
    deleted: 0,
    retried: 0,
    failed: 0,
    expired_unpaid: 0,
    skipped_active: 0,
    skipped_review: 0,
    skipped_uncertain: 0,
    skipped_young: 0,
    skipped_claimed: 0,
    held_uncertain_overdue: 0,
    held_gateway_active: 0,
    shared_docs_kept: 0,
    nonces_purged: 0,
    sweep_stuck: { ran: false },
    uploads: { stale_found: 0, deleted: 0, failed: 0 },
    orphans: {
      scanned: false,
      found: 0,
      deleted: 0,
      skipped_referenced: 0,
      skipped_young: 0,
      skipped_unrecognised: 0,
      dryRun: true,
    },
    reconcile: { ran: false },
  };
}

/** Process one already-classified, eligible order. Mutates metrics. */
async function processOrder(
  o: CleanupOrder,
  d: Extract<Decision, { action: "delete" }>,
  deps: CleanupDeps,
  cfg: CleanupConfig,
  m: CleanupMetrics
): Promise<void> {
  const now = deps.now();

  // Uncertain payment: ask the gateway. Only a definitive "not paid" lets us proceed.
  if (d.checkPayment) {
    let verdict: PaymentCheck = "unknown";
    try {
      verdict = deps.checkPayment ? await deps.checkPayment(o) : "unknown";
    } catch {
      verdict = "unknown";
    }
    if (verdict !== "unpaid_final") {
      m.skipped_uncertain++;
      if (verdict === "active") m.held_gateway_active++;
      const overdue = now.getTime() - o.createdAt.getTime() > 24 * HOUR;
      if (overdue) m.held_uncertain_overdue++;
      deps.log({ evt: "cleanup.hold", orderId: o.orderId, reason: `payment_${verdict}`, overdue });
      return;
    }
  }

  const wasRetry = o.cleanupAttempts > 0;
  if (!(await deps.repo.claim(o, now, cfg.leaseMs, d.requireUnpaid))) {
    m.skipped_claimed++;
    return;
  }
  const attempts = o.cleanupAttempts + 1;

  try {
    if (d.expire) {
      // One-way, conditional: fails (false) if a webhook marked it paid meanwhile.
      const expired = await deps.repo.expireUnpaid(o, now);
      if (!expired) {
        // Became paid / changed state: release the lease untouched and keep the files.
        await deps.repo.markFailed(o.orderId, "state_changed_before_expiry", new Date(now.getTime() + MIN));
        m.skipped_uncertain++;
        deps.log({ evt: "cleanup.abort", orderId: o.orderId, reason: "state_changed_before_expiry" });
        return;
      }
      m.expired_unpaid++;
    }

    let ids = (o.docs ?? []).map((x) => x.id).filter(Boolean);
    // Reference counting: never delete an object another live order still lists (same upload reused).
    if (deps.repo.docIdsHeldByOtherOrders && ids.length) {
      const heldByOthers = await deps.repo.docIdsHeldByOtherOrders(o.orderId, ids);
      if (heldByOthers.size) {
        const keep = new Set([...heldByOthers].map((x) => x.toLowerCase()));
        m.shared_docs_kept += ids.filter((x) => keep.has(x.toLowerCase())).length;
        deps.log({ evt: "cleanup.shared_docs_kept", orderId: o.orderId, count: heldByOthers.size });
        ids = ids.filter((x) => !keep.has(x.toLowerCase()));
      }
    }
    const res = await deleteAndVerify(deps.storage, ids);
    if (!res.ok) throw new Error(`verification failed, objects remain: ${res.remaining.slice(0, 5).join(",")}`);

    await deps.repo.markCleaned(o.orderId, deps.now());
    m.deleted++;
    if (wasRetry) m.retried++;
    deps.log({ evt: "cleanup.deleted", orderId: o.orderId, reason: d.reason, docs: ids.length, attempts });
    if (deps.afterCleaned) await deps.afterCleaned(o.orderId).catch(() => {});
  } catch (err) {
    const msg = (err as Error).message.slice(0, 300);
    const next = new Date(deps.now().getTime() + backoffMs(attempts, cfg));
    await deps.repo.markFailed(o.orderId, msg, next).catch(() => {});
    m.failed++;
    if (wasRetry) m.retried++;
    deps.log({ evt: "cleanup.failed", orderId: o.orderId, attempts, error: msg, nextAt: next.toISOString() });
  }
}

/** Pre-order uploads (no order row yet): delete objects, verify, then drop the tracking row. */
async function cleanupStaleUploads(deps: CleanupDeps, cfg: CleanupConfig, m: CleanupMetrics): Promise<void> {
  const repo = deps.repo;
  if (!repo.listStaleUploads || !repo.deleteUploadRows) return;
  const now = deps.now();
  let ids: string[];
  try {
    ids = await repo.listStaleUploads(now, new Date(now.getTime() - cfg.unpaidTtlMs), cfg.batch);
  } catch (err) {
    // e.g. uploads table not migrated yet: report, never fail the run
    m.uploads.error = (err as Error).message.slice(0, 200);
    deps.log({ evt: "cleanup.uploads_error", error: m.uploads.error });
    return;
  }
  m.uploads.stale_found = ids.length;
  const done: string[] = [];
  for (const id of ids) {
    try {
      const r = await deleteAndVerify(deps.storage, [id]);
      if (r.ok) done.push(id);
      else m.uploads.failed++;
    } catch (err) {
      m.uploads.failed++;
      deps.log({ evt: "cleanup.upload_failed", uploadId: id, error: (err as Error).message.slice(0, 200) });
    }
  }
  if (done.length) {
    await repo.deleteUploadRows(done);
    m.uploads.deleted = done.length;
    deps.log({ evt: "cleanup.uploads_deleted", count: done.length });
  }
}

async function scanOrphans(
  deps: CleanupDeps,
  cfg: CleanupConfig,
  m: CleanupMetrics,
  deleteOrphans: boolean
): Promise<void> {
  const now = deps.now().getTime();
  m.orphans.scanned = true;
  m.orphans.dryRun = !deleteOrphans;

  const byId = new Map<string, { names: string[]; newest: number | null }>();
  let offset = 0;
  const page = 100;
  while (offset < cfg.orphanScanMax) {
    const objs = await deps.storage.list({ limit: page, offset });
    if (!objs.length) break;
    for (const obj of objs) {
      const id = obj.name.split(".")[0];
      if (!UUID.test(id)) {
        m.orphans.skipped_unrecognised++;
        continue;
      }
      const e = byId.get(id) ?? { names: [], newest: 0 };
      e.names.push(obj.name);
      // unknown timestamp => treat as "now": never deleted
      const t = obj.createdAt ? obj.createdAt.getTime() : now;
      e.newest = Math.max(e.newest ?? 0, t);
      byId.set(id, e);
    }
    offset += objs.length;
    if (objs.length < page) break;
  }

  const old: string[] = [];
  for (const [id, e] of byId) {
    if (now - (e.newest ?? now) >= cfg.orphanMinAgeMs) old.push(id);
    else m.orphans.skipped_young++;
  }
  if (!old.length) return;

  const referenced = new Set<string>();
  for (let i = 0; i < old.length; i += 200) {
    for (const id of await deps.repo.referencedDocIds(old.slice(i, i + 200))) referenced.add(id.toLowerCase());
  }

  for (const id of old) {
    if (referenced.has(id.toLowerCase())) {
      m.orphans.skipped_referenced++;
      continue;
    }
    m.orphans.found++;
    deps.log({ evt: "cleanup.orphan", docId: id, dryRun: !deleteOrphans });
    if (deleteOrphans) {
      try {
        const r = await deleteAndVerify(deps.storage, [id]);
        if (r.ok) m.orphans.deleted++;
      } catch (err) {
        deps.log({ evt: "cleanup.orphan_failed", docId: id, error: (err as Error).message });
      }
    }
  }
}

export async function runCleanup(deps: CleanupDeps, opts: CleanupOptions = {}): Promise<CleanupMetrics> {
  const cfg = loadConfig(opts);
  const start = deps.now();
  const m = emptyMetrics(start);

  // 1. Resolve uncertain payments first so we do not delete a paid order's files.
  if (deps.reconcile) {
    m.reconcile.ran = true;
    try {
      await deps.reconcile();
    } catch (err) {
      m.reconcile.error = (err as Error).message.slice(0, 200);
      deps.log({ evt: "cleanup.reconcile_error", error: m.reconcile.error });
    }
  }

  // 1b. Stuck / expired order recovery (never reprints, never completes anything). Errors are not fatal.
  if (deps.sweepStuck) {
    m.sweep_stuck.ran = true;
    try {
      await deps.sweepStuck();
    } catch (err) {
      m.sweep_stuck.error = (err as Error).message.slice(0, 200);
      deps.log({ evt: "cleanup.sweep_stuck_error", error: m.sweep_stuck.error });
    }
  }

  // 2. Orders.
  const held = await deps.repo.countHeld();
  m.skipped_active += held.active;
  m.skipped_review += held.review;

  const candidates = await deps.repo.listCandidates(start, cfg.batch);
  m.scanned = candidates.length;
  for (const o of candidates) {
    const d = classifyOrder(o, deps.now(), cfg);
    if (d.action === "skip") {
      if (d.kind === "active") m.skipped_active++;
      else if (d.kind === "review") m.skipped_review++;
      else if (d.kind === "uncertain") m.skipped_uncertain++;
      else if (d.kind === "young") m.skipped_young++;
      continue;
    }
    await processOrder(o, d, deps, cfg, m);
  }

  // 2b. Uploads that never became an order (30-minute rule applies to them too).
  await cleanupStaleUploads(deps, cfg, m);

  // 2c. Replay-protection nonces are only useful inside the signature window; purge old ones (bounded).
  if (deps.repo.purgeDeviceNonces) {
    try {
      m.nonces_purged = await deps.repo.purgeDeviceNonces(new Date(deps.now().getTime() - NONCE_RETENTION_MS), NONCE_PURGE_BATCH);
    } catch (err) {
      deps.log({ evt: "cleanup.nonce_purge_error", error: (err as Error).message.slice(0, 200) });
    }
  }

  // 3. Orphans (report-only unless explicitly enabled).
  if (!opts.skipOrphans) {
    try {
      await scanOrphans(deps, cfg, m, opts.deleteOrphans === true);
    } catch (err) {
      deps.log({ evt: "cleanup.orphan_scan_error", error: (err as Error).message });
    }
  }

  m.durationMs = deps.now().getTime() - start.getTime();
  deps.log({ evt: "cleanup.summary", ...m });
  return m;
}

/**
 * Single-order path used right after a print outcome. Applies the SAME policy:
 * only completed / aged terminal-failed orders are touched; active and
 * manual-review orders are left alone.
 */
export async function cleanupSingleOrder(
  orderId: string,
  deps: CleanupDeps,
  opts: Partial<CleanupConfig> = {}
): Promise<{ success: boolean; skipped?: string; error?: string }> {
  const cfg = loadConfig(opts);
  const o = await deps.repo.getDue(orderId, deps.now());
  if (!o) return { success: true, skipped: "not_due_or_already_cleaned" };
  const d = classifyOrder(o, deps.now(), cfg);
  if (d.action === "skip") return { success: true, skipped: d.reason };
  const m = emptyMetrics(deps.now());
  await processOrder(o, d, deps, cfg, m);
  if (m.deleted) return { success: true };
  if (m.failed) return { success: false, error: "deletion could not be verified; will be retried" };
  return { success: true, skipped: "held" };
}

/* ───────────────────────── real adapters (lazy) ───────────────────────── */

const BUCKET = "printbar-documents";

export function createSupabaseStorage(fetchImpl: typeof fetch = fetch): StorageClient {
  const url = process.env.SUPABASE_URL?.replace(/\/+$/, "");
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) throw new Error("Supabase Storage configuration is missing.");
  const headers = { apikey: key, Authorization: `Bearer ${key}`, "Content-Type": "application/json" };
  return {
    async list({ search, limit, offset }) {
      const res = await fetchImpl(`${url}/storage/v1/object/list/${BUCKET}`, {
        method: "POST",
        headers,
        cache: "no-store",
        body: JSON.stringify({
          prefix: "",
          limit,
          offset,
          sortBy: { column: "name", order: "asc" },
          ...(search ? { search } : {}),
        }),
      });
      if (!res.ok) throw new Error(`Storage list failed (${res.status})`);
      const rows = (await res.json()) as { name: string; created_at?: string | null; id?: string | null }[];
      // Folder placeholders have id === null; real objects have an id.
      return rows
        .filter((r) => r.id !== null)
        .map((r) => ({ name: r.name, createdAt: r.created_at ? new Date(r.created_at) : null }));
    },
    async remove(names) {
      if (!names.length) return;
      const res = await fetchImpl(`${url}/storage/v1/object/${BUCKET}`, {
        method: "DELETE",
        headers,
        cache: "no-store",
        body: JSON.stringify({ prefixes: names }),
      });
      if (!res.ok) throw new Error(`Storage delete failed (${res.status})`);
    },
  };
}

export async function createDefaultDeps(): Promise<CleanupDeps> {
  const { db } = await import("@/db");
  const { orders } = await import("@/db/schema");
  const { and, eq, notInArray, sql, asc } = await import("drizzle-orm");

  const heldStatuses = [...ACTIVE_STATUSES, ...REVIEW_STATUSES] as unknown as (typeof orders.$inferSelect.status)[];
  const unpaid = [...UNPAID_STATUSES] as unknown as (typeof orders.$inferSelect.status)[];
  // cleanup_next_at / cleanup_claimed_until are deliberately accessed with raw SQL: they are
  // added by drizzle/manual/cleanup-001-worker-columns.sql and not (yet) mirrored in schema.ts.
  const iso = (d: Date) => d.toISOString();
  const nextDue = (now: Date) => sql`(cleanup_next_at IS NULL OR cleanup_next_at <= ${iso(now)}::timestamp)`;
  const unleased = (now: Date) => sql`(cleanup_claimed_until IS NULL OR cleanup_claimed_until < ${iso(now)}::timestamp)`;

  const toOrder = (r: typeof orders.$inferSelect): CleanupOrder => ({
    orderId: r.orderId,
    status: r.status,
    docs: Array.isArray(r.docs) ? (r.docs as OrderDocRef[]) : [],
    createdAt: r.createdAt,
    updatedAt: r.updatedAt,
    paidAt: r.paidAt,
    cashfreeOrderId: r.cashfreeOrderId,
    filesDeleted: r.filesDeleted,
    cleanupAttempts: r.cleanupAttempts,
  });

  const repo: CleanupRepo = {
    async listCandidates(now, limit) {
      const rows = await db
        .select()
        .from(orders)
        .where(and(eq(orders.filesDeleted, false), notInArray(orders.status, heldStatuses), nextDue(now), unleased(now)))
        .orderBy(asc(orders.createdAt))
        .limit(limit);
      return rows.map(toOrder);
    },
    async getDue(orderId, now) {
      const [row] = await db
        .select()
        .from(orders)
        .where(and(eq(orders.orderId, orderId), eq(orders.filesDeleted, false), nextDue(now), unleased(now)));
      return row ? toOrder(row) : null;
    },
    async countHeld() {
      const r = await db.execute(sql`
        SELECT
          count(*) FILTER (WHERE status::text = ANY(${sql.param([...ACTIVE_STATUSES])}::text[])) AS active,
          count(*) FILTER (WHERE status::text = ANY(${sql.param([...REVIEW_STATUSES])}::text[])) AS review
        FROM orders WHERE files_deleted = false`);
      const row = (r.rows?.[0] ?? {}) as { active?: string; review?: string };
      return { active: Number(row.active ?? 0), review: Number(row.review ?? 0) };
    },
    async claim(o, now, leaseMs, requireUnpaid) {
      const r = await db.execute(sql`
        UPDATE orders
        SET cleanup_status = 'CLEANING',
            cleanup_claimed_until = ${iso(new Date(now.getTime() + leaseMs))}::timestamp,
            cleanup_attempts = cleanup_attempts + 1
        WHERE order_id = ${o.orderId}
          AND files_deleted = false
          AND status::text = ${o.status}
          AND (cleanup_claimed_until IS NULL OR cleanup_claimed_until < ${iso(now)}::timestamp)
          AND (cleanup_next_at IS NULL OR cleanup_next_at <= ${iso(now)}::timestamp)
          ${requireUnpaid ? sql`AND paid_at IS NULL` : sql``}
        RETURNING order_id`);
      return (r.rows?.length ?? 0) === 1;
    },
    async expireUnpaid(o, now) {
      const next = o.status === "payment_pending" ? "payment_failed" : "cancelled";
      // Central writer (transition-table check + audit + status CAS). The paid_at guard is checked under the row lock
      // in the same transaction, so a payment that lands concurrently can never be expired.
      const { transitionOrder, syncOrderToPrintJob } = await import("@/lib/server/orders");
      type Tx = Parameters<typeof transitionOrder>[1];
      const res = await db.transaction(async (tx) => {
        const [cur] = await tx
          .select({ status: orders.status, paidAt: orders.paidAt })
          .from(orders)
          .where(eq(orders.orderId, o.orderId))
          .for("update");
        if (!cur || cur.paidAt || !(unpaid as readonly string[]).includes(cur.status)) return null;
        return transitionOrder(
          {
            orderId: o.orderId,
            to: next,
            from: [o.status],
            actor: "system:cleanup",
            reason: "expired_unpaid",
            set: { failureReason: "expired_unpaid" },
            now,
          },
          tx as unknown as Tx,
        );
      });
      if (!res || !res.ok || res.noop) return false;
      await syncOrderToPrintJob(res.order);
      return true;
    },
    async markCleaned(orderId, now) {
      await db.execute(sql`
        UPDATE orders
        SET files_deleted = true, files_deleted_at = ${iso(now)}::timestamp,
            cleanup_status = 'CLEANED', cleanup_error = NULL,
            cleanup_next_at = NULL, cleanup_claimed_until = NULL, updated_at = ${iso(now)}::timestamp
        WHERE order_id = ${orderId}`);
      // The uploads row keeps the customer's file name; drop it once the objects are verified gone.
      await db.execute(sql`DELETE FROM uploads WHERE order_id = ${orderId}`).catch(() => {});
    },
    async markFailed(orderId, error, nextAt) {
      await db.execute(sql`
        UPDATE orders
        SET cleanup_status = 'CLEANUP_FAILED', cleanup_error = ${error},
            cleanup_next_at = ${iso(nextAt)}::timestamp, cleanup_claimed_until = NULL
        WHERE order_id = ${orderId}`);
    },
    async referencedDocIds(ids) {
      if (!ids.length) return new Set();
      const lower = ids.map((i) => i.toLowerCase());
      const a = await db.execute(sql`
        SELECT DISTINCT d->>'id' AS id
        FROM orders o, jsonb_array_elements(o.docs) d
        WHERE lower(d->>'id') = ANY(${sql.param(lower)}::text[])`);
      // Throws if the uploads table is missing => orphan scan aborts and deletes nothing.
      const b = await db.execute(sql`SELECT id FROM uploads WHERE lower(id) = ANY(${sql.param(lower)}::text[])`);
      return new Set([...(a.rows as { id: string }[]), ...(b.rows as { id: string }[])].map((x) => x.id.toLowerCase()));
    },
    async listStaleUploads(now, unattachedOlderThan, limit) {
      // Tombstones (reject_reason = 'tombstone') are listed again only once the signed-URL window has passed.
      const r = await db.execute(sql`
        SELECT id FROM uploads
        WHERE (status = 'uploading' AND expires_at < ${iso(now)}::timestamptz)
           OR (status = 'rejected' AND reject_reason IS DISTINCT FROM 'tombstone')
           OR (status = 'rejected' AND reject_reason = 'tombstone' AND created_at < ${iso(new Date(now.getTime() - SIGNED_URL_WINDOW_MS))}::timestamptz)
           OR (status = 'ready' AND order_id IS NULL AND created_at < ${iso(unattachedOlderThan)}::timestamptz)
        ORDER BY created_at
        LIMIT ${limit}`);
      return (r.rows as { id: string }[]).map((x) => x.id);
    },
    async deleteUploadRows(ids) {
      // Objects are already verified gone. A Supabase signed upload URL stays valid ~2h, so a browser could still PUT
      // the object again after our 15-minute row expired: inside that window keep a name-less tombstone row (it is
      // swept again by listStaleUploads at the end of the window); after it, drop the row for good.
      const cutoff = iso(new Date(deps_now().getTime() - SIGNED_URL_WINDOW_MS));
      await db.execute(sql`
        UPDATE uploads SET status = 'rejected', reject_reason = 'tombstone', name = 'deleted'
        WHERE id = ANY(${sql.param(ids)}::text[]) AND created_at >= ${cutoff}::timestamptz AND reject_reason IS DISTINCT FROM 'tombstone'`);
      await db.execute(sql`DELETE FROM uploads WHERE id = ANY(${sql.param(ids)}::text[]) AND created_at < ${cutoff}::timestamptz`);
    },
    async docIdsHeldByOtherOrders(orderId, ids) {
      if (!ids.length) return new Set();
      const lower = ids.map((i) => i.toLowerCase());
      const r = await db.execute(sql`
        SELECT DISTINCT d->>'id' AS id
        FROM orders o, jsonb_array_elements(o.docs) d
        WHERE o.order_id <> ${orderId} AND o.files_deleted = false AND lower(d->>'id') = ANY(${sql.param(lower)}::text[])`);
      return new Set((r.rows as { id: string }[]).map((x) => x.id.toLowerCase()));
    },
    async purgeDeviceNonces(olderThan, limit) {
      const r = await db.execute(sql`
        DELETE FROM device_nonces
        WHERE nonce IN (SELECT nonce FROM device_nonces WHERE created_at < ${iso(olderThan)}::timestamp LIMIT ${limit})`);
      return r.rowCount ?? 0;
    },
  };
  const deps_now = () => new Date();
  const ordersMod = (await import("@/lib/server/orders")) as unknown as Record<string, unknown>;
  const sweepStuckOrders = typeof ordersMod.sweepStuckOrders === "function" ? (ordersMod.sweepStuckOrders as () => Promise<unknown>) : undefined;

  const { printCache } = await import("./print-cache");
  const storage = createSupabaseStorage();

  return {
    repo,
    storage: {
      ...storage,
      async remove(names) {
        for (const n of names) printCache.dropDocument(n.split(".")[0]); // the copy prepared for the printer
        await storage.remove(names);
      },
    },
    now: () => new Date(),
    log: (e) => console.log(JSON.stringify({ ts: new Date().toISOString(), svc: "cleanup", ...e })),
    reconcile: async () => {
      const mod = (await import("@/lib/server/reconciliation").catch(() => null)) as Record<string, unknown> | null;
      const fn = (mod?.reconcilePendingPayments ?? mod?.reconcilePendingOrders) as (() => Promise<unknown>) | undefined;
      if (typeof fn !== "function") throw new Error("reconciliation module has no reconcile function");
      await fn();
    },
    checkPayment: async (o) => {
      if (!o.cashfreeOrderId) return "unknown";
      // Look up by OUR merchant order id (PB-YYYY-NNNNN), not the numeric cf_order_id.
      // A 404 (null) is not treated as "unpaid": wrong env/credentials would otherwise delete paid files.
      const { findCashfreeOrder } = await import("@/lib/server/cashfree");
      const snap = await findCashfreeOrder(gatewayLookupId(o));
      return snap ? verdictFromGatewayStatus(snap.orderStatus) : "unknown";
    },
    sweepStuck: sweepStuckOrders,
    afterCleaned: async (orderId) => {
      const { syncOrderToPrintJob } = await import("@/lib/server/orders");
      await syncOrderToPrintJob(orderId);
    },
  };
}

/** Admin screen data: real counts, no fake zeros. */
export async function getCleanupSummary(): Promise<{
  pending: number;
  cleaned: number;
  failed: number;
  heldActive: number;
  heldReview: number;
  lastCleanedAt: string | null;
}> {
  const { db } = await import("@/db");
  const { sql } = await import("drizzle-orm");
  const r = await db.execute(sql`
    SELECT
      count(*) FILTER (WHERE files_deleted = false AND status::text <> ALL(${sql.param([...ACTIVE_STATUSES, ...REVIEW_STATUSES])}::text[])) AS pending,
      count(*) FILTER (WHERE files_deleted = true) AS cleaned,
      count(*) FILTER (WHERE files_deleted = false AND cleanup_status = 'CLEANUP_FAILED') AS failed,
      count(*) FILTER (WHERE files_deleted = false AND status::text = ANY(${sql.param([...ACTIVE_STATUSES])}::text[])) AS held_active,
      count(*) FILTER (WHERE files_deleted = false AND status::text = ANY(${sql.param([...REVIEW_STATUSES])}::text[])) AS held_review,
      max(files_deleted_at) AS last_cleaned
    FROM orders`);
  const x = (r.rows?.[0] ?? {}) as Record<string, string | null>;
  return {
    pending: Number(x.pending ?? 0),
    cleaned: Number(x.cleaned ?? 0),
    failed: Number(x.failed ?? 0),
    heldActive: Number(x.held_active ?? 0),
    heldReview: Number(x.held_review ?? 0),
    lastCleanedAt: x.last_cleaned ? new Date(x.last_cleaned).toISOString() : null,
  };
}
