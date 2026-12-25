import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { confirmedPercent, guessPrintMs, paceOf, stepPercent, targetPercent } from "../src/lib/print-progress.ts";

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
  assert.ok(seen.at(-1) >= 80 && seen.at(-1) <= 95);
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

test("pages counted when sent do not push the bar ahead of the paper", () => {
  // CUPS reports 2 of 2 within the first second of a 13 s print.
  const seen = play(13_000, (t) => job({ printingForMs: t, pagesPrinted: 2, expectedPrintMs: 13_000 }));
  assert.ok(seen[1000 / TICK] < 10, `after 1 s: ${seen[1000 / TICK]}`);
  assert.ok(seen.at(-1) > 75 && seen.at(-1) < 91, `when the paper is out: ${seen.at(-1)}`);
});

test("a late print keeps creeping instead of parking", () => {
  const at = (s) => targetPercent(job({ expectedPrintMs: 10_000, printingForMs: s * 1000 }));
  assert.equal(at(10), 90);
  for (let s = 11; s < 25; s++) assert.ok(at(s) - at(s - 1) > 0.1, `moves at ${s} s`);
  assert.ok(at(600) <= 99);
});

test("the pace follows the quicker real prints, and ignores late confirmations and too few prints", () => {
  const took = (tookMs) => ({ totalPages: 2, pagesPerSheet: 1, colorMode: "bw", tookMs }); // guess: 9.6 s
  assert.equal(paceOf([took(19_200), took(19_200)]), 1);
  assert.equal(paceOf([took(19_200), took(19_200), took(900_000)]), 2);
  assert.equal(paceOf([9_600, 9_600, 25_000, 25_000, 25_000].map(took)), 1); // most were confirmed late
  assert.equal(paceOf([took(500_000), took(500_000), took(900_000)]), 4);
  assert.equal(guessPrintMs({ totalPages: 4, pagesPerSheet: 2, colorMode: "color" }), 16_000);
});
