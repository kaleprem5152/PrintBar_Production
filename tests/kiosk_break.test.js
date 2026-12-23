// The break on the printing screen: its place in the state machine, and the page-catching simulation.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { actionsFor, enterAction, escapeAction, initialState, reduce, shouldPollOrder } from "../src/components/kiosk/state.ts";
import { countNewer, shouldReload } from "../src/components/kiosk/update.ts";
import { FIELD_W, STACK_FULL, TRAY_W, advance, aim, newField } from "../src/components/kiosk/pageCatch.ts";

const order = (status) => ({
  orderId: "PB-1", status, docs: [{ name: "a.pdf", pages: 3, selected: 3 }], totalPages: 3, pagesPerCopy: 3, copies: 1, colorMode: "bw",
  paperSize: "A4", sides: "single", amount: 6, pagesPrinted: 0, pagesRemaining: 3, progress: 0, currentDocument: "a.pdf", failureReason: null,
});
const at = (screen, status) => ({ ...initialState(), screen, order: order(status) });
const update = (s, status) => reduce(s, { type: "ORDER_UPDATE", gen: s.gen, order: order(status) });
const open = (s) => reduce(s, { type: "OPEN_BREAK" });

test("the break opens only while the job is preparing or printing, and Back returns", () => {
  for (const [screen, status] of [["preparing", "queued"], ["printing", "printing"]]) {
    const s = at(screen, status);
    const button = actionsFor(s).find((a) => a.id === "break");
    const b = reduce(s, button.event);
    assert.equal(b.onBreak, true);
    assert.equal(b.screen, screen, "the job keeps its own screen underneath");
    assert.deepEqual(reduce(b, escapeAction(b).event), s);
  }
  for (const screen of ["welcome", "pin", "print_confirm", "completed", "failed"]) assert.equal(open(at(screen, "printing")).onBreak, false);
});

test("the break also opens from the summary, so a one-page print does not finish first", () => {
  const s = at("summary", "claimed");
  assert.equal(enterAction(s).id, "continue");
  const b = open(s);
  assert.deepEqual([b.screen, b.onBreak], ["preparing", true]);
  assert.ok(shouldPollOrder(b));
  const done = update(b, "completed");
  assert.deepEqual([done.screen, done.onBreak], ["completed", true]);
});

test("the kiosk loads a new deploy by itself, but only when nobody is using it", () => {
  let n = 0;
  for (const seen of ["new", "new", "old", "new", "new", "new"]) n = countNewer(n, "old", seen);
  assert.equal(shouldReload(n, "welcome", 60_000), false, "both servers may answer during a deploy");
  n = countNewer(n, "old", "new");
  assert.equal(shouldReload(n, "welcome", 60_000), true);
  assert.equal(shouldReload(n, "welcome", 1_000), false);
  for (const screen of ["pin", "summary", "printing", "completed"]) assert.equal(shouldReload(n, screen, 60_000), false);
  assert.equal(countNewer(0, null, "new"), 0);
  assert.equal(countNewer(0, "old", null), 0);
});

test("the break follows the job from preparing to printing to ready", () => {
  let s = open(at("preparing", "queued"));
  s = update(s, "printing");
  assert.deepEqual([s.screen, s.onBreak], ["printing", true]);
  s = update(s, "completed");
  assert.deepEqual([s.screen, s.onBreak], ["completed", true]);
  assert.equal(enterAction(s), null, "Enter during the break must not end the session");
  s = reduce(s, { type: "CLOSE_BREAK" });
  assert.equal(enterAction(s).event.type, "RESET");
});

test("a failed job or a reset ends the break at once", () => {
  const s = open(at("printing", "printing"));
  const failed = update(s, "failed");
  assert.deepEqual([failed.screen, failed.onBreak], ["failed", false]);
  assert.equal(update(s, "requires_manual_review").onBreak, false);
  assert.equal(reduce(s, { type: "RESET" }).onBreak, false);
});

test("the customer never sees the word game", () => {
  const shown = [open(at("printing", "printing")), at("printing", "printing")].flatMap(actionsFor).map((a) => a.label).join(" ");
  const jsx = readFileSync(new URL("../src/components/kiosk/BreakScreen.tsx", import.meta.url), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
  assert.doesNotMatch(shown + jsx, /\bgame\b/i);
});

/** Small repeatable random numbers. */
const random = (seed) => () => {
  seed = (seed * 1664525 + 1013904223) % 4294967296;
  return seed / 4294967296;
};
function play(seconds, steer, seed = 7, fps = 60) {
  const f = newField();
  const rnd = random(seed);
  const events = [];
  for (let i = 0; i < seconds * fps; i++) {
    steer(f);
    for (const e of advance(f, 1 / fps, 0, true, rnd)) events.push(e);
  }
  return { f, events, of: (t) => events.filter((e) => e.type === t) };
}
/** Goes for the lowest page still in reach and ignores crumpled ones. */
const chase = (f) => {
  const next = f.items.filter((i) => i.kind !== "ball" && !i.missed).sort((a, b) => b.y - a.y)[0];
  if (next) aim(f, next.x);
};

test("every page can be caught, at every pace", () => {
  for (const seed of [1, 2, 3, 4, 5]) {
    const { f, of } = play(120, chase, seed);
    assert.equal(of("miss").length, 0);
    assert.ok(of("catch").length > 100);
    assert.ok(f.pace > 0.9);
    assert.ok(of("stack").length > 5);
    assert.ok(f.stack < STACK_FULL);
  }
});

test("missing pages costs nothing but the run, and it stays gentle", () => {
  const { f, of } = play(60, (x) => aim(x, x.lastPageX > FIELD_W / 2 ? 0 : FIELD_W));
  assert.ok(of("miss").length > 20);
  assert.equal(f.count, of("catch").reduce((n, e) => n + e.points, 0) - of("bump").reduce((n, e) => n + e.lost, 0));
  assert.ok(f.pace < 0.2);
});

test("a crumpled page takes at most three off and never goes below zero", () => {
  const f = newField();
  const drop = () => f.items.push({ id: 99, kind: "ball", look: 0, x0: f.tray, x: f.tray, y: 440, vy: 400, angle: 0, age: 1, phase: 0, sway: 0, spin: 1, missed: false });
  const fall = () => Array.from({ length: 30 }, () => advance(f, 1 / 60, 0, false)).flat();
  f.count = 9;
  f.stack = 8;
  drop();
  assert.deepEqual(fall().map((e) => [e.type, e.lost]), [["bump", 3]]);
  assert.deepEqual([f.count, f.stack], [6, 5]);
  f.count = 0;
  f.stack = 0;
  drop();
  fall();
  assert.deepEqual([f.count, f.stack], [0, 0]);
});

test("a slow kiosk drops no pages through the tray", () => {
  const { of } = play(60, chase, 3, 12);
  assert.equal(of("miss").length, 0);
});

test("the tray stays on the screen and ignores bad positions", () => {
  const f = newField();
  for (const x of [-500, 5000, NaN]) {
    aim(f, x);
    for (let i = 0; i < 60; i++) advance(f, 1 / 60, 0, false);
    assert.ok(f.tray >= TRAY_W / 2 && f.tray <= FIELD_W - TRAY_W / 2);
  }
  for (let i = 0; i < 120; i++) advance(f, 1 / 60, -1, false);
  assert.ok(f.tray < 200, "holding the left key reaches the edge");
});
