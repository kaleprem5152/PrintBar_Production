// Admin console UI logic: freshness, paper confidence, status chips, thermal extraction, manual-review counting.
import test from "node:test";
import assert from "node:assert/strict";
import {
  classifyFreshness, formatAge, paperConfidence, paperState, paperPercent, deriveStatusChips, jobStatusLabel,
  extractThermal, countManualReview, isManualReviewJob, canDo, nextSort, sumStatuses, LIVE_JOB_STATUSES,
  buildTodos, failureText, hourRange, auditText, buildFanOverrideBody, resolveManualReview, manualReviewTabLabel, FAN_OVERRIDE_MINUTES,
} from "../src/components/admin/logic.ts";

test("fan override body: seconds from minutes, confirm only for off, invalid rejected", () => {
  assert.deepEqual(buildFanOverrideBody("on", 5), { command: "fan_override", state: "on", seconds: 300 });
  assert.deepEqual(buildFanOverrideBody("off", 30), { command: "fan_override", state: "off", seconds: 1800, confirm: true });
  assert.equal(buildFanOverrideBody("on", 0), null);
  assert.equal(buildFanOverrideBody("on", 31), null);
  assert.equal(buildFanOverrideBody("on", 1.5), null);
  assert.equal(buildFanOverrideBody("auto", 5), null);
  for (const m of FAN_OVERRIDE_MINUTES) assert.ok(buildFanOverrideBody("on", m).seconds >= 60 && buildFanOverrideBody("on", m).seconds <= 1800);
});

test("manual review: server KPI preferred, fallback to latest-orders count only when absent", () => {
  const orders = [{ status: "requires_manual_review" }, { status: "completed" }];
  assert.deepEqual(resolveManualReview({ manualReviewCount: 7 }, orders), { count: 7, exact: true });
  assert.deepEqual(resolveManualReview({ manualReviewCount: 0 }, orders), { count: 0, exact: true });
  assert.deepEqual(resolveManualReview({}, orders), { count: 1, exact: false });
  assert.deepEqual(resolveManualReview(undefined, null), { count: null, exact: false });
  assert.equal(manualReviewTabLabel({ manual_review: 3 }), "Needs checking (3)");
  assert.equal(manualReviewTabLabel({}), "Needs checking");
  assert.equal(manualReviewTabLabel(null), "Needs checking");
});

test("status chips ignore the overlapping manual_review count", () => {
  const chips = deriveStatusChips({ failed: 4, completed: 6, manual_review: 2 });
  assert.equal(chips[0].count, 10);
  assert.ok(!chips.some((c) => c.value === "manual_review"));
});

const NOW = Date.parse("2026-12-11T10:00:00Z");

test("freshness: current, stale, unavailable are decided against the reference clock", () => {
  assert.equal(classifyFreshness("2026-12-11T09:59:30Z", NOW).state, "current");
  assert.equal(classifyFreshness("2026-12-11T09:58:00Z", NOW).state, "stale"); // 120s > 90s
  assert.equal(classifyFreshness(null, NOW).state, "unavailable");
  assert.equal(classifyFreshness("not a date", NOW).state, "unavailable");
  assert.equal(classifyFreshness("2026-12-11T10:00:30Z", NOW).ageMs, 0); // future timestamps never go negative
  assert.equal(classifyFreshness("2026-12-11T09:58:00Z", NOW, 300_000).state, "current"); // custom window
});

test("formatAge is human readable and honest about missing data", () => {
  assert.equal(formatAge(null), "never");
  assert.equal(formatAge(3_000), "just now");
  assert.equal(formatAge(45_000), "45 sec ago");
  assert.equal(formatAge(5 * 60_000), "5 min ago");
  assert.equal(formatAge(3 * 3600_000), "3 hours ago");
  assert.equal(formatAge(5 * 86400_000), "5 days ago");
});

test("paper confidence labels map the stored source and never claim measurement without telemetry", () => {
  assert.equal(paperConfidence("telemetry", 100).label, "Measured");
  assert.equal(paperConfidence("estimated", 100).label, "Estimated");
  assert.equal(paperConfidence("manual", 100).label, "Manual entry");
  assert.equal(paperConfidence("telemetry", null).label, "Unavailable");
  assert.equal(paperConfidence("weird", 10).kind, "estimated");
  assert.equal(paperConfidence(undefined, 10).kind, "estimated");
});

test("paper state follows the server alert rule (<=10% of capacity is low, 0 is out)", () => {
  assert.equal(paperState(null, 250), "unavailable");
  assert.equal(paperState(0, 250), "out");
  assert.equal(paperState(25, 250), "low");
  assert.equal(paperState(26, 250), "ok");
  assert.equal(paperState(5, 0), "low"); // missing capacity falls back to 250
  assert.equal(paperPercent(125, 250), 50);
  assert.equal(paperPercent(999, 250), 100);
  assert.equal(paperPercent(null, 250), null);
});

test("status chips are derived from the keys the API returned, including unlabelled ones", () => {
  const chips = deriveStatusChips({ completed: 5, failed: 2, created: 1, claimed: 1, weird_state: 3, queued: 0 });
  assert.deepEqual(chips[0], { value: "", label: "All", count: 12 });
  const values = chips.map((c) => c.value);
  assert.ok(values.includes("claimed") && values.includes("created") && values.includes("weird_state"));
  assert.ok(!values.includes("queued"), "zero-count statuses are not shown as chips");
  assert.equal(values[1], "failed", "failures sort first");
  assert.equal(jobStatusLabel("weird_state"), "Weird state");
  assert.equal(deriveStatusChips(null).length, 1);
});

test("live job statuses include the values the order mirror really writes", () => {
  assert.ok(LIVE_JOB_STATUSES.includes("created") && LIVE_JOB_STATUSES.includes("claimed"));
  assert.equal(sumStatuses({ created: 2, claimed: 1, completed: 9 }, LIVE_JOB_STATUSES), 3);
});

test("thermal telemetry is only shown when the API provides it", () => {
  assert.equal(extractThermal({ id: "K1", piTempC: 60 }), null);
  assert.equal(extractThermal(null), null);
  assert.equal(extractThermal({ thermal: {} }), null);
  const t = extractThermal({ thermal: { cpuTempC: 61.5, fanState: "on", controlMode: "auto", lastTransitionAt: "2026-12-11T09:00:00Z", lastTransitionReason: "temp>=60", activeJob: true, fault: null, telemetryAt: "2026-12-11T09:59:00Z" } });
  assert.equal(t.activeJob, true, "boolean activeJob from the agent contract is preserved");
  assert.equal(extractThermal({ thermal: { activeJob: false, fanState: "off" } }).activeJob, false);
  assert.equal(t.fanState, "on");
  assert.equal(t.cpuTempC, 61.5);
  assert.equal(t.fault, null);
  assert.equal(extractThermal({ config: { thermal: { fanState: "off" } } }).fanState, "off");
  assert.equal(extractThermal({ thermal: { cpuTempC: "hot" } }), null, "non-numeric temperature is ignored, not coerced");
  const c = extractThermal({ thermal: { cpuTempC: 50, cabinetTempC: 31.2, tempSource: "cabinet_ds18b20", fanState: "on" } });
  assert.equal(c.cabinetTempC, 31.2);
  assert.equal(c.cpuTempC, 50);
  assert.equal(c.tempSource, "cabinet_ds18b20");
  assert.equal(t.cabinetTempC, null, "older agents report no cabinet temperature");
});

test("manual review is counted only from requires_manual_review orders", () => {
  assert.equal(countManualReview([{ status: "completed" }, { status: "requires_manual_review" }, { status: "failed" }]), 1);
  assert.equal(countManualReview(null), 0);
});

test("manual-review jobs are recognised from the print_jobs mirror", () => {
  assert.equal(isManualReviewJob({ status: "failed", errorCode: "manual_review" }), true);
  assert.equal(isManualReviewJob({ status: "failed", errorCode: "print_error" }), false);
  assert.equal(isManualReviewJob({ status: "completed", errorCode: "manual_review" }), false);
  assert.equal(isManualReviewJob(null), false);
});

test("canDo and nextSort", () => {
  assert.equal(canDo(["jobs.view"], "jobs.view"), true);
  assert.equal(canDo(["jobs.view"], "refunds.manage"), false);
  assert.equal(canDo(null, "jobs.view"), false);
  assert.deepEqual(nextSort({ key: "created", dir: "desc" }, "created"), { key: "created", dir: "asc" });
  assert.deepEqual(nextSort({ key: "created", dir: "asc" }, "created"), { key: "created", dir: "desc" });
  assert.deepEqual(nextSort({ key: "created", dir: "asc" }, "amount"), { key: "amount", dir: "desc" });
});

const todoKiosk = (over = {}, printer = {}) => ({
  id: "PB-K01", name: "Food court", enabled: true, online: true, lastHeartbeat: new Date(NOW).toISOString(),
  printers: [{ id: "P1", name: "Kyocera", live: "online", paperRemaining: 200, paperCapacity: 250, errorMessage: null, ...printer }], ...over,
});
const todos = (d = {}) => buildTodos({ kiosks: [todoKiosk()], alerts: [], failed: 0, review: 0, nowMs: NOW, perms: ["printers.view", "kiosks.view", "jobs.view"], ...d });

test("what to do now: nothing to do when all is well", () => assert.deepEqual(todos(), []));

test("what to do now: one line per problem, urgent first, alerts that repeat a live problem are dropped", () => {
  const list = todos({
    kiosks: [todoKiosk({}, { paperRemaining: 0 })], failed: 3, review: 1,
    alerts: [{ id: 5, type: "paper_out", severity: "critical", title: "No paper", printerId: "P1", kioskId: "PB-K01" }],
  });
  assert.deepEqual(list.map((t) => t.id), ["paper-P1", "review", "failed"]);
  assert.match(list[2].title, /^2 orders did not print/); // the one to check is not counted twice
});

test("what to do now: an unconnected kiosk hides its stale printer and paper values", () => {
  const list = todos({ kiosks: [todoKiosk({ online: false }, { live: "error", paperRemaining: 0 })] });
  assert.deepEqual(list.map((t) => t.id), ["kiosk-PB-K01"]);
});

test("what to do now: orders are only listed for people who can open them", () => {
  assert.deepEqual(todos({ failed: 2, review: 1, perms: [] }), []);
});

test("hours and activity codes read as plain words", () => {
  assert.equal(hourRange(13), "1 pm to 2 pm");
  assert.equal(auditText("pricing.publish"), "Changed prices");
  assert.equal(auditText("printer.do_thing"), "Printer do thing");
});

test("failure reasons: known codes are explained, a printer's own message is kept", () => {
  assert.equal(failureText("manual_review: not printed (Tray was empty (checked).)"), "Tray was empty (checked).");
  assert.equal(failureText("expired_unpaid"), "The customer did not pay in time.");
  assert.equal(failureText("Paper jam in tray 1"), "Paper jam in tray 1");
});
