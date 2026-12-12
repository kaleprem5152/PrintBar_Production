// Imports the REAL pure core (src/lib/server/order-state.ts) and drives it through an in-memory store that
// emulates the SQL compare-and-set contract. Route wiring is covered by source assertions (marked as such):
// route files use "@/" aliases and "server-only", which plain node cannot load.
import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import {
  ACTIVE_PIN_STATUSES,
  ALLOWED_TRANSITIONS,
  ORDER_STATUSES,
  allowedSourcesFor,
  attemptProvablyUnstarted,
  canonFallbackBlocker,
  customerRefFor,
  decideSweep,
  holdsPin,
  isValidTransition,
  mirrorJobStatus,
  parseThermal,
  runSweep,
  runTransition,
  sheetsForPages,
  thermalNeedsAlert,
} from "../src/lib/server/order-state.ts";

const root = new URL("../", import.meta.url);
const read = (p) => readFileSync(new URL(p, root), "utf8");
const T0 = new Date("2026-12-12T10:00:00Z");
const min = (n) => n * 60_000;

function makeStore(rows, { raceOnce = false } = {}) {
  const orders = new Map(rows.map((r) => [r.orderId, { pin: null, updatedAt: T0, ...r }]));
  const audits = [];
  const flagged = [];
  let raced = raceOnce;
  const store = {
    orders,
    audits,
    flagged,
    async lock(id) { const r = orders.get(id); return r ? { ...r } : null; },
    async cas(id, from, patch) {
      const r = orders.get(id);
      if (raced) { raced = false; r.status = "cancelled"; } // another writer wins between lock and update
      if (!r || !from.includes(r.status)) return null;
      Object.assign(r, patch);
      return { ...r };
    },
    async audit(e) { audits.push(e); },
    async listCandidates() { return [...orders.values()]; },
    async flagOpenAttempts(id, reason) { flagged.push([id, reason]); return 1; },
    async releasePin(id) { const r = orders.get(id); if (!r?.pin) return false; r.pin = null; r.pinHash = null; return true; },
  };
  return store;
}

test("table: every status is covered, terminal ones have no exits, mirrors of the PIN index hold", () => {
  for (const s of ORDER_STATUSES) assert.ok(s in ALLOWED_TRANSITIONS, s);
  assert.deepEqual(ALLOWED_TRANSITIONS.completed, []);
  assert.deepEqual(ALLOWED_TRANSITIONS.refunded, []);
  // index list in schema.ts / payments-001 sql
  const sql = read("drizzle/manual/payments-001-active-pin-unique.sql");
  for (const s of ACTIVE_PIN_STATUSES) assert.ok(sql.includes(`'${s}'`), `index lacks ${s}`);
  assert.equal(ACTIVE_PIN_STATUSES.length, 9);
});

test("transitions: the gaps the audit found are closed", () => {
  assert.equal(isValidTransition("payment_failed", "paid"), true); // settle allows it
  assert.equal(isValidTransition("paid", "requires_manual_review"), true);
  assert.equal(isValidTransition("completed", "paid"), false);
  assert.equal(isValidTransition("refunded", "paid"), false);
  assert.equal(isValidTransition("cancelled", "queued"), false);
  assert.equal(isValidTransition("refund_pending", "printing"), false);
  assert.equal(isValidTransition("paid", "printing"), false);
  assert.equal(isValidTransition("printing", "printing"), true); // progress
  assert.equal(isValidTransition("paid", "paid"), false);
  assert.ok(allowedSourcesFor("refunded").includes("refund_pending"));
});

test("runTransition: CAS applies patch, releases PIN when leaving the PIN set, audits", async () => {
  const s = makeStore([{ orderId: "A", status: "queued", pin: "1234", pinHash: "h" }]);
  const r = await runTransition(s, { orderId: "A", to: "cancelled", actor: "admin:x", reason: "r", set: { failureReason: "c" } });
  assert.equal(r.ok, true);
  assert.equal(s.orders.get("A").status, "cancelled");
  assert.equal(s.orders.get("A").pin, null);
  assert.equal(s.orders.get("A").pinHash, null);
  assert.equal(s.orders.get("A").failureReason, "c");
  assert.equal(s.audits.length, 1);
  assert.deepEqual([s.audits[0].from, s.audits[0].to, s.audits[0].noop], ["queued", "cancelled", false]);
});

test("runTransition: keeps the PIN inside the PIN-holding set", async () => {
  const s = makeStore([{ orderId: "A", status: "pin_accepted", pin: "1234" }]);
  assert.equal((await runTransition(s, { orderId: "A", to: "queued", actor: "d" })).ok, true);
  assert.equal(s.orders.get("A").pin, "1234");
});

test("runTransition: invalid transitions are rejected and write nothing", async () => {
  for (const [from, to] of [["completed", "printing"], ["refunded", "paid"], ["cancelled", "queued"], ["refund_pending", "fallback_pending"]]) {
    const s = makeStore([{ orderId: "A", status: from, pin: null }]);
    const r = await runTransition(s, { orderId: "A", to, actor: "x", set: { pagesPrinted: 9 } });
    assert.equal(r.ok, false, `${from}->${to}`);
    assert.equal(r.code, "invalid_transition");
    assert.equal(s.orders.get("A").status, from);
    assert.equal(s.orders.get("A").pagesPrinted, undefined);
    assert.equal(s.audits.length, 0);
  }
});

test("runTransition: late progress cannot revert completed (caller 'from' narrowing + table)", async () => {
  const s = makeStore([{ orderId: "A", status: "completed" }]);
  const r = await runTransition(s, { orderId: "A", to: "printing", actor: "d", set: { pagesPrinted: 1 } });
  assert.equal(r.ok, false);
  assert.equal(s.orders.get("A").status, "completed");
});

test("runTransition: from-narrowing and unknown order", async () => {
  const s = makeStore([{ orderId: "A", status: "paid" }]);
  assert.equal((await runTransition(s, { orderId: "A", to: "cancelled", from: ["queued"], actor: "x" })).code, "invalid_transition");
  assert.equal((await runTransition(s, { orderId: "NOPE", to: "cancelled", actor: "x" })).code, "not_found");
});

test("runTransition: idempotent no-op never re-applies set", async () => {
  const s = makeStore([{ orderId: "A", status: "cancelled" }]);
  const r = await runTransition(s, { orderId: "A", to: "cancelled", actor: "x", set: { failureReason: "again" } });
  assert.deepEqual([r.ok, r.noop], [true, true]);
  assert.equal(s.orders.get("A").failureReason, undefined);
});

test("runTransition: losing the race returns stale instead of overwriting", async () => {
  const s = makeStore([{ orderId: "A", status: "queued", pin: "1111" }], { raceOnce: true });
  const r = await runTransition(s, { orderId: "A", to: "printing", actor: "d" });
  assert.equal(r.ok, false);
  assert.equal(r.code, "stale");
  assert.equal(s.orders.get("A").status, "cancelled");
});

test("P0-3: refunded/cancelled orders cannot be pushed back to a live state", async () => {
  for (const st of ["cancelled", "refund_pending", "refunded"]) {
    for (const to of ["paid", "pin_accepted", "queued", "processing", "printing"]) {
      assert.equal(isValidTransition(st, to), false, `${st}->${to}`);
    }
  }
  assert.equal(mirrorJobStatus("cancelled"), "cancelled");
  assert.equal(mirrorJobStatus("refunded"), "refunded");
  assert.equal(mirrorJobStatus("refund_pending"), "refund_pending");
  assert.equal(mirrorJobStatus("requires_manual_review"), "failed");
});

test("P1-1: customer ref is a non-secret derivation of the token", () => {
  const sha = (v) => createHash("sha256").update(v).digest("hex");
  const token = "0123456789abcdef0123456789abcdef";
  const ref = customerRefFor(token, "PB-1", sha);
  assert.match(ref, /^C-[0-9a-f]{12}$/);
  assert.ok(!ref.includes(token.slice(0, 8)));
  assert.equal(customerRefFor(token, "PB-2", sha), ref); // stable per token (groups a customer's jobs)
  assert.equal(customerRefFor(null, "PB-1", sha), "PB-1");
  const src = read("src/lib/server/orders.ts");
  assert.ok(!/customerRef:\s*o\.token/.test(src), "orders.ts must not copy the token into print_jobs.customer_ref");
});

test("P1-6 sweep policy: expired paid, stuck printing, unstarted; never completed, never reprint", () => {
  const base = { orderId: "A", updatedAt: new Date(T0.getTime() - min(1)), expiresAt: new Date(T0.getTime() + min(60)), pin: "1234" };
  const at = (o) => decideSweep({ ...base, ...o }, T0);
  assert.equal(at({ status: "paid" }).action, "none");
  assert.deepEqual(
    [at({ status: "paid", expiresAt: new Date(T0.getTime() - 1) }).action, at({ status: "paid", expiresAt: new Date(T0.getTime() - 1) }).to],
    ["transition", "requires_manual_review"],
  );
  assert.equal(at({ status: "queued", updatedAt: new Date(T0.getTime() - min(30)) }).to, "requires_manual_review");
  assert.equal(at({ status: "queued", updatedAt: new Date(T0.getTime() - min(5)) }).action, "none");
  const pr = at({ status: "printing", updatedAt: new Date(T0.getTime() - min(45)), cupsJobId: "C-1" });
  assert.equal(pr.to, "requires_manual_review");
  assert.equal(pr.flagAttempts, true);
  assert.equal(at({ status: "completed" }).action, "release_pin");
  assert.equal(at({ status: "completed", pin: null }).action, "none");
  // opt-in refund policy only for provably-unstarted orders
  const unstarted = decideSweep({ ...base, status: "queued", updatedAt: new Date(T0.getTime() - min(30)), cupsJobId: null, pagesPrinted: 0 }, T0, {
    unstartedLeaseMs: min(15), processingLeaseMs: min(30), printingLeaseMs: min(30), uncollectedTo: "refund_pending", maxPerRun: 10,
  });
  assert.equal(unstarted.to, "refund_pending");
  const started = decideSweep({ ...base, status: "queued", updatedAt: new Date(T0.getTime() - min(30)), cupsJobId: "C-9" }, T0, {
    unstartedLeaseMs: min(15), processingLeaseMs: min(30), printingLeaseMs: min(30), uncollectedTo: "refund_pending", maxPerRun: 10,
  });
  assert.equal(started.to, "requires_manual_review");
  for (const st of ORDER_STATUSES) {
    const d = at({ status: st, updatedAt: new Date(T0.getTime() - min(9999)), expiresAt: new Date(T0.getTime() - min(9999)) });
    assert.ok(d.action !== "transition" || d.to !== "completed");
  }
});

test("runSweep: transitions, flags attempts first, releases PIN, idempotent re-run", async () => {
  const old = new Date(T0.getTime() - min(60));
  const s = makeStore([
    { orderId: "PAID", status: "paid", pin: "1111", updatedAt: old, expiresAt: old, refundStatus: "NOT_REQUIRED" },
    { orderId: "PRN", status: "printing", pin: "2222", updatedAt: old, expiresAt: new Date(T0.getTime() + min(60)), cupsJobId: "C-1" },
    { orderId: "FRESH", status: "printing", pin: "3333", updatedAt: new Date(T0.getTime() - min(1)), expiresAt: new Date(T0.getTime() + min(60)) },
    { orderId: "DONE", status: "completed", pin: "4444" },
  ]);
  const r1 = await runSweep(s, { now: T0 });
  assert.deepEqual(r1.transitioned.map((t) => [t.orderId, t.to]).sort(), [["PAID", "requires_manual_review"], ["PRN", "requires_manual_review"]]);
  assert.deepEqual(r1.pinsReleased, ["DONE"]);
  assert.equal(s.orders.get("PAID").pin, null);
  assert.equal(s.orders.get("PAID").refundStatus, "REFUND_REQUIRES_REVIEW");
  assert.equal(s.orders.get("FRESH").status, "printing");
  assert.deepEqual(s.flagged.map((f) => f[0]), ["PRN"]);
  const r2 = await runSweep(s, { now: T0 });
  assert.equal(r2.transitioned.length, 0);
  assert.equal(r2.pinsReleased.length, 0);
});

test("P0-5: attempt must be PROVABLY unstarted; canon fallback needs paper and no pause", () => {
  assert.equal(attemptProvablyUnstarted({ status: "queued", cupsJobId: null, pagesConfirmed: 0 }), true);
  assert.equal(attemptProvablyUnstarted({ status: "printing", cupsJobId: null, pagesConfirmed: 0 }), false);
  assert.equal(attemptProvablyUnstarted({ status: "queued", cupsJobId: "PRINTBAR_KYOCERA-38", pagesConfirmed: 0 }), false);
  assert.equal(attemptProvablyUnstarted({ status: "queued", cupsJobId: null, pagesConfirmed: 1 }), false);
  assert.equal(attemptProvablyUnstarted({ status: "completed", cupsJobId: null, pagesConfirmed: 0 }), false);
  assert.equal(attemptProvablyUnstarted({ status: "manual_review", cupsJobId: null, pagesConfirmed: 0 }), false);
  const ok = { isActive: true, canonReady: true, canonPaper: 40, maintenanceMode: false };
  assert.equal(canonFallbackBlocker(ok, []), null);
  assert.equal(canonFallbackBlocker({ ...ok, canonPaper: 0 }, []), "canon_out_of_paper");
  assert.equal(canonFallbackBlocker({ ...ok, canonReady: false }, []), "canon_not_ready");
  assert.equal(canonFallbackBlocker({ ...ok, maintenanceMode: true }, []), "maintenance_mode");
  assert.equal(canonFallbackBlocker(ok, [{ enabled: true, paused: true }]), "canon_paused_or_disabled");
  assert.equal(canonFallbackBlocker(null, []), "device_not_found");
});

test("P2-4: sheets use the pricing formula (duplex halves, N-up divides)", () => {
  assert.equal(sheetsForPages(10, 1, "single"), 10);
  assert.equal(sheetsForPages(10, 1, "double"), 5);
  assert.equal(sheetsForPages(11, 1, "double"), 6);
  assert.equal(sheetsForPages(10, 2, "double"), 3);
  assert.equal(sheetsForPages(0, 1, "single"), 0);
  assert.equal(sheetsForPages(-3, 1, "single"), 0);
});

test("thermal: strict validation and alert rule", () => {
  const good = { cpuTempC: 61.234, fanState: "on", controlMode: "auto", lastTransitionAt: "2026-12-12T09:00:00Z", lastTransitionReason: "temp_high", activeJob: false, fault: null, telemetryAt: "2026-12-12T10:00:00Z" };
  assert.equal(parseThermal(good).cpuTempC, 61.2);
  assert.equal(parseThermal({ ...good, cpuTempC: null }).cpuTempC, null);
  for (const bad of [
    { ...good, cpuTempC: 400 }, { ...good, cpuTempC: "61" }, { ...good, fanState: "spinning" }, { ...good, controlMode: "manual" },
    { ...good, activeJob: "yes" }, { ...good, telemetryAt: "yesterday" }, { ...good, fault: 5 }, { ...good, lastTransitionAt: 1 }, null, [], "x",
  ]) assert.equal(parseThermal(bad), null);
  assert.equal(thermalNeedsAlert(parseThermal(good)).alert, false);
  assert.equal(thermalNeedsAlert(parseThermal({ ...good, cpuTempC: 75 })).alert, true);
  assert.equal(thermalNeedsAlert(parseThermal({ ...good, fault: "fan_stalled" })).alert, true);
  assert.equal(thermalNeedsAlert(parseThermal({ ...good, cpuTempC: 74.9 })).alert, false);
});

test("holdsPin matches the unique index set", () => {
  for (const s of ORDER_STATUSES) assert.equal(holdsPin(s), ACTIVE_PIN_STATUSES.includes(s));
});

/* ── source assertions (wiring) ── */

test("[source] device route: every order write goes through the locked, status-guarded transition", () => {
  const src = read("src/app/api/device/jobs/[orderId]/route.ts");
  assert.ok(!/\.update\(orders\)\s*\.set\(\{\s*status/.test(src), "no direct status UPDATE on orders");
  assert.ok((src.match(/lockOrder\(tx/g) ?? []).length >= 8, "each action locks the order row inside its transaction");
  assert.ok(src.includes("attemptProvablyUnstarted"));
  assert.ok(src.includes("canonBlocker"));
  assert.ok(src.includes("SETTLED_ORDER_STATES"));
  assert.ok(src.includes("deductPaperForAttempt"));
  assert.ok(!src.includes("async function deductPaper("));
});

test("[source] paper deduction is atomic and once per attempt", () => {
  const src = read("src/lib/server/paper-deduct.ts");
  assert.ok(src.includes("greatest(0,"));
  assert.ok(src.includes("onConflictDoNothing"));
  assert.ok(src.includes("paper:${d.attemptId}"));
  assert.ok(src.includes("eq(printers.kioskId, d.deviceId)"));
});

test("[source] agent routes bind the authenticated device (P1-3)", () => {
  for (const f of ["src/app/api/agent/commands/route.ts", "src/app/api/agent/commands/[id]/route.ts", "src/app/api/agent/heartbeat/route.ts", "src/app/api/agent/jobs/[id]/route.ts"]) {
    const src = read(f);
    assert.ok(src.includes("authenticateAgent"), f);
    assert.ok(!src.includes("agentAuth("), `${f} still uses the identity-less agentAuth`);
  }
  assert.ok(read("src/app/api/agent/commands/route.ts").includes("kioskMatches(a.deviceId, kioskId)"));
  assert.ok(read("src/app/api/agent/commands/[id]/route.ts").includes("eq(deviceCommands.kioskId, a.deviceId)"));
  assert.ok(read("src/app/api/agent/heartbeat/route.ts").includes("kioskMatches(au.deviceId, b.kioskId)"));
  assert.ok(read("src/app/api/agent/jobs/[id]/route.ts").includes("job.kioskId !== au.deviceId"));
});

test("[source] admin cancel/refund write the orders ledger (P0-3)", () => {
  const j = read("src/lib/jobs.ts");
  assert.ok(j.includes('to: "cancelled"') && j.includes("ADMIN_CANCELLABLE_STATUSES"));
  const r = read("src/lib/refunds.ts");
  assert.ok(r.includes('to: "refund_pending"') && r.includes("refundTransactions"));
  const o = read("src/lib/server/orders.ts");
  assert.ok(o.includes("setWhere"), "sync must not revert admin-set terminal mirror states");
  assert.ok(!o.includes('kioskId: "PB-K01"'));
});

test("[source] file download is gated by order status", () => {
  const src = read("src/app/api/device/jobs/[orderId]/files/[docId]/route.ts");
  assert.ok(src.includes("fallback_printing") && src.includes("not in a printable state"));
});

test("[source] client ip uses the trusted-proxy aware helper", () => {
  assert.ok(read("src/lib/server/kiosk-identity.ts").includes("clientIpFromHeaders(req.headers)"));
});
