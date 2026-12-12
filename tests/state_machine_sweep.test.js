// Hotfix H1: sweep races (R2), atomicity (R3), paging (R1), lease, PIN semantic (R13), device fail guard (R12),
// refund lock order (R14). Drives the REAL pure core through an in-memory store that emulates the SQL contract.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  ACTIVE_PIN_STATUSES,
  decideSweep,
  failNeedsManualReview,
  holdsPin,
  runSweep,
  runTransition,
} from "../src/lib/server/order-state.ts";

const root = new URL("../", import.meta.url);
const read = (p) => readFileSync(new URL(p, root), "utf8");
const T0 = new Date("2026-12-12T10:00:00Z");
const min = (n) => n * 60_000;
const OLD = new Date(T0.getTime() - min(60));
const FUTURE = new Date(T0.getTime() + min(60));

// `transaction` snapshots and restores on throw (atomic unit). Hooks: `beforeLock(id)` runs just before the locked
// read (a concurrent writer winning between the candidate snapshot and the lock); `listCandidates` is overridable.
function makeStore(rows, { raceOnce = false, leaseHeld = false, failAuditFor = null } = {}) {
  const orders = new Map(rows.map((r) => [r.orderId, { pin: null, updatedAt: T0, ...r }]));
  const audits = [];
  const flagged = [];
  const leaseCalls = [];
  const hooks = { beforeLock: null, listCandidates: null };
  let raced = raceOnce;
  const store = {
    orders, audits, flagged, hooks, leaseCalls,
    async lock(id) { if (hooks.beforeLock) await hooks.beforeLock(id); const r = orders.get(id); return r ? { ...r } : null; },
    async cas(id, from, patch, guard) {
      const r = orders.get(id);
      if (raced) { raced = false; r.status = "cancelled"; }
      if (!r || !from.includes(r.status)) return null;
      if (guard && (r.updatedAt?.getTime() ?? null) !== (guard.updatedAt?.getTime() ?? null)) return null;
      Object.assign(r, patch);
      return { ...r };
    },
    async audit(e) { if (failAuditFor === e.orderId) throw new Error("audit write failed"); audits.push(e); },
    async listCandidates(now, policy, limit, exclude) {
      if (hooks.listCandidates) return hooks.listCandidates(now, policy, limit, exclude);
      return [...orders.values()].filter((r) => !exclude.includes(r.orderId)).slice(0, limit);
    },
    async flagOpenAttempts(id, reason) { flagged.push([id, reason]); return 1; },
    async releasePin(id) { const r = orders.get(id); if (!r?.pin) return false; r.pin = null; r.pinHash = null; return true; },
    async transaction(fn) {
      const snap = new Map([...orders].map(([k, v]) => [k, { ...v }]));
      const a = audits.length;
      const f = flagged.length;
      try { return await fn(store); } catch (e) {
        orders.clear(); for (const [k, v] of snap) orders.set(k, v);
        audits.length = a; flagged.length = f;
        throw e;
      }
    },
    async tryAcquireLease(now, ms) { leaseCalls.push(["acquire", ms]); return !leaseHeld; },
    async releaseLease() { leaseCalls.push(["release"]); },
  };
  return store;
}

test("R2: a job that progressed between the snapshot and the lock is NOT parked (re-decided on the locked row)", async () => {
  const s = makeStore([{ orderId: "J", status: "printing", pin: "1111", updatedAt: OLD, expiresAt: FUTURE, cupsJobId: "C-1", refundStatus: "NOT_REQUIRED" }]);
  const stale = { ...s.orders.get("J") }; // what listCandidates saw: stuck
  s.hooks.listCandidates = async (now, p, l, ex) => (ex.includes("J") ? [] : [stale]);
  s.hooks.beforeLock = async (id) => { s.orders.get(id).updatedAt = new Date(T0.getTime() - 1000); }; // progress event lands first
  const r = await runSweep(s, { now: T0 });
  assert.equal(r.transitioned.length, 0);
  assert.equal(s.orders.get("J").status, "printing");
  assert.equal(s.orders.get("J").pin, "1111");
  assert.deepEqual(s.flagged, [], "attempts must not be flagged for a live job");
  assert.deepEqual(s.audits, []);
  assert.match(r.skipped[0].why, /no_longer_due/);
});

test("R2: a job that finished between snapshot and lock is left alone", async () => {
  const s = makeStore([{ orderId: "J", status: "queued", pin: "1", updatedAt: OLD, expiresAt: FUTURE }]);
  const stale = { ...s.orders.get("J") };
  s.hooks.listCandidates = async (n, p, l, ex) => (ex.includes("J") ? [] : [stale]);
  s.hooks.beforeLock = async (id) => { Object.assign(s.orders.get(id), { status: "completed", pin: null, updatedAt: T0 }); };
  const r = await runSweep(s, { now: T0 });
  assert.equal(r.transitioned.length, 0);
  assert.equal(s.orders.get("J").status, "completed");
  assert.deepEqual(s.flagged, []);
});

test("R2/R3: losing the CAS rolls back the attempt flags and the audit (atomic unit)", async () => {
  const s = makeStore([{ orderId: "J", status: "printing", pin: "1", updatedAt: OLD, expiresAt: FUTURE, cupsJobId: "C" }], { raceOnce: true });
  const r = await runSweep(s, { now: T0 });
  assert.equal(r.transitioned.length, 0);
  assert.equal(r.skipped.length, 1);
  assert.deepEqual(s.flagged, [], "flag write must be rolled back with the failed CAS");
  assert.deepEqual(s.audits, []);
});

test("R3: an audit failure rolls the status change and the attempt flags back", async () => {
  const s = makeStore([{ orderId: "J", status: "printing", pin: "1", updatedAt: OLD, expiresAt: FUTURE, cupsJobId: "C" }], { failAuditFor: "J" });
  const r = await runSweep(s, { now: T0 });
  assert.equal(r.transitioned.length, 0);
  assert.match(r.skipped[0].why, /audit write failed/);
  assert.equal(s.orders.get("J").status, "printing");
  assert.equal(s.orders.get("J").pin, "1");
  assert.deepEqual(s.flagged, []);
});

test("R2: runTransition expectUpdatedAt guard rejects a changed row", async () => {
  const s = makeStore([{ orderId: "J", status: "queued", updatedAt: OLD }]);
  const r = await runTransition(s, { orderId: "J", to: "requires_manual_review", actor: "t", expectUpdatedAt: new Date(OLD.getTime() - 5) });
  assert.equal(r.ok, false);
  assert.equal(r.code, "stale");
  const ok = await runTransition(s, { orderId: "J", to: "requires_manual_review", actor: "t", expectUpdatedAt: OLD });
  assert.equal(ok.ok, true);
});

test("R2: sweep is single-flight (lease held -> no work; lease released after a run)", async () => {
  const held = makeStore([{ orderId: "J", status: "printing", updatedAt: OLD, expiresAt: FUTURE }], { leaseHeld: true });
  const r1 = await runSweep(held, { now: T0 });
  assert.equal(r1.leaseHeld, true);
  assert.equal(held.orders.get("J").status, "printing");
  assert.deepEqual(held.leaseCalls.map((c) => c[0]), ["acquire"]); // never releases a lease it does not own
  const free = makeStore([{ orderId: "J", status: "printing", updatedAt: OLD, expiresAt: FUTURE }]);
  const r2 = await runSweep(free, { now: T0 });
  assert.equal(r2.transitioned.length, 1);
  assert.deepEqual(free.leaseCalls.map((c) => c[0]), ["acquire", "release"]);
});

test("R1: paging reaches every due order, excludes examined ones, and is bounded by maxPages", async () => {
  const mk = () => {
    const rows = [];
    for (let i = 0; i < 7; i++) rows.push({ orderId: `P${i}`, status: "printing", pin: "1", updatedAt: OLD, expiresAt: FUTURE, cupsJobId: "C" });
    const s = makeStore(rows);
    s.calls = [];
    // store contract: DUE rows only (lease predicates in the store), minus excluded, page-limited
    s.hooks.listCandidates = async (now, policy, limit, ex) => {
      s.calls.push([limit, ex.length]);
      return [...s.orders.values()].filter((o) => decideSweep(o, now, policy).action !== "none" && !ex.includes(o.orderId)).slice(0, limit);
    };
    return s;
  };
  const s = mk();
  const r = await runSweep(s, { now: T0, policy: { maxPerRun: 3, maxPages: 10 } });
  assert.equal(r.transitioned.length, 7);
  assert.deepEqual(s.calls, [[3, 0], [3, 3], [3, 6]]);
  const s2 = mk();
  const r2 = await runSweep(s2, { now: T0, policy: { maxPerRun: 3, maxPages: 1 } });
  assert.equal(r2.transitioned.length, 3);
  assert.equal(s2.calls.length, 1);
});

test("R1: rows that merely wait cannot starve due rows (paging continues past no-op pages)", async () => {
  const rows = [];
  for (let i = 0; i < 5; i++) rows.push({ orderId: `W${i}`, status: "paid", pin: "1", updatedAt: OLD, expiresAt: FUTURE });
  rows.push({ orderId: "STUCK", status: "printing", pin: "9", updatedAt: OLD, expiresAt: FUTURE, cupsJobId: "C" });
  rows.push({ orderId: "TERM", status: "failed", pin: "7" });
  const s = makeStore(rows);
  const r = await runSweep(s, { now: T0, policy: { maxPerRun: 2, maxPages: 10 } });
  assert.deepEqual(r.transitioned.map((t) => t.orderId), ["STUCK"]);
  assert.deepEqual(r.pinsReleased, ["TERM"]);
  assert.equal(r.examined, 7);
});

test("R13: failed does not hold a PIN and a failed row still holding one is released by the sweeper", () => {
  assert.ok(!ACTIVE_PIN_STATUSES.includes("failed"));
  assert.equal(holdsPin("failed"), false);
  assert.equal(decideSweep({ orderId: "F", status: "failed", pin: "1234" }, T0).action, "release_pin");
});

test("R12: server-side guard forces manual review when the attempt may have printed", () => {
  const q = { status: "queued", cupsJobId: null, pagesConfirmed: 0, sheetsConfirmed: 0 };
  assert.equal(failNeedsManualReview([q], 0), false); // provably unstarted -> automatic failure allowed
  assert.equal(failNeedsManualReview([], 0), false);
  assert.equal(failNeedsManualReview([{ ...q, cupsJobId: "PRINTBAR_KYOCERA-38" }], 0), true); // bound CUPS job
  assert.equal(failNeedsManualReview([{ ...q, status: "printing", cupsJobId: "C-1" }], 0), true);
  assert.equal(failNeedsManualReview([{ ...q, status: "printing", pagesConfirmed: 2 }], 0), true);
  assert.equal(failNeedsManualReview([q], 3), true); // agent reports pages
  assert.equal(failNeedsManualReview([{ ...q, status: "manual_review" }], 0), true);
  assert.equal(failNeedsManualReview([{ status: "printing", cupsJobId: null, pagesConfirmed: 0 }], 0), false); // open, nothing bound
  assert.equal(failNeedsManualReview([{ ...q, status: "partial", cupsJobId: "C", pagesConfirmed: 4 }], 0), false); // verified output -> partial refund path
});

test("[source] R12/R1/R2/R14 wiring", () => {
  const route = read("src/app/api/device/jobs/[orderId]/route.ts");
  assert.ok(route.includes("failNeedsManualReview("));
  assert.ok(route.includes("agentRequestedManualReview"));
  assert.ok(/!failOutcome\.manualReview/.test(route), "automatic refund must not run for a server-forced manual review");
  const orders = read("src/lib/server/orders.ts");
  for (const needle of ["policy.unstartedLeaseMs", "policy.processingLeaseMs", "policy.printingLeaseMs", "lt(orders.expiresAt, now)", "notInArray(orders.orderId", "orders.sweep", "date_trunc('milliseconds'"]) {
    assert.ok(orders.includes(needle), `orders.ts lacks ${needle}`);
  }
  const refunds = read("src/lib/refunds.ts");
  const apply = refunds.slice(refunds.indexOf("export async function applyRefundStatus"));
  const at = (s) => apply.indexOf(s);
  const jobLock = at("from(printJobs).where(eq(printJobs.id, pre.jobId)).for(\"update\")");
  const payLock = at("from(payments).where(eq(payments.id, pre.paymentId)).for(\"update\")");
  const ordLock = at("from(orders).where(eq(orders.orderId, pre.jobId)).for(\"update\")");
  const refLock = at("from(refunds).where(eq(refunds.id, refundId)).for(\"update\")");
  assert.ok(jobLock > 0 && jobLock < payLock && payLock < ordLock && ordLock < refLock, "lock order must be print_jobs, payments, orders, refunds");
});
