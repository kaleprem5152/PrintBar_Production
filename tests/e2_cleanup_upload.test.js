// Lane E2: cleanup (gateway lookup id, shared-doc protection, 30-min rule, stuck sweep hook, nonce purge)
// and upload hardening (per-client cap, conservative page estimates). Real modules, in-memory fakes only.
import test from "node:test";
import assert from "node:assert/strict";
import "./helpers/ts-resolve.mjs";

const cleanup = await import("../src/lib/server/cleanup.ts");
const core = await import("../src/lib/server/upload-core.ts");
const { runCleanup, gatewayLookupId, verdictFromGatewayStatus, NONCE_RETENTION_MS } = cleanup;

const UUID = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const T0 = new Date("2026-12-05T12:00:00Z");
const min = (n) => n * 60_000;

function world(orders, objects, extraRepo = {}, extraDeps = {}) {
  const st = new Map(orders.map((o) => [o.orderId, { ...o, filesDeleted: false, cleanupAttempts: 0 }]));
  const objs = new Map(objects);
  const removed = [];
  const view = (r) => ({ ...r });
  const repo = {
    async listCandidates() { return [...st.values()].filter((r) => !r.filesDeleted).map(view); },
    async getDue(id) { const r = st.get(id); return r && !r.filesDeleted ? view(r) : null; },
    async countHeld() { return { active: 0, review: 0 }; },
    async claim(o) { return st.has(o.orderId) && !st.get(o.orderId).filesDeleted; },
    async expireUnpaid(o) { const r = st.get(o.orderId); if (r.paidAt) return false; r.status = "cancelled"; return true; },
    async markCleaned(id) { st.get(id).filesDeleted = true; },
    async markFailed() {},
    async referencedDocIds() { return new Set(); },
    ...extraRepo,
  };
  const storage = {
    async list({ search, limit, offset }) {
      let n = [...objs.keys()].sort();
      if (search) n = n.filter((x) => x.includes(search));
      return n.slice(offset, offset + limit).map((name) => ({ name, createdAt: objs.get(name) }));
    },
    async remove(names) { for (const n of names) { removed.push(n); objs.delete(n); } },
  };
  const logs = [];
  return { st, objs, removed, logs, deps: { repo, storage, now: () => new Date(T0), log: (e) => logs.push(e), ...extraDeps } };
}
const ord = (n, status, ageMin, extra = {}) => ({
  orderId: `PB-2026-0000${n}`, status, docs: [{ id: UUID(n) }],
  createdAt: new Date(T0.getTime() - min(ageMin)), updatedAt: new Date(T0.getTime() - min(ageMin)), paidAt: null, cashfreeOrderId: null, ...extra,
});
const files = (...ns) => ns.flatMap((n) => [[`${UUID(n)}.pdf`, T0], [`${UUID(n)}.meta`, T0]]);
const OPTS = { skipOrphans: true };

test("gateway lookup uses the merchant order id (PB-...), never the numeric cf_order_id", () => {
  assert.equal(gatewayLookupId({ orderId: "PB-2026-00042", cashfreeOrderId: "5551234567" }), "PB-2026-00042");
  const src = cleanup.createDefaultDeps.toString();
  assert.match(src, /findCashfreeOrder/);
  assert.match(src, /gatewayLookupId\(o\)/);
  assert.ok(!/getCashfreeOrder\(o\.cashfreeOrderId\)/.test(src));
});

test("gateway status mapping: only EXPIRED/TERMINATED are final-unpaid; ACTIVE and unknown are held", () => {
  assert.equal(verdictFromGatewayStatus("PAID"), "paid");
  assert.equal(verdictFromGatewayStatus("EXPIRED"), "unpaid_final");
  assert.equal(verdictFromGatewayStatus("terminated"), "unpaid_final");
  assert.equal(verdictFromGatewayStatus("ACTIVE"), "active");
  assert.equal(verdictFromGatewayStatus("TERMINATION_REQUESTED"), "unknown");
  assert.equal(verdictFromGatewayStatus(undefined), "unknown");
});

test("unpaid order with no gateway session is deleted at the TTL (inside 30 min); gateway-ACTIVE/PAID/unknown are preserved", async () => {
  const cases = [
    ["no session", { cashfreeOrderId: null }, undefined, true],
    ["gateway expired", { cashfreeOrderId: "123" }, "unpaid_final", true],
    ["gateway active", { cashfreeOrderId: "123" }, "active", false],
    ["gateway paid", { cashfreeOrderId: "123" }, "paid", false],
    ["gateway unreachable", { cashfreeOrderId: "123" }, "throw", false],
  ];
  for (const [name, extra, verdict, deleted] of cases) {
    const w = world([ord(1, "payment_pending", 21, extra)], files(1), {}, {
      checkPayment: async () => { if (verdict === "throw") throw new Error("net"); return verdict; },
    });
    const m = await runCleanup(w.deps, OPTS);
    assert.equal(m.deleted, deleted ? 1 : 0, name);
    assert.equal(w.objs.size, deleted ? 0 : 2, name);
    if (verdict === "active") assert.equal(m.held_gateway_active, 1);
  }
});

test("a file shared with another live order is NOT deleted when the abandoned order is cleaned", async () => {
  const shared = UUID(9);
  const a = { ...ord(1, "created", 25), docs: [{ id: shared }, { id: UUID(1) }] };
  const b = { ...ord(2, "paid", 25), docs: [{ id: shared }] };
  const w = world([a, b], [...files(1), ...files(9)], {
    async docIdsHeldByOtherOrders(orderId, ids) {
      const held = new Set();
      for (const o of w.st.values()) if (o.orderId !== orderId && !o.filesDeleted) for (const d of o.docs) if (ids.includes(d.id)) held.add(d.id.toLowerCase());
      return held;
    },
    async listCandidates() { return [...w.st.values()].filter((r) => r.orderId === a.orderId && !r.filesDeleted); },
  });
  const m = await runCleanup(w.deps, OPTS);
  assert.equal(m.deleted, 1);
  assert.equal(m.shared_docs_kept, 1);
  assert.ok(w.objs.has(`${shared}.pdf`), "shared file kept for the paid order");
  assert.ok(!w.objs.has(`${UUID(1)}.pdf`), "unshared file deleted");
});

test("sweepStuck hook runs, errors are non-fatal; nonces are purged with the retention window", async () => {
  let swept = 0;
  let purgeArgs;
  const w = world([], [], { async purgeDeviceNonces(olderThan, limit) { purgeArgs = { olderThan, limit }; return 7; } }, {
    sweepStuck: async () => { swept++; },
  });
  const m = await runCleanup(w.deps, OPTS);
  assert.equal(swept, 1);
  assert.equal(m.sweep_stuck.ran, true);
  assert.equal(m.nonces_purged, 7);
  assert.equal(purgeArgs.olderThan.getTime(), T0.getTime() - NONCE_RETENTION_MS);
  assert.ok(NONCE_RETENTION_MS >= 30 * 120_000 / 2, "retention is a generous multiple of the 120s signature window");
  const bad = world([], [], {}, { sweepStuck: async () => { throw new Error("boom"); } });
  const m2 = await runCleanup(bad.deps, OPTS);
  assert.equal(m2.sweep_stuck.error, "boom");
});

test("sweepStuckOrders is wired through a guarded dynamic import", async () => {
  const src = cleanup.createDefaultDeps.toString();
  assert.match(src, /sweepStuckOrders/);
  assert.match(src, /typeof .*sweepStuckOrders === "function"/);
});

/* ---------- uploads ---------- */
function uploadFakes() {
  const rows = new Map();
  const store = {
    async get(id) { return rows.get(id) ?? null; },
    async insertWithLimit(row, max, now, clientMax) {
      const live = (r) => r.status === "ready" || (r.status === "uploading" && r.expiresAt > now);
      if (clientMax && row.clientHash && [...rows.values()].filter((r) => r.clientHash === row.clientHash && live(r)).length >= clientMax) return "client_full";
      if ([...rows.values()].filter((r) => r.draftHash === row.draftHash && live(r)).length >= max) return false;
      rows.set(row.id, { ...row });
      return true;
    },
    async update(id, p) { rows.set(id, { ...rows.get(id), ...p }); },
    async remove(id) { rows.delete(id); },
  };
  const storage = { async createSignedUpload(p) { return { url: `https://x/sign/b/${p}` }; }, async download() { return { status: "missing" }; }, async writeMeta() {}, async remove() {} };
  return { rows, svc: core.createUploadService({ store, storage }) };
}

test("a fresh draftToken per request cannot bypass the cap: per-client limit is enforced server-side", async () => {
  const { svc } = uploadFakes();
  const fresh = () => core.newDraftToken();
  for (let i = 0; i < core.LIMITS.maxLiveDocsPerClient; i++) {
    await svc.authorize({ filename: "a.pdf", size: 10, draftToken: fresh(), clientKey: "203.0.113.7" });
  }
  await assert.rejects(
    svc.authorize({ filename: "a.pdf", size: 10, draftToken: fresh(), clientKey: "203.0.113.7" }),
    (e) => e instanceof core.UploadError && e.status === 429,
  );
  // a different client is unaffected
  await svc.authorize({ filename: "a.pdf", size: 10, draftToken: fresh(), clientKey: "203.0.113.8" });
});

test("per-draft cap of 5 still holds and unknown client addresses are not lumped together", async () => {
  const { svc, rows } = uploadFakes();
  const tok = core.newDraftToken();
  for (let i = 0; i < 5; i++) await svc.authorize({ filename: "a.png", size: 10, draftToken: tok, clientKey: "anon" });
  await assert.rejects(svc.authorize({ filename: "a.png", size: 10, draftToken: tok, clientKey: "anon" }), (e) => e.status === 409);
  assert.ok([...rows.values()].every((r) => r.clientHash === null), "anon clients carry no hash and no shared cap");
});

test("Word files are billed by the pages of the converted PDF, and refused when they cannot be converted", async () => {
  const DOC = Buffer.concat([Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]), Buffer.alloc(60000, 3)]);
  const { PDFDocument } = await import("pdf-lib");
  const d = await PDFDocument.create();
  d.addPage([842, 595]);
  d.addPage();
  const v = await core.verifyAndCount("doc", DOC, { wordToPdf: async () => d.save() });
  assert.equal(v.pages, 2);
  assert.equal(v.estimated, false);
  assert.equal(v.landscape, true);
  await assert.rejects(core.verifyAndCount("doc", DOC), (e) => e.status === 422);
});
