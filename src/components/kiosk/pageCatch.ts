/**
 * "Catch the pages": the short break a customer can take while the job prints. Pure simulation (no DOM,
 * no imports) so node tests can run it; BreakScreen.tsx draws it.
 *
 * Meant to be calm: there is no losing and no time limit. Pages leave the print bar at the top and are caught
 * in a tray. Colour pages count three. Crumpled ones should be left to fall: catching one knocks a few pages
 * off the tray. It slowly gets faster, and eases off again after misses.
 */

export const FIELD_W = 1280;
/** Height of the field below the print bar. */
export const FIELD_H = 604;
export const TRAY_W = 230;
/** Top of the empty tray floor. */
export const TRAY_Y = FIELD_H - 66;
/** Visible thickness of one sheet lying in the tray. */
export const SHEET_H = 5;
/** A full stack is clipped together and leaves the tray. */
export const STACK_FULL = 12;
export const PAGE_H = 122;

const EDGE = 130;
const TRAY_MIN = TRAY_W / 2 + 16;
const CATCH_HALF = TRAY_W / 2 + 22;
const BALL_CATCH_HALF = TRAY_W / 2 - 12;
const KEY_SPEED = 1250;
/** Farthest sideways distance between two pages in a row, so the next one is always reachable. */
const MAX_JUMP = 560;
const MAX_STEP_S = 1 / 60;

export type Kind = "page" | "color" | "ball";
export type Item = {
  id: number;
  kind: Kind;
  /** Which picture to draw for this page. */
  look: number;
  x0: number;
  x: number;
  y: number;
  vy: number;
  angle: number;
  age: number;
  phase: number;
  sway: number;
  spin: number;
  missed: boolean;
};

export type CatchEvent =
  | { type: "catch"; x: number; y: number; kind: "page" | "color"; look: number; angle: number; points: number; run: number }
  | { type: "stack"; x: number; y: number }
  | { type: "bump"; x: number; y: number; lost: number }
  | { type: "miss" };

export type Field = {
  time: number;
  tray: number;
  target: number;
  items: Item[];
  /** Pages caught, as shown to the customer. */
  count: number;
  /** Sheets lying in the tray now. */
  stack: number;
  /** Catches in a row. */
  run: number;
  /** 0 (gentle) to 1 (lively). */
  pace: number;
  nextIn: number;
  spawned: number;
  lastPageX: number;
  /** Where the crumpled page just before this one falls, if there was one. */
  ballX: number | null;
  nextId: number;
};

export function newField(): Field {
  const mid = FIELD_W / 2;
  return { time: 0, tray: mid, target: mid, items: [], count: 0, stack: 0, run: 0, pace: 0, nextIn: 0, spawned: 0, lastPageX: mid, ballX: null, nextId: 1 };
}

const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));

/** Sends the tray to a finger or mouse position. */
export function aim(f: Field, x: number): void {
  if (Number.isFinite(x)) f.target = clamp(x, TRAY_MIN, FIELD_W - TRAY_MIN);
}

/** Height at which a page lands: the top of the stack. */
export function catchLine(f: Field): number {
  return TRAY_Y - f.stack * SHEET_H;
}

function spawn(f: Field, rnd: () => number): void {
  const n = f.spawned++;
  // The first pages are plain, so everyone learns the idea before anything else appears.
  const roll = rnd();
  const kind: Kind = n >= 6 && roll < 0.12 + 0.12 * f.pace ? "ball" : n >= 3 && roll > 0.84 ? "color" : "page";
  const span = FIELD_W - 2 * EDGE;
  let x: number;
  if (n === 0) x = FIELD_W / 2 + (rnd() < 0.5 ? -170 : 170);
  else if (kind === "ball") {
    // Never on top of the page before it, so avoiding it does not cost that page.
    x = EDGE + rnd() * span;
    if (Math.abs(x - f.lastPageX) < 280) x = f.lastPageX + (f.lastPageX > FIELD_W / 2 ? -280 : 280);
    f.ballX = x;
  } else {
    x = clamp(f.lastPageX + (rnd() * 2 - 1) * MAX_JUMP, EDGE, FIELD_W - EDGE);
    // Not right behind a crumpled one either: catching this page must not mean waiting under that.
    if (f.ballX !== null && Math.abs(x - f.ballX) < 260) x = f.ballX + (f.ballX > FIELD_W / 2 ? -260 : 260);
    f.ballX = null;
    f.lastPageX = x;
  }
  const speed = 215 + 210 * f.pace;
  f.items.push({
    id: f.nextId++,
    kind,
    look: Math.floor(rnd() * 3),
    x0: x,
    x,
    y: -PAGE_H * 0.6,
    vy: kind === "ball" ? speed * 1.12 : speed * (0.94 + rnd() * 0.12),
    angle: 0,
    age: 0,
    phase: rnd() * Math.PI * 2,
    sway: kind === "ball" ? 0 : 14 + rnd() * 16,
    spin: kind === "ball" ? (rnd() < 0.5 ? -1 : 1) * (1.4 + rnd()) : 0.13 + rnd() * 0.12,
    missed: false,
  });
  f.nextIn = (1.0 - 0.45 * f.pace) * (0.88 + rnd() * 0.24) * (kind === "ball" ? 0.6 : 1);
}

function step(f: Field, dt: number, dir: number, feeding: boolean, rnd: () => number, out: CatchEvent[]): void {
  f.time += dt;
  if (dir) aim(f, f.target + dir * KEY_SPEED * dt);
  f.tray += (f.target - f.tray) * (1 - Math.exp(-28 * dt));

  if (feeding) {
    f.nextIn -= dt;
    if (f.nextIn <= 0) spawn(f, rnd);
  }

  const kept: Item[] = [];
  for (const it of f.items) {
    const reach = it.kind === "ball" ? 30 : PAGE_H * 0.42;
    const before = it.y + reach;
    it.age += dt;
    it.y += it.vy * dt;
    if (it.kind === "ball") it.angle += it.spin * dt;
    else {
      // Grows from zero so a page leaves the print bar straight.
      const free = Math.min(1, it.age / 0.8);
      it.x = it.x0 + Math.sin(it.age * 1.9 + it.phase) * it.sway * free;
      it.angle = Math.sin(it.age * 2.3 + it.phase) * it.spin * free;
    }
    const line = catchLine(f);
    const after = it.y + reach;
    if (!it.missed && after >= line) {
      const half = it.kind === "ball" ? BALL_CATCH_HALF : CATCH_HALF;
      // `before` allows for the stack having grown under a page that was already close.
      if (before <= line + 24 && Math.abs(it.x - f.tray) <= half) {
        land(f, it, line, out);
        continue;
      }
      if (after > line + 24) {
        it.missed = true;
        if (it.kind !== "ball") {
          f.run = 0;
          f.pace = Math.max(0, f.pace - 0.07);
          out.push({ type: "miss" });
        }
      }
    }
    if (it.y < FIELD_H + PAGE_H) kept.push(it);
  }
  f.items = kept;
}

function land(f: Field, it: Item, y: number, out: CatchEvent[]): void {
  if (it.kind === "ball") {
    const lost = Math.min(3, f.stack);
    f.stack -= lost;
    f.count = Math.max(0, f.count - lost);
    f.run = 0;
    f.pace = Math.max(0, f.pace - 0.05);
    out.push({ type: "bump", x: it.x, y, lost });
    return;
  }
  const points = it.kind === "color" ? 3 : 1;
  f.count += points;
  f.run += 1;
  f.stack += 1;
  f.pace = Math.min(1, f.pace + 0.022);
  out.push({ type: "catch", x: it.x, y, kind: it.kind, look: it.look, angle: it.angle, points, run: f.run });
  if (f.stack >= STACK_FULL) {
    f.stack = 0;
    out.push({ type: "stack", x: f.tray, y: TRAY_Y });
  }
}

/**
 * Moves everything on by `dt` seconds. `dir` is -1, 0 or 1 for a held key; `feeding` false stops new pages.
 * A long gap (a busy Pi) is played as at most a tenth of a second, in small steps, so nothing jumps through the tray.
 */
export function advance(f: Field, dt: number, dir = 0, feeding = true, rnd: () => number = Math.random): CatchEvent[] {
  const out: CatchEvent[] = [];
  let left = clamp(Number.isFinite(dt) ? dt : 0, 0, 0.1);
  while (left > 1e-6) {
    const s = Math.min(MAX_STEP_S, left);
    step(f, s, dir, feeding, rnd, out);
    left -= s;
  }
  return out;
}
