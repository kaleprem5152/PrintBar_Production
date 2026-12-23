import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { confirmedPercent, stepPercent, targetPercent } from "../src/lib/print-progress.ts";

const TICK = 200;
const job = (p = {}) => ({ orderId: "PB-1", status: "printing", pagesPrinted: 0, totalPages: 2, pagesPerSheet: 1, colorMode: "bw", printingForMs: 0, ...p });

/** Plays server updates `at(ms)` through the animation, one poll per second. */
function play(ms, at, shown = 0) {
  const seen = [shown];
  let j = at(0);
  for (let t = 0; t < ms; t += TICK) {
    if (t % 1000 === 0) j = at(t);
    shown = stepPercent(shown, j, TICK);
    seen.push(shown);
  }
  return seen;
}
const biggestStep = (v) => Math.max(...v.slice(1).map((x, i) => x - v[i]));

test("a printer that reports nothing until the end still gives a smooth 0 to 100", () => {
  const seen = play(20_000, (t) => (t < 12_000 ? job({ printingForMs: t }) : job({ status: "completed", pagesPrinted: 2, printingForMs: t })));
  assert.equal(seen.at(-1), 100);
  assert.ok(biggestStep(seen) <= 9.01, `largest step ${biggestStep(seen)}`);
  assert.ok(seen[Math.floor(6000 / TICK)] > 20, "moves while the printer is silent");
  for (let i = 1; i < seen.length; i++) assert.ok(seen[i] >= seen[i - 1], "never goes backwards");
});

test("one page reported out of two does not jump, and stays below the next page", () => {
  const seen = play(60_000, (t) => job({ printingForMs: t, pagesPrinted: t < 8000 ? 0 : 1 }));
  assert.ok(biggestStep(seen) <= 6.01);
  assert.ok(seen.at(-1) >= 50 && seen.at(-1) <= 95);
});

test("never reaches 100 before the server says completed", () => {
  assert.ok(targetPercent(job({ printingForMs: 3_600_000 })) < 100);
  assert.ok(targetPercent(job({ pagesPrinted: 2, printingForMs: 3_600_000 })) < 100);
  assert.equal(confirmedPercent(job({ status: "completed" })), 100);
});

test("reported pages limit the estimate on long jobs", () => {
  assert.ok(targetPercent(job({ totalPages: 30, pagesPrinted: 3, printingForMs: 600_000 })) <= 13.01);
});

test("a stopped job shows only what was confirmed; no estimate before printing starts", () => {
  assert.equal(stepPercent(70, job({ status: "failed", pagesPrinted: 1, printingForMs: 60_000 }), TICK), 50);
  assert.equal(stepPercent(0, job({ status: "queued", printingForMs: null }), TICK), 0);
});

test("wiring: server sends its own clock; both screens hold the printing view until the bar is full", () => {
  const src = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");
  assert.match(src("src/lib/server/orders.ts"), /printingForMs:/);
  assert.match(src("src/components/kiosk/KioskApp.tsx"), /usePrintProgress\(state\.order\)[\s\S]*\(filling \|\| state\.onBreak\) \? "printing"/);
  assert.match(src("src/components/print/OrderView.tsx"), /usePrintProgress\(/);
});
