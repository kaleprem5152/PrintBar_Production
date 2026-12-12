// G4: admin API additions (fan commands, kiosk thermal, manual-review counts, pricing wording).
// Pure logic is imported for real; route wiring is asserted on source text (routes need a DB + "@/" aliases).
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import "./helpers/ts-resolve.mjs";

const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");
const { parseFanOverride } = await import("../src/lib/fan-command.ts");

test("fan_override accepts on/off with 60..1800 whole seconds and emits the agent's payload keys", () => {
  assert.deepEqual(parseFanOverride({ state: "on", seconds: 60 }), { ok: true, payload: { state: "on", seconds: 60 } });
  assert.deepEqual(parseFanOverride({ state: "off", seconds: 1800 }), { ok: true, payload: { state: "off", seconds: 1800 } });
  assert.deepEqual(parseFanOverride({ state: "on", seconds: "300" }), { ok: true, payload: { state: "on", seconds: 300 } });
});

test("fan_override rejects bad state, missing/permanent/out-of-range/non-integer durations", () => {
  const bad = [
    { state: "auto", seconds: 300 }, { state: "ON", seconds: 300 }, { state: undefined, seconds: 300 },
    { state: "on" }, { state: "on", seconds: 59 }, { state: "on", seconds: 1801 },
    { state: "on", seconds: 0 }, { state: "on", seconds: -5 }, { state: "on", seconds: 90.5 },
    { state: "on", seconds: Infinity }, { state: "on", seconds: NaN }, { state: "on", seconds: null },
    { state: "on", seconds: "forever" }, { state: "on", seconds: true },
  ];
  for (const b of bad) assert.equal(parseFanOverride(b).ok, false, JSON.stringify(b));
});

test("kiosk POST wires fan commands: kiosks.control, validated payload, confirm for off, audit with payload", () => {
  const src = read("src/app/api/admin/kiosks/[id]/route.ts");
  assert.match(src, /export const POST = route<\{ id: string \}>\("kiosks\.control"/);
  assert.match(src, /"fan_override", "fan_auto"/);
  assert.match(src, /parseFanOverride\(\{ state: b\.state, seconds: b\.seconds \}\)/);
  assert.match(src, /state === "off" && b\.confirm !== true/);
  assert.match(src, /"kiosk\.command"[^;]*payload/);
  const labels = read("src/lib/commands.ts");
  assert.match(labels, /fan_override:/);
  assert.match(labels, /fan_auto:/);
});

test("fan payload keys match the Pi agent consumer", () => {
  const agent = read("raspberry-pi-agent/agent.py");
  assert.match(agent, /payload\.get\("seconds"\)/);
  assert.match(agent, /payload\.get\("state"/);
});

test("kiosk detail GET returns thermal from devices.thermal", () => {
  const src = read("src/app/api/admin/kiosks/[id]/route.ts");
  assert.match(src, /select\(\{ thermal: devices\.thermal \}\)/);
  assert.match(src, /kiosk: \{ \.\.\.kv, thermal: dev\?\.thermal \?\? null \}/);
});

test("jobs list supports manualReview=1 and reports a manual_review count", () => {
  const src = read("src/app/api/admin/jobs/route.ts");
  assert.match(src, /sp\.get\("manualReview"\) === "1"/);
  assert.match(src, /eq\(printJobs\.errorCode, "manual_review"\)/);
  assert.match(src, /statusCounts: \{ \.\.\.Object\.fromEntries\(counts\.map\(\(c\) => \[c\.status, c\.n\]\)\), manual_review: manualN \}/);
});

test("overview returns a real manualReviewCount", () => {
  const src = read("src/app/api/admin/overview/route.ts");
  assert.match(src, /eq\(printJobs\.errorCode, "manual_review"\)/);
  assert.match(src, /failedNeedingAction: failedJobsNeedingAction,\s*manualReviewCount,/);
});

test("pricing API wording says per sheet, not per page", () => {
  const src = read("src/app/api/admin/pricing/route.ts");
  assert.match(src, /per sheet`/);
  assert.match(src, /at least ₹0\.01 per sheet/);
  assert.doesNotMatch(src, /Prices must be at least ₹0\.01 per page/);
  assert.doesNotMatch(src, /Colour \$\{inr\(color\)\} per page/);
});
