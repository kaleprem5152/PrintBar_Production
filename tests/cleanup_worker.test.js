// Imports the REAL src/lib/server/cleanup.ts. DB and Supabase are in-memory fakes
// (verified with mock only: no real Postgres/Supabase was contacted).
const test = require("node:test");
const assert = require("node:assert");

const UUID = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const T0 = new Date("2026-12-05T12:00:00Z");
const min = (n) => n * 60_000;
const load = () => import("../src/lib/server/cleanup.ts");

function makeWorld(rows, objects, { failRemoveFor = new Set(), noopRemove = false } = {}) {
  const state = {
    now: new Date(T0),
    orders: new Map(rows.map((r) => [r.orderId, { cleanupNextAt: null, claimedUntil: null, cleanupStatus: "PENDING", ...r }])),
    objects: new Map(objects),
  };
  const removed = [];
  const storage = {
    async list({ search, limit, offset }) {
      let names = [...state.objects.keys()].sort();
      if (search) names = names.filter((n) => n.includes(search));
      return names.slice(offset, offset + limit).map((name) => ({ name, createdAt: state.objects.get(name) }));
    },
    async remove(names) {
      for (const n of names) {
        const id = n.split(".")[0];
        if (failRemoveFor.has(id)) throw new Error("storage 500");
        removed.push(n);
        if (!noopRemove) state.objects.delete(n);
      }
    },
  };
  const toView = (r) => ({
    orderId: r.orderId, status: r.status, docs: r.docs, createdAt: r.createdAt, updatedAt: r.updatedAt,
    paidAt: r.paidAt ?? null, cashfreeOrderId: r.cashfreeOrderId ?? null, filesDeleted: !!r.filesDeleted,
    cleanupAttempts: r.cleanupAttempts ?? 0,
  });
  const due = (r, now) =>
    !r.filesDeleted && (!r.cleanupNextAt || r.cleanupNextAt <= now) && (!r.claimedUntil || r.claimedUntil < now);
  const repo = {
    async listCandidates(now, limit) { return [...state.orders.values()].filter((r) => due(r, now)).slice(0, limit).map(toView); },
    async getDue(id, now) { const r = state.orders.get(id); return r && due(r, now) ? toView(r) : null; },
    async countHeld() { return { active: 0, review: 0 }; },
    async claim(o, now, lease, requireUnpaid) {
      const r = state.orders.get(o.orderId);
      if (!r || r.filesDeleted || r.status !== o.status || !due(r, now) || (requireUnpaid && r.paidAt)) return false;
      r.claimedUntil = new Date(now.getTime() + lease);
      r.cleanupStatus = "CLEANING";
      r.cleanupAttempts = (r.cleanupAttempts ?? 0) + 1;
      return true;
    },
    async expireUnpaid(o) {
      const r = state.orders.get(o.orderId);
      if (!r || r.status !== o.status || r.paidAt || !["created", "pending_payment", "payment_pending"].includes(r.status)) return false;
      r.status = r.status === "payment_pending" ? "payment_failed" : "cancelled";
      return true;
    },
    async markCleaned(id, now) {
      Object.assign(state.orders.get(id), { filesDeleted: true, filesDeletedAt: now, cleanupStatus: "CLEANED", claimedUntil: null, cleanupNextAt: null });
    },
    async markFailed(id, err, next) {
      Object.assign(state.orders.get(id), { cleanupStatus: "CLEANUP_FAILED", cleanupError: err, cleanupNextAt: next, claimedUntil: null });
    },
    async referencedDocIds(ids) {
      const s = new Set();
      for (const r of state.orders.values()) for (const d of r.docs) if (ids.includes(d.id)) s.add(d.id);
      return s;
    },
  };
  const logs = [];
  const deps = { repo, storage, now: () => new Date(state.now), log: (e) => logs.push(e) };
  return { state, deps, removed, logs };
}

const order = (n, status, ageMin, extra = {}) => ({
  orderId: `PB-${n}`, status, docs: [{ id: UUID(n) }],
  createdAt: new Date(T0.getTime() - min(ageMin)), updatedAt: new Date(T0.getTime() - min(ageMin)), ...extra,
});
const objs = (...ns) =>
  ns.flatMap((n) => [
    [`${UUID(n)}.pdf`, new Date(T0.getTime() - min(1))],
    [`${UUID(n)}.meta`, new Date(T0.getTime() - min(1))],
  ]);
const NO_ORPHANS = { skipOrphans: true };

test("unpaid order older than TTL is expired and its objects deleted+verified", async () => {
  const { runCleanup } = await load();
  const w = makeWorld([order(1, "pending_payment", 21)], objs(1));
  const m = await runCleanup(w.deps, NO_ORPHANS);
  assert.equal(m.deleted, 1);
  assert.equal(m.expired_unpaid, 1);
  assert.equal(w.state.objects.size, 0);
  assert.equal(w.state.orders.get("PB-1").status, "cancelled");
  assert.equal(w.state.orders.get("PB-1").cleanupStatus, "CLEANED");
});

test("young unpaid order is kept", async () => {
  const { runCleanup } = await load();
  const w = makeWorld([order(1, "created", 5)], objs(1));
  const m = await runCleanup(w.deps, NO_ORPHANS);
  assert.equal(m.deleted, 0);
  assert.equal(m.skipped_young, 1);
  assert.equal(w.state.objects.size, 2);
});

test("paid-unprinted and active statuses are NEVER deleted, however old", async () => {
  const { runCleanup } = await load();
  const statuses = ["paid", "pin_accepted", "queued", "claimed", "processing", "printing", "fallback_pending", "fallback_printing"];
  const w = makeWorld(statuses.map((s, i) => order(i + 1, s, 99999)), objs(...statuses.map((_, i) => i + 1)));
  const m = await runCleanup(w.deps, NO_ORPHANS);
  assert.equal(m.deleted, 0);
  assert.equal(m.skipped_active, statuses.length);
  assert.equal(w.removed.length, 0);
});

test("manual review and refund_pending are kept", async () => {
  const { runCleanup } = await load();
  const w = makeWorld([order(1, "requires_manual_review", 9999), order(2, "refund_pending", 9999)], objs(1, 2));
  const m = await runCleanup(w.deps, NO_ORPHANS);
  assert.equal(m.deleted, 0);
  assert.equal(m.skipped_review, 2);
  assert.equal(w.removed.length, 0);
});

test("completed deletes immediately; failed/cancelled/payment_failed only after grace", async () => {
  const { runCleanup } = await load();
  const w = makeWorld(
    [order(1, "completed", 0), order(2, "failed", 16), order(3, "cancelled", 3), order(4, "payment_failed", 20)],
    objs(1, 2, 3, 4)
  );
  const m = await runCleanup(w.deps, NO_ORPHANS);
  assert.equal(m.deleted, 3);
  assert.equal(m.skipped_young, 1);
  assert.ok(w.state.objects.has(`${UUID(3)}.pdf`));
  assert.equal(w.state.orders.get("PB-4").status, "payment_failed");
});

test("payment session present and gateway unsure -> held, never deleted", async () => {
  const { runCleanup } = await load();
  const w = makeWorld(
    [
      order(1, "payment_pending", 60, { cashfreeOrderId: "cf_1" }),
      order(2, "pending_payment", 60, { cashfreeOrderId: "cf_2" }),
      order(3, "pending_payment", 60, { cashfreeOrderId: "cf_3" }),
    ],
    objs(1, 2, 3)
  );
  w.deps.checkPayment = async (o) => ({ "PB-1": "unknown", "PB-2": "paid", "PB-3": "unpaid_final" })[o.orderId];
  const m = await runCleanup(w.deps, NO_ORPHANS);
  assert.equal(m.deleted, 1);
  assert.equal(m.skipped_uncertain, 2);
  assert.ok(w.state.objects.has(`${UUID(1)}.pdf`) && w.state.objects.has(`${UUID(2)}.pdf`));

  const throwing = makeWorld([order(1, "payment_pending", 60, { cashfreeOrderId: "cf_1" })], objs(1));
  throwing.deps.checkPayment = async () => { throw new Error("cashfree down"); };
  assert.equal((await runCleanup(throwing.deps, NO_ORPHANS)).deleted, 0);

  const noChecker = makeWorld([order(1, "payment_pending", 60, { cashfreeOrderId: "cf_1" })], objs(1));
  assert.equal((await runCleanup(noChecker.deps, NO_ORPHANS)).deleted, 0);
});

test("order paid between read and expiry is not expired or deleted (race)", async () => {
  const { runCleanup } = await load();
  const w = makeWorld([order(1, "pending_payment", 30)], objs(1));
  const realClaim = w.deps.repo.claim;
  w.deps.repo.claim = async (...a) => {
    const ok = await realClaim(...a);
    const r = w.state.orders.get("PB-1");
    r.paidAt = new Date();
    r.status = "paid";
    return ok;
  };
  const m = await runCleanup(w.deps, NO_ORPHANS);
  assert.equal(m.deleted, 0);
  assert.equal(w.removed.length, 0);
  assert.equal(w.state.objects.size, 2);
});

test("deletion that silently does not remove objects is detected and retried with backoff", async () => {
  const { runCleanup, backoffMs, loadConfig } = await load();
  const w = makeWorld([order(1, "completed", 1)], objs(1), { noopRemove: true });
  let m = await runCleanup(w.deps, NO_ORPHANS);
  assert.equal(m.failed, 1);
  assert.equal(m.deleted, 0);
  const row = w.state.orders.get("PB-1");
  assert.equal(row.cleanupStatus, "CLEANUP_FAILED");
  assert.ok(!row.filesDeleted);
  assert.equal(row.cleanupNextAt.getTime() - T0.getTime(), backoffMs(1, loadConfig()));
  m = await runCleanup(w.deps, NO_ORPHANS); // not due yet
  assert.equal(m.scanned, 0);
  w.state.now = new Date(T0.getTime() + min(5));
  w.deps.storage.remove = async (names) => { for (const n of names) w.state.objects.delete(n); };
  m = await runCleanup(w.deps, NO_ORPHANS);
  assert.equal(m.deleted, 1);
  assert.equal(m.retried, 1);
  assert.ok(w.state.orders.get("PB-1").filesDeleted);
});

test("storage error is recorded, order kept for retry, other orders unaffected", async () => {
  const { runCleanup } = await load();
  const w = makeWorld([order(1, "completed", 1), order(2, "completed", 1)], objs(1, 2), { failRemoveFor: new Set([UUID(1)]) });
  const m = await runCleanup(w.deps, NO_ORPHANS);
  assert.equal(m.failed, 1);
  assert.equal(m.deleted, 1);
  assert.match(w.state.orders.get("PB-1").cleanupError, /storage 500/);
});

test("backoff grows and is capped", async () => {
  const { backoffMs, loadConfig } = await load();
  const cfg = loadConfig();
  assert.ok(backoffMs(2, cfg) > backoffMs(1, cfg));
  assert.equal(backoffMs(50, cfg), cfg.maxBackoffMs);
});

test("concurrent runs never double-process an order", async () => {
  const { runCleanup } = await load();
  const w = makeWorld([order(1, "completed", 1), order(2, "completed", 1)], objs(1, 2));
  const [a, b] = await Promise.all([runCleanup(w.deps, NO_ORPHANS), runCleanup(w.deps, NO_ORPHANS)]);
  assert.equal(a.deleted + b.deleted, 2);
  assert.equal(new Set(w.removed).size, w.removed.length);
});

test("expired lease (crashed worker) is reclaimed on a later run", async () => {
  const { runCleanup } = await load();
  const w = makeWorld([order(1, "completed", 1)], objs(1));
  const r = w.state.orders.get("PB-1");
  r.claimedUntil = new Date(T0.getTime() + min(10));
  r.cleanupStatus = "CLEANING";
  assert.equal((await runCleanup(w.deps, NO_ORPHANS)).deleted, 0);
  w.state.now = new Date(T0.getTime() + min(11));
  assert.equal((await runCleanup(w.deps, NO_ORPHANS)).deleted, 1);
});

test("already-cleaned orders are skipped (idempotent re-run)", async () => {
  const { runCleanup } = await load();
  const w = makeWorld([order(1, "completed", 1)], objs(1));
  await runCleanup(w.deps, NO_ORPHANS);
  const again = await runCleanup(w.deps, NO_ORPHANS);
  assert.equal(again.deleted, 0);
  assert.equal(again.scanned, 0);
});

test("reconcile runs first; its failure is non-fatal", async () => {
  const { runCleanup } = await load();
  const w = makeWorld([order(1, "completed", 1)], objs(1));
  const calls = [];
  w.deps.reconcile = async () => { calls.push("reconcile"); throw new Error("boom"); };
  const m = await runCleanup(w.deps, NO_ORPHANS);
  assert.deepEqual(calls, ["reconcile"]);
  assert.equal(m.reconcile.ran, true);
  assert.match(m.reconcile.error, /boom/);
  assert.equal(m.deleted, 1);
});

test("orphans: dry-run by default; delete only when old AND unreferenced AND enabled", async () => {
  const { runCleanup } = await load();
  const old = new Date(T0.getTime() - 25 * 3600_000);
  const young = new Date(T0.getTime() - 2 * 3600_000);
  const o = [
    [`${UUID(10)}.pdf`, old], [`${UUID(10)}.meta`, old],
    [`${UUID(11)}.pdf`, young],
    [`${UUID(12)}.pdf`, old],
    ["notes.txt", old],
  ];
  const mk = () => makeWorld([order(12, "queued", 5000)], [...o]);
  let w = mk();
  let m = await runCleanup(w.deps);
  assert.equal(m.orphans.dryRun, true);
  assert.equal(m.orphans.found, 1);
  assert.equal(m.orphans.deleted, 0);
  assert.equal(m.orphans.skipped_referenced, 1);
  assert.equal(m.orphans.skipped_young, 1);
  assert.equal(m.orphans.skipped_unrecognised, 1);
  assert.equal(w.state.objects.size, 5);
  w = mk();
  m = await runCleanup(w.deps, { deleteOrphans: true });
  assert.equal(m.orphans.deleted, 1);
  assert.deepEqual([...w.state.objects.keys()].sort(), [`${UUID(11)}.pdf`, `${UUID(12)}.pdf`, "notes.txt"].sort());
});

test("cleanupSingleOrder respects policy", async () => {
  const { cleanupSingleOrder } = await load();
  const w = makeWorld([order(1, "completed", 0), order(2, "requires_manual_review", 99), order(3, "printing", 99)], objs(1, 2, 3));
  assert.deepEqual(await cleanupSingleOrder("PB-1", w.deps), { success: true });
  assert.equal((await cleanupSingleOrder("PB-2", w.deps)).skipped, "status_requires_manual_review");
  assert.equal((await cleanupSingleOrder("PB-3", w.deps)).skipped, "status_printing");
  assert.equal(w.state.objects.size, 4);
});

test("never builds a storage path from a non-UUID doc id", async () => {
  const { deleteAndVerify } = await load();
  const calls = [];
  const storage = { list: async (o) => { calls.push(o); return []; }, remove: async () => {} };
  const r = await deleteAndVerify(storage, ["../../etc/passwd", ""]);
  assert.equal(r.ok, true);
  assert.equal(calls.length, 0);
});

test("log lines are structured and carry no PIN/token", async () => {
  const { runCleanup } = await load();
  const w = makeWorld([order(1, "completed", 1, { pin: "123456", token: "secret" })], objs(1));
  await runCleanup(w.deps, NO_ORPHANS);
  assert.ok(w.logs.some((l) => l.evt === "cleanup.summary"));
  assert.ok(!/123456|secret/.test(JSON.stringify(w.logs)));
});

test("stale pre-order uploads: objects deleted+verified, then rows dropped; failed ones keep their row", async () => {
  const { runCleanup } = await load();
  const w = makeWorld([], objs(21, 22, 23));
  const rows = new Set([UUID(21), UUID(22), UUID(23)]);
  w.deps.repo.listStaleUploads = async () => [...rows];
  w.deps.repo.deleteUploadRows = async (ids) => ids.forEach((i) => rows.delete(i));
  const realRemove = w.deps.storage.remove;
  w.deps.storage.remove = async (names) => {
    if (names.some((n) => n.startsWith(UUID(23)))) throw new Error("storage 500");
    return realRemove(names);
  };
  const m = await runCleanup(w.deps, NO_ORPHANS);
  assert.equal(m.uploads.stale_found, 3);
  assert.equal(m.uploads.deleted, 2);
  assert.equal(m.uploads.failed, 1);
  assert.deepEqual([...rows], [UUID(23)]);
  assert.ok(w.state.objects.has(`${UUID(23)}.pdf`));
});

test("missing uploads table is reported, not fatal", async () => {
  const { runCleanup } = await load();
  const w = makeWorld([order(1, "completed", 1)], objs(1));
  w.deps.repo.listStaleUploads = async () => { throw new Error('relation "uploads" does not exist'); };
  w.deps.repo.deleteUploadRows = async () => {};
  const m = await runCleanup(w.deps, NO_ORPHANS);
  assert.match(m.uploads.error, /uploads/);
  assert.equal(m.deleted, 1);
});

test("orphan scan aborts (deletes nothing) if reference lookup throws", async () => {
  const { runCleanup } = await load();
  const old = new Date(T0.getTime() - 48 * 3600_000);
  const w = makeWorld([], [[`${UUID(30)}.pdf`, old]]);
  w.deps.repo.referencedDocIds = async () => { throw new Error("db down"); };
  const m = await runCleanup(w.deps, { deleteOrphans: true });
  assert.equal(m.orphans.deleted, 0);
  assert.equal(w.state.objects.size, 1);
});
