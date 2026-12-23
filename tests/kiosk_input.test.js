// Kiosk input layer, idle policy, viewport constants, API mappers, verify-pin limiter.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  PIN_LENGTH, keyEventToInput, parseExternalKeyName, pinAppend, pinBackspace, pinIsComplete, shouldBlockKey, shouldPreventDefaultForInput,
} from "../src/components/kiosk/input.ts";
import { COMPLETED_RETURN_S, IDLE_RESET_MS, IDLE_WARN_MS, idleDecision, secondsUntilReset } from "../src/components/kiosk/idle.ts";
import { KH, KW, MIN_FONT_PX, computeFitScale, stageSize } from "../src/components/kiosk/viewport.ts";
import { formatPaise, mapPricingResponse, mapStartResponse, mapStatusResponse, mapVerifyResponse } from "../src/components/kiosk/api.ts";
import { DEVICE_FREE_FAILURES, createSlidingLimiter, deviceLockRemainingSec, isReplayOfAcceptedPin } from "../src/app/api/kiosk/verify-pin/limiter.ts";

test("PIN buffer accepts only 4 digits", () => {
  let p = "";
  for (const c of "12a3 4-5") p = pinAppend(p, c);
  assert.equal(p, "1234");
  assert.equal(PIN_LENGTH, 4);
  assert.equal(pinIsComplete(p), true);
  assert.equal(pinIsComplete("123"), false);
  assert.equal(pinIsComplete("12a4"), false);
  assert.equal(pinAppend("12", "٣"), "12", "non-ASCII digits rejected");
  assert.equal(pinBackspace("123"), "12");
  assert.equal(pinBackspace(""), "");
});

test("keyboard events map to kiosk inputs", () => {
  assert.deepEqual(keyEventToInput({ key: "7" }), { kind: "digit", digit: "7" });
  assert.deepEqual(keyEventToInput({ key: "End", code: "Numpad1" }), { kind: "digit", digit: "1" }, "numpad with NumLock off");
  assert.deepEqual(keyEventToInput({ key: "Backspace" }), { kind: "backspace" });
  assert.deepEqual(keyEventToInput({ key: "Delete" }), { kind: "clear" });
  assert.deepEqual(keyEventToInput({ key: "Enter" }), { kind: "enter" });
  assert.deepEqual(keyEventToInput({ key: "Enter", code: "NumpadEnter" }), { kind: "enter" });
  assert.deepEqual(keyEventToInput({ key: "Escape" }), { kind: "escape" });
  assert.deepEqual(keyEventToInput({ key: "ArrowLeft", code: "ArrowLeft" }), { kind: "nav", dir: "prev" });
  assert.deepEqual(keyEventToInput({ key: "ArrowDown", code: "ArrowDown" }), { kind: "nav", dir: "next" });
  assert.equal(keyEventToInput({ key: "a" }), null);
  assert.equal(keyEventToInput({ key: "5", ctrlKey: true }), null, "Ctrl+5 is not a digit");
  assert.equal(keyEventToInput({ key: "Tab" }), null);
});

test("external keypad / GPIO names map to the same inputs", () => {
  assert.deepEqual(parseExternalKeyName("9"), { kind: "digit", digit: "9" });
  assert.deepEqual(parseExternalKeyName("OK"), { kind: "enter" });
  assert.deepEqual(parseExternalKeyName("cancel"), { kind: "escape" });
  assert.deepEqual(parseExternalKeyName("clear"), { kind: "clear" });
  assert.equal(parseExternalKeyName("rm -rf"), null);
  assert.equal(parseExternalKeyName(42), null);
});

test("browser shortcuts are blocked; plain keys are not", () => {
  for (const k of [
    { key: "ArrowLeft", altKey: true }, { key: "ArrowRight", altKey: true }, { key: "+", ctrlKey: true }, { key: "-", ctrlKey: true },
    { key: "=", ctrlKey: true }, { key: "0", ctrlKey: true }, { key: "r", ctrlKey: true }, { key: "F5" }, { key: "F11" }, { key: "F12" },
    { key: "BrowserBack" }, { key: "BrowserForward" }, { key: "ContextMenu" }, { key: "p", metaKey: true },
  ]) assert.equal(shouldBlockKey(k), true, JSON.stringify(k));
  for (const k of [{ key: "1" }, { key: "Enter" }, { key: "Tab" }, { key: "Escape" }, { key: "Backspace" }, { key: "ArrowLeft" }]) assert.equal(shouldBlockKey(k), false, JSON.stringify(k));
});

test("Enter on a focused button is left to the button (no double submit)", () => {
  assert.equal(shouldPreventDefaultForInput({ kind: "enter" }, { tagName: "BUTTON" }), false);
  assert.equal(shouldPreventDefaultForInput({ kind: "enter" }, { tagName: "DIV" }), true);
  assert.equal(shouldPreventDefaultForInput({ kind: "digit", digit: "1" }, { tagName: "BUTTON" }), true);
});

test("idle policy: eligible screens warn then reset; job screens never", () => {
  assert.equal(idleDecision("pin", 1000), "none");
  assert.equal(idleDecision("pin", IDLE_WARN_MS), "warn");
  assert.equal(idleDecision("pin", IDLE_RESET_MS), "reset");
  assert.equal(idleDecision("summary", IDLE_RESET_MS + 5000), "reset");
  for (const s of ["welcome", "verifying", "print_confirm", "preparing", "printing", "completed", "network_unavailable"]) {
    assert.equal(idleDecision(s, 10 * 60_000), "none", s);
  }
  assert.equal(idleDecision("manual_assistance", IDLE_WARN_MS), "none");
  assert.equal(idleDecision("manual_assistance", IDLE_RESET_MS), "reset");
  assert.equal(secondsUntilReset(IDLE_WARN_MS), (IDLE_RESET_MS - IDLE_WARN_MS) / 1000);
  assert.equal(secondsUntilReset(IDLE_RESET_MS * 2), 0);
  assert.ok(IDLE_WARN_MS < IDLE_RESET_MS && COMPLETED_RETURN_S > 0);
});

test("viewport constants: fixed 1280x800, no overflow at any size", () => {
  assert.equal(KW, 1280);
  assert.equal(KH, 800);
  assert.ok(MIN_FONT_PX >= 22);
  assert.equal(computeFitScale(1280, 800), 1);
  assert.equal(computeFitScale(640, 800), 0.5);
  assert.equal(computeFitScale(2560, 800), 1, "limited by height");
  assert.equal(computeFitScale(0, 0), 1);
  assert.equal(computeFitScale(NaN, 800), 1);
  for (const [w, h] of [[1280, 800], [1024, 600], [1920, 1080], [800, 1280], [1366, 768]]) {
    const { width, height } = stageSize(computeFitScale(w, h));
    assert.ok(width <= w && height <= h, `${w}x${h} -> ${width}x${height}`);
  }
});

test("no text below the 22px minimum in kiosk screens", () => {
  const src = readFileSync(new URL("../src/components/kiosk/screens.tsx", import.meta.url), "utf8");
  const sizes = [...src.matchAll(/text-\[(\d+)px\]/g)].map((m) => Number(m[1]));
  assert.ok(sizes.length > 20);
  assert.ok(Math.min(...sizes) >= MIN_FONT_PX, `smallest text is ${Math.min(...sizes)}px`);
});

test("verify-pin HTTP statuses map individually", () => {
  const o = { orderId: "PB-1", status: "pin_accepted" };
  assert.equal(mapVerifyResponse(200, o).kind, "ok");
  assert.equal(mapVerifyResponse(200, { pin: "x" }).kind, "error");
  assert.equal(mapVerifyResponse(400, {}).kind, "invalid");
  assert.equal(mapVerifyResponse(404, {}).kind, "invalid");
  assert.equal(mapVerifyResponse(409, {}).kind, "used");
  assert.equal(mapVerifyResponse(410, {}).kind, "expired");
  assert.equal(mapVerifyResponse(423, {}).kind, "locked");
  assert.equal(mapVerifyResponse(429, {}).kind, "locked");
  assert.equal(mapVerifyResponse(500, null).kind, "error");
  assert.equal(mapVerifyResponse(503, null).kind, "error");
  assert.equal(mapStartResponse(409, { error: "paper_out" }).kind, "printer");
  assert.equal(mapStartResponse(409, { error: "not_ready" }).kind, "not_ready");
  assert.equal(mapStartResponse(404, {}).kind, "not_found");
  assert.equal(mapStartResponse(502, {}).kind, "network");
  assert.deepEqual(mapStatusResponse(200, { state: "ready" }), { kind: "status", printer: "ready" });
  assert.equal(mapStatusResponse(200, { state: "bogus" }).kind, "network");
  assert.equal(mapStatusResponse(401, {}).kind, "network");
});

test("limiter: failures only, sliding window, bounded memory", () => {
  const l = createSlidingLimiter(3, 1000, 5);
  assert.equal(l.check("a", 0).allowed, true);
  for (let i = 0; i < 3; i++) l.record("a", i);
  const blocked = l.check("a", 10);
  assert.equal(blocked.allowed, false);
  assert.ok(blocked.retryAfterSec >= 1);
  assert.equal(l.check("b", 10).allowed, true, "other keys unaffected");
  assert.equal(l.check("a", 1500).allowed, true, "window slides");
  for (let i = 0; i < 50; i++) l.record("k" + i, 2000);
  assert.ok(l.size() <= 5, "map does not grow without bound");
});

test("per-terminal lockout escalates and is not resettable by the client", () => {
  const now = 1_000_000;
  assert.equal(deviceLockRemainingSec(DEVICE_FREE_FAILURES - 1, now, now), 0);
  assert.equal(deviceLockRemainingSec(DEVICE_FREE_FAILURES, now, now), 30);
  assert.equal(deviceLockRemainingSec(DEVICE_FREE_FAILURES + 1, now, now), 60);
  assert.equal(deviceLockRemainingSec(DEVICE_FREE_FAILURES + 2, now, now), 120);
  assert.equal(deviceLockRemainingSec(DEVICE_FREE_FAILURES + 30, now, now), 900, "capped at 15 minutes");
  assert.equal(deviceLockRemainingSec(DEVICE_FREE_FAILURES, now - 31_000, now), 0, "lock expires");
  assert.equal(deviceLockRemainingSec(NaN, now, now), 0);
});

test("lost-response replay only for the same device, in-pipeline, recent", () => {
  const now = Date.now();
  const o = { status: "pin_accepted", deviceId: "dev-1", updatedAt: new Date(now - 10_000) };
  assert.equal(isReplayOfAcceptedPin(o, "dev-1", now), true);
  assert.equal(isReplayOfAcceptedPin(o, "dev-2", now), false);
  assert.equal(isReplayOfAcceptedPin({ ...o, updatedAt: new Date(now - 10 * 60_000) }, "dev-1", now), false);
  assert.equal(isReplayOfAcceptedPin({ ...o, status: "paid" }, "dev-1", now), false);
  assert.equal(isReplayOfAcceptedPin({ ...o, status: "completed" }, "dev-1", now), false);
});

test("verify-pin route wiring (source assertions): DB lockout, hop-aware IP, no PIN logging", () => {
  const src = readFileSync(new URL("../src/app/api/kiosk/verify-pin/route.ts", import.meta.url), "utf8");
  assert.match(src, /reservationLockSec/); // device lock (deviceLockRemainingSec inside limiter.ts), slot reserved before lookup
  assert.match(src, /clientIpFromHeaders\(req\.headers\)/);
  assert.doesNotMatch(src, /x-forwarded-for/i, "no spoofable leftmost XFF parsing");
  assert.doesNotMatch(src, /console\.(log|info|warn|error)/, "route must not log");
  assert.doesNotMatch(src, /details:\s*\{[^}]*pin\b[^}]*\}/, "PIN never goes into audit details");
  const enter = readFileSync(new URL("../src/app/kiosk/enter/route.ts", import.meta.url), "utf8");
  assert.match(enter, /clientIpFromHeaders/);
});

test("welcome prices come from /api/public/pricing; failures show no price; nothing hard-coded", () => {
  assert.deepEqual(mapPricingResponse(200, { version: 3, currency: "INR", bwPaise: 250, colorPaise: 1000, extra: 1 }), { bwPaise: 250, colorPaise: 1000 });
  assert.equal(mapPricingResponse(500, { bwPaise: 200, colorPaise: 800 }), null);
  assert.equal(mapPricingResponse(200, null), null);
  assert.equal(mapPricingResponse(200, { bwPaise: "200", colorPaise: 800 }), null);
  assert.equal(mapPricingResponse(200, { bwPaise: -1, colorPaise: 800 }), null);
  assert.equal(mapPricingResponse(200, { bwPaise: 1.5, colorPaise: 800 }), null);
  assert.equal(formatPaise(200), "₹2");
  assert.equal(formatPaise(250), "₹2.50");
  const screens = readFileSync(new URL("../src/components/kiosk/screens.tsx", import.meta.url), "utf8");
  assert.doesNotMatch(screens, /₹\s?\d|Rs\s?\d/, "no literal prices in kiosk screens");
  assert.match(screens, /\{prices && \(/, "price line is rendered only when prices loaded");
});

test("PIN screen has an on-screen keypad wired to the state machine", () => {
  const screens = readFileSync(new URL("../src/components/kiosk/screens.tsx", import.meta.url), "utf8");
  const app = readFileSync(new URL("../src/components/kiosk/KioskApp.tsx", import.meta.url), "utf8");
  assert.match(screens, /\["1", "2", "3", "4", "5", "6", "7", "8", "9"\]\.map\(digitKey\)/);
  assert.match(screens, /digitKey\("0"\)/);
  for (const e of ["onKey=.*INPUT_DIGIT", "onBackspace=.*INPUT_BACKSPACE", "onClear=.*INPUT_CLEAR"]) assert.match(app, new RegExp(e));
});

test("every action of every state is placed on its screen", () => {
  const screens = readFileSync(new URL("../src/components/kiosk/screens.tsx", import.meta.url), "utf8");
  const part = (name) => screens.slice(screens.indexOf(`export function ${name}(`)).split("\nexport function ")[0];
  for (const [name, needles] of [
    ["WelcomeScreen", ['id="continue"', 'id="scan"']],
    ["ScanScreen", ["<BackPill", 'id="continue"']],
    ["PinScreen", ["<BackPill", 'id="continue"']],
    ["SummaryScreen", ['id="continue"', 'id="home"']],
    ["PreparingScreen", ["<ActionRow"]],
    ["PrintingScreen", ['id="home"']],
    ["CompletedScreen", ['id="home"', "<RatingCard"]],
    ["ProblemScreen", ["<ActionRow"]],
    ["LeaveModal", ['id="cancel"', 'id="confirm"']],
  ]) for (const n of needles) assert.ok(part(name).includes(n), `${name} must render ${n}`);
});
