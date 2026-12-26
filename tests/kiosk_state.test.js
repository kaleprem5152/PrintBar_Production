// Kiosk state machine (src/components/kiosk/state.ts): real module, no mocks.
import test from "node:test";
import assert from "node:assert/strict";
import {
  ALL_SCREENS, IDLE_ELIGIBLE_SCREENS, actionsFor, applyConnectivity, classifyOrder, enterAction, escapeAction,
  hasLiveJob, initialState, persistableOrderId, reduce, shouldPollOrder,
} from "../src/components/kiosk/state.ts";
import { IDLE_SCREENS_FOR_TEST } from "../src/components/kiosk/idle.ts";

const order = (over = {}) => ({
  orderId: "PB-1", status: "pin_accepted", docs: [{ name: "a.pdf", pages: 3, selected: 3 }], totalPages: 3, pagesPerCopy: 3, copies: 1,
  colorMode: "bw", paperSize: "A4", sides: "single", amount: 6, pagesPrinted: 0, pagesRemaining: 3, progress: 0, currentDocument: "a.pdf", failureReason: null, ...over,
});
const run = (s, ...evs) => evs.reduce(reduce, s);
const typePin = (s, pin) => [...pin].reduce((a, d) => reduce(a, { type: "INPUT_DIGIT", digit: d }), s);
const toPin = (s = initialState()) => reduce(s, { type: "START" });
const submit = (pin = "1234") => reduce(typePin(toPin(), pin), { type: "SUBMIT_PIN" });
const verified = (o = order()) => {
  const s = submit();
  return reduce(s, { type: "VERIFY_RESULT", gen: s.gen, seq: s.seq, result: { kind: "ok", order: o } });
};

test("welcome -> pin -> verifying -> summary", () => {
  let s = initialState();
  assert.equal(s.screen, "welcome");
  s = toPin(s);
  assert.equal(s.screen, "pin");
  s = typePin(s, "1234");
  assert.equal(s.pin, "1234");
  s = reduce(s, { type: "SUBMIT_PIN" });
  assert.equal(s.screen, "verifying");
  assert.equal(s.pin, "", "PIN buffer is cleared at submit");
  assert.equal(s.verifyPin, "1234");
  s = reduce(s, { type: "VERIFY_RESULT", gen: s.gen, seq: s.seq, result: { kind: "ok", order: order() } });
  assert.equal(s.screen, "summary");
  assert.equal(s.verifyPin, "", "in-flight PIN dropped after the result");
  assert.equal(s.pin, "");
});

test("Continue is disabled until a full 4-digit PIN; submit with fewer digits does nothing", () => {
  let s = typePin(toPin(), "123");
  assert.equal(actionsFor(s).find((a) => a.id === "continue").disabled, true);
  assert.equal(reduce(s, { type: "SUBMIT_PIN" }), s);
  assert.equal(enterAction(s), null);
  s = typePin(s, "4");
  assert.equal(actionsFor(s).find((a) => a.id === "continue").disabled, false);
});

test("Back and Escape never re-submit PIN verification or a print", () => {
  let s = typePin(toPin(), "1234");
  s = reduce(s, { type: "BACK" });
  assert.equal(s.screen, "welcome");
  assert.equal(s.pending, null);
  assert.equal(s.pin, "");
  // no event except SUBMIT_PIN ever reaches `verifying`
  for (const ev of [{ type: "BACK" }, { type: "CONTINUE" }, { type: "RETRY" }, { type: "START" }, { type: "GO_HOME" }]) {
    assert.notEqual(reduce(initialState(), ev).screen, "verifying");
  }
  // while verifying: Back/Home/Esc do nothing
  const v = submit();
  for (const ev of [{ type: "BACK" }, { type: "GO_HOME" }, { type: "START" }, { type: "CONTINUE" }, { type: "INPUT_DIGIT", digit: "5" }]) assert.equal(reduce(v, ev), v);
  assert.equal(escapeAction(v), null);
});

test("double Enter does not send two verify requests (second submit is a no-op)", () => {
  const s = typePin(toPin(), "1234");
  const a = reduce(s, { type: "SUBMIT_PIN" });
  const b = reduce(a, { type: "SUBMIT_PIN" });
  assert.equal(b, a);
  assert.equal(a.seq, s.seq + 1);
});

test("each HTTP outcome of verify-pin maps to its own state (no lumping)", () => {
  const res = (result) => {
    const s = submit();
    return reduce(s, { type: "VERIFY_RESULT", gen: s.gen, seq: s.seq, result });
  };
  assert.equal(res({ kind: "invalid" }).pinNotice, "invalid");
  assert.equal(res({ kind: "locked" }).pinNotice, "locked");
  assert.equal(res({ kind: "expired" }).screen, "failed");
  assert.equal(res({ kind: "expired" }).reason, "expired_pin");
  const used = res({ kind: "used" });
  assert.equal(used.screen, "not_found", "409 is not a wrong PIN");
  assert.equal(used.attempts, 0);
  assert.equal(res({ kind: "error" }).pinNotice, "unavailable");
  const net = res({ kind: "network" });
  assert.equal(net.screen, "network_unavailable");
  assert.equal(net.pending, null, "no stuck 'checking' state after a network error");
});

test("locked PIN state blocks digits and Continue", () => {
  const s = submit();
  const l = reduce(s, { type: "VERIFY_RESULT", gen: s.gen, seq: s.seq, result: { kind: "locked" } });
  assert.equal(reduce(l, { type: "INPUT_DIGIT", digit: "1" }), l);
  assert.equal(actionsFor(l).find((a) => a.id === "continue").disabled, true);
});

test("three wrong PINs show the failed screen; Try again restarts entry", () => {
  let s = toPin();
  for (let i = 0; i < 3; i++) {
    s = reduce(typePin(s, "1111"), { type: "SUBMIT_PIN" });
    s = reduce(s, { type: "VERIFY_RESULT", gen: s.gen, seq: s.seq, result: { kind: "invalid" } });
  }
  assert.equal(s.screen, "failed");
  assert.equal(s.reason, "invalid_pin");
  s = reduce(s, { type: "RETRY" });
  assert.equal(s.screen, "pin");
  assert.equal(s.attempts, 0);
});

test("late or stale results are dropped (generation and sequence guards)", () => {
  const s = submit();
  const reset = reduce(s, { type: "IDLE_RESET" }); // verifying is not idle-eligible -> unchanged
  assert.equal(reset, s);
  const home = reduce(s, { type: "RESET" });
  assert.equal(home.screen, "welcome");
  assert.equal(home.verifyPin, "");
  const late = reduce(home, { type: "VERIFY_RESULT", gen: s.gen, seq: s.seq, result: { kind: "ok", order: order() } });
  assert.equal(late, home, "a verify answer from before the reset cannot bring the old order back");
  const wrongSeq = reduce(s, { type: "VERIFY_RESULT", gen: s.gen, seq: s.seq + 5, result: { kind: "ok", order: order() } });
  assert.equal(wrongSeq, s);
  const lateOrder = reduce(home, { type: "ORDER_UPDATE", gen: s.gen, order: order({ status: "printing" }) });
  assert.equal(lateOrder.order, null);
});

test("order status mapping covers every order_status value", () => {
  const expect = {
    pin_accepted: "preparing", queued: "preparing", claimed: "preparing", processing: "preparing", fallback_pending: "preparing",
    printing: "printing", fallback_printing: "printing", completed: "completed", failed: "failed",
    requires_manual_review: "staff", refund_pending: "staff", refunded: "staff", cancelled: "staff",
    created: "unknown", pending_payment: "unknown", payment_pending: "unknown", payment_failed: "unknown", paid: "waiting", weird: "unknown",
  };
  for (const [st, c] of Object.entries(expect)) assert.equal(classifyOrder(st), c, st);
});

test("job updates drive screens; progress comes only from the API order", () => {
  let s = verified();
  assert.equal(s.screen, "summary");
  s = reduce(s, { type: "ORDER_UPDATE", gen: s.gen, order: order({ status: "printing", progress: 40, pagesPrinted: 12 }) });
  assert.equal(s.screen, "printing");
  assert.equal(s.order.progress, 40);
  s = reduce(s, { type: "ORDER_UPDATE", gen: s.gen, order: order({ status: "printing", progress: 70 }) });
  assert.equal(s.order.progress, 70);
  const done = reduce(s, { type: "ORDER_UPDATE", gen: s.gen, order: order({ status: "completed", progress: 100 }) });
  assert.equal(done.screen, "completed");
  const staff = reduce(s, { type: "ORDER_UPDATE", gen: s.gen, order: order({ status: "requires_manual_review" }) });
  assert.equal(staff.screen, "manual_assistance");
  assert.equal(staff.reason, "needs_staff");
  const unknown = reduce(s, { type: "ORDER_UPDATE", gen: s.gen, order: order({ status: "something_new" }) });
  assert.equal(unknown.screen, "manual_assistance");
  const jam = reduce(s, { type: "ORDER_UPDATE", gen: s.gen, order: order({ status: "failed", failureReason: "paper_jam" }) });
  assert.equal(jam.screen, "printer_unavailable");
  assert.equal(jam.reason, "paper_jam");
  const failed = reduce(s, { type: "ORDER_UPDATE", gen: s.gen, order: order({ status: "failed", failureReason: "error" }) });
  assert.equal(failed.screen, "failed");
  // an update for a different order is ignored
  assert.equal(reduce(s, { type: "ORDER_UPDATE", gen: s.gen, order: order({ orderId: "OTHER", status: "completed" }) }), s);
});

test("poll 404 -> order not found (no hang on 0%)", () => {
  let s = verified();
  s = reduce(s, { type: "ORDER_UPDATE", gen: s.gen, order: order({ status: "printing" }) });
  s = reduce(s, { type: "ORDER_GONE", gen: s.gen });
  assert.equal(s.screen, "not_found");
  assert.equal(s.order, null);
});

test("a correct PIN starts nothing: only the print button does", () => {
  const s = verified(order({ status: "paid" }));
  assert.deepEqual([s.screen, s.pending, shouldPollOrder(s), hasLiveJob(s)], ["summary", null, false, false]);
  assert.equal(enterAction(s).label, "Continue to print");
  assert.equal(reduce(s, { type: "GO_HOME" }).screen, "welcome", "nothing is printing, so leaving needs no question");
  assert.equal(reduce(s, { type: "IDLE_RESET" }).order, null);
  const c = reduce(s, { type: "CONTINUE" });
  assert.deepEqual([c.screen, c.pending], ["print_confirm", "start"]);
  assert.equal(reduce(c, { type: "START_RESULT", gen: c.gen, seq: c.seq, result: { kind: "ok", order: order() } }).screen, "preparing");
  assert.equal(reduce(initialState(), { type: "RESUME_ORDER", gen: 0, order: order({ status: "paid" }) }).screen, "welcome", "after a reload the PIN is entered again");
});

test("a printer that recovers before the print was started goes back to the summary and prints nothing by itself", () => {
  let s = reduce(verified(order({ status: "paid" })), { type: "PRINTER", state: "paper_out" });
  assert.equal(s.screen, "printer_unavailable");
  s = reduce(s, { type: "RETRY" });
  s = reduce(s, { type: "STATUS_RESULT", gen: s.gen, seq: s.seq, result: { kind: "status", printer: "ready" } });
  assert.deepEqual([s.screen, s.pending], ["summary", null]);
});

test("summary -> Continue -> print_confirm -> preparing; start is requested exactly once", () => {
  let s = verified();
  s = reduce(s, { type: "CONTINUE" });
  assert.equal(s.screen, "print_confirm");
  assert.equal(s.pending, "start");
  assert.equal(reduce(s, { type: "CONTINUE" }), s);
  const ok = reduce(s, { type: "START_RESULT", gen: s.gen, seq: s.seq, result: { kind: "ok", order: order({ status: "queued" }) } });
  assert.equal(ok.screen, "preparing");
  const printer = reduce(s, { type: "START_RESULT", gen: s.gen, seq: s.seq, result: { kind: "printer", state: "paper_out" } });
  assert.equal(printer.screen, "printer_unavailable");
  assert.ok(printer.order, "the paid job is kept while the printer is down");
  const gone = reduce(s, { type: "START_RESULT", gen: s.gen, seq: s.seq, result: { kind: "not_found" } });
  assert.equal(gone.screen, "not_found");
});

test("printer recovery with a saved job re-checks via the idempotent start call, never auto-resets it", () => {
  let s = verified();
  s = reduce(reduce(s, { type: "CONTINUE" }), { type: "START_RESULT", gen: s.gen, seq: s.seq + 1, result: { kind: "printer", state: "offline" } });
  assert.equal(s.screen, "printer_unavailable");
  s = reduce(s, { type: "PRINTER", state: "ready" });
  assert.equal(s.screen, "printer_unavailable", "job screens do not vanish by themselves");
  s = reduce(s, { type: "RETRY" });
  assert.equal(s.pending, "retry");
  s = reduce(s, { type: "STATUS_RESULT", gen: s.gen, seq: s.seq, result: { kind: "status", printer: "ready" } });
  assert.equal(s.screen, "print_confirm");
  assert.equal(s.pending, "start");
});

test("network loss: idle screens go to network_unavailable, live jobs keep their screen", () => {
  const idle = reduce(initialState(), { type: "ONLINE", online: false });
  assert.equal(idle.screen, "network_unavailable");
  const back = reduce(idle, { type: "ONLINE", online: true });
  assert.equal(back.screen, "welcome");

  let p = typePin(toPin(), "12");
  p = reduce(p, { type: "ONLINE", online: false });
  assert.equal(p.screen, "network_unavailable");
  assert.equal(p.pin, "", "typed digits are dropped when the screen is left");
  p = reduce(p, { type: "ONLINE", online: true });
  assert.equal(p.screen, "pin");
  assert.equal(p.pin, "");

  let j = verified();
  j = reduce(j, { type: "ORDER_UPDATE", gen: j.gen, order: order({ status: "printing", progress: 30 }) });
  const off = reduce(j, { type: "ONLINE", online: false });
  assert.equal(off.screen, "printing", "network loss must not hide a running job");
  assert.equal(off.order.progress, 30);
});

test("printer fault at welcome shows printer_unavailable and recovers when ready", () => {
  let s = reduce(initialState(), { type: "PRINTER", state: "paper_jam" });
  assert.equal(s.screen, "printer_unavailable");
  assert.equal(s.reason, "paper_jam");
  s = reduce(s, { type: "PRINTER", state: "ready" });
  assert.equal(s.screen, "welcome");
});

test("leaving a live job asks first; leaving never cancels (state only), and clears customer data", () => {
  let s = verified();
  assert.equal(hasLiveJob(s), true);
  s = reduce(s, { type: "GO_HOME" });
  assert.equal(s.modal, "leave");
  assert.equal(s.screen, "summary");
  assert.deepEqual(actionsFor(s).map((a) => a.id), ["cancel", "confirm"]);
  assert.equal(reduce(s, { type: "DISMISS_MODAL" }).modal, null);
  assert.equal(escapeAction(s).event.type, "DISMISS_MODAL");
  const left = reduce(s, { type: "CONFIRM_MODAL" });
  assert.equal(left.screen, "welcome");
  assert.equal(left.order, null);
  assert.equal(left.pin, "");
  assert.equal(left.verifyPin, "");
  assert.equal(left.gen, s.gen + 1);
  // no live job: Home is immediate
  assert.equal(reduce(typePin(toPin(), "1"), { type: "GO_HOME" }).screen, "welcome");
});

test("idle: reset clears everything on eligible screens, never on verify/confirm/preparing/printing", () => {
  const typed = typePin(toPin(), "12");
  const r = reduce(typed, { type: "IDLE_RESET" });
  assert.equal(r.screen, "welcome");
  assert.equal(r.pin, "");
  assert.equal(r.attempts, 0);
  const sum = reduce(verified(), { type: "IDLE_RESET" });
  assert.equal(sum.order, null);
  assert.equal(sum.pending, null);

  let j = verified();
  j = reduce(j, { type: "ORDER_UPDATE", gen: j.gen, order: order({ status: "printing" }) });
  assert.equal(reduce(j, { type: "IDLE_RESET" }), j);
  assert.equal(reduce(j, { type: "IDLE_WARN" }), j);
  const prep = reduce(verified(), { type: "CONTINUE" });
  assert.equal(reduce(prep, { type: "IDLE_RESET" }), prep);
  assert.equal(reduce(submit(), { type: "IDLE_RESET" }).screen, "verifying");

  const warned = reduce(typed, { type: "IDLE_WARN" });
  assert.equal(warned.idleWarning, true);
  assert.equal(reduce(warned, { type: "ACTIVITY" }).idleWarning, false);
  assert.deepEqual([...IDLE_ELIGIBLE_SCREENS].sort(), [...IDLE_SCREENS_FOR_TEST].sort(), "state.ts and idle.ts agree on idle screens");
});

test("reset keeps connectivity facts but a reset while offline still shows network_unavailable", () => {
  let s = reduce(initialState(), { type: "ONLINE", online: false });
  s = reduce(s, { type: "RESET" });
  assert.equal(s.screen, "network_unavailable");
  assert.equal(s.online, false);
});

test("reload recovery resumes only a live job at the welcome screen, and persists nothing else", () => {
  const r = reduce(initialState(), { type: "RESUME_ORDER", gen: 0, order: order({ status: "printing", progress: 55 }) });
  assert.equal(r.screen, "printing");
  assert.equal(r.order.progress, 55);
  assert.equal(persistableOrderId(r), "PB-1");
  assert.equal(persistableOrderId(initialState()), null);
  assert.equal(persistableOrderId(typePin(toPin(), "1234")), null, "PIN digits are never persisted");
  assert.equal(reduce(toPin(), { type: "RESUME_ORDER", gen: 0, order: order() }).screen, "pin");
  assert.equal(shouldPollOrder(r), true);
});

test("dead-button invariant: every enabled action in every screen changes state (or has an effect)", () => {
  const o = order();
  const base = { order: o };
  const states = [
    { screen: "welcome" }, { screen: "scan" }, { screen: "pin", pin: "1234" }, { screen: "summary", ...base },
    { screen: "preparing", ...base }, { screen: "printing", ...base }, { screen: "completed", ...base },
    { screen: "failed", reason: "print_failed", ...base }, { screen: "failed", reason: "invalid_pin" }, { screen: "failed", reason: "expired_pin" },
    { screen: "printer_unavailable", reason: "paper_out", printer: "paper_out", ...base },
    { screen: "network_unavailable", reason: "network", online: false },
    { screen: "not_found", reason: "order_not_found" }, { screen: "manual_assistance", reason: "needs_staff", ...base },
  ];
  assert.ok(new Set(states.map((x) => x.screen)).size >= 10);
  for (const patch of states) {
    const st = { ...initialState(), ...patch };
    const acts = actionsFor(st);
    assert.ok(acts.length > 0, `${patch.screen} has actions`);
    for (const a of acts.filter((x) => !x.disabled)) {
      const next = reduce(st, a.event);
      assert.notDeepEqual(next, st, `${patch.screen}/${a.id} "${a.label}" must do something`);
    }
  }
  // modal buttons too
  const m = { ...verified(), modal: "leave" };
  for (const a of actionsFor(m)) assert.notDeepEqual(reduce(m, a.event), m);
});

test("every screen id is reachable and has an action set", () => {
  assert.equal(new Set(ALL_SCREENS).size, ALL_SCREENS.length);
  for (const screen of ALL_SCREENS) assert.ok(Array.isArray(actionsFor({ ...initialState(), screen, order: order() })));
});

test("applyConnectivity is idempotent", () => {
  const s = reduce(initialState(), { type: "ONLINE", online: false });
  assert.deepEqual(applyConnectivity(s), s);
});
