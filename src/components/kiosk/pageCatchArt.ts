/**
 * Canvas drawing for "catch the pages". Every page, with its shadow, is painted once into a small
 * off-screen canvas; a frame is then only a handful of image copies, which keeps the kiosk's Raspberry Pi
 * free for the print job.
 */
import { FIELD_H, FIELD_W, PAGE_H, SHEET_H, STACK_FULL, TRAY_W, TRAY_Y, catchLine, type CatchEvent, type Field } from "./pageCatch";

const PAGE_W = 87;
const PAD = 22;
const SHEET_W = 184;
const BALL_R = 37;
const INK = "#0f1217";
const ORANGE = "#f2542d";
const TEAL = "#1c9a8b";
const AMBER = "#f6b23c";
const BLUE = "#3b6fe0";
const GREY = "#c3c8cf";

type Ctx = CanvasRenderingContext2D;
type Sprite = HTMLCanvasElement;
export type Art = { scale: number; page: Sprite[]; color: Sprite[]; ball: Sprite; sheet: Sprite; font: string };

function sprite(w: number, h: number, scale: number, draw: (c: Ctx) => void): Sprite {
  const el = document.createElement("canvas");
  el.width = Math.ceil(w * scale);
  el.height = Math.ceil(h * scale);
  const c = el.getContext("2d");
  if (c) {
    c.scale(scale, scale);
    draw(c);
  }
  return el;
}

function box(c: Ctx, x: number, y: number, w: number, h: number, r: number, fill: string): void {
  c.fillStyle = fill;
  c.beginPath();
  c.roundRect(x, y, w, h, r);
  c.fill();
}

function shadow(c: Ctx, scale: number, on: boolean): void {
  // Shadow sizes ignore the canvas transform, so they are scaled by hand.
  c.shadowColor = on ? "rgba(15,18,23,0.24)" : "transparent";
  c.shadowBlur = on ? 16 * scale : 0;
  c.shadowOffsetY = on ? 7 * scale : 0;
}

function lines(c: Ctx, y: number, widths: number[]): void {
  widths.forEach((w, i) => box(c, 11, y + i * 8, w, 3, 1.5, GREY));
}

function paper(scale: number, print: (c: Ctx) => void): Sprite {
  return sprite(PAGE_W + PAD * 2, PAGE_H + PAD * 2, scale, (c) => {
    c.translate(PAD, PAD);
    shadow(c, scale, true);
    const g = c.createLinearGradient(0, 0, PAGE_W, PAGE_H);
    g.addColorStop(0, "#ffffff");
    g.addColorStop(1, "#f5f6f8");
    c.fillStyle = g;
    c.beginPath();
    c.roundRect(0, 0, PAGE_W, PAGE_H, 3);
    c.fill();
    shadow(c, scale, false);
    c.strokeStyle = "rgba(15,18,23,0.10)";
    c.lineWidth = 1;
    c.stroke();
    print(c);
  });
}

const PLAIN: ((c: Ctx) => void)[] = [
  (c) => {
    box(c, 11, 13, 40, 6, 2, INK);
    lines(c, 29, [65, 60, 65, 52, 65, 62, 65, 34]);
    lines(c, 99, [65, 44]);
  },
  (c) => {
    box(c, 11, 13, 50, 6, 2, INK);
    lines(c, 29, [65, 48]);
    [16, 27, 21, 36, 30].forEach((h, i) => box(c, 13 + i * 13, 88 - h, 8, h, 1.5, i === 3 ? INK : "#8b929c"));
    box(c, 11, 89, 65, 2, 1, INK);
    lines(c, 99, [65, 52]);
  },
  (c) => {
    box(c, 11, 13, 65, 34, 3, "#d9dde2");
    c.fillStyle = "#8b929c";
    c.beginPath();
    c.moveTo(15, 44);
    c.lineTo(33, 25);
    c.lineTo(45, 37);
    c.lineTo(54, 29);
    c.lineTo(71, 44);
    c.fill();
    box(c, 11, 55, 44, 5, 2, INK);
    lines(c, 68, [65, 62, 65, 56, 40]);
  },
];

const COLOUR: ((c: Ctx) => void)[] = [
  (c) => {
    c.save();
    c.beginPath();
    c.roundRect(9, 10, 69, 64, 4);
    c.clip();
    c.fillStyle = "#ffd9a0";
    c.fillRect(9, 10, 69, 64);
    c.fillStyle = ORANGE;
    c.beginPath();
    c.arc(53, 38, 13, 0, 7);
    c.fill();
    c.fillStyle = TEAL;
    c.beginPath();
    c.ellipse(24, 80, 38, 30, 0, 0, 7);
    c.fill();
    c.fillStyle = "#137468";
    c.beginPath();
    c.ellipse(70, 84, 34, 26, 0, 0, 7);
    c.fill();
    c.restore();
    box(c, 11, 83, 42, 6, 2, INK);
    lines(c, 97, [65, 50]);
  },
  (c) => {
    box(c, 11, 13, 46, 6, 2, INK);
    let from = -Math.PI / 2;
    for (const [part, fill] of [[0.42, ORANGE], [0.24, AMBER], [0.2, TEAL], [0.14, BLUE]] as const) {
      c.fillStyle = fill;
      c.beginPath();
      c.moveTo(43, 55);
      c.arc(43, 55, 26, from, from + part * Math.PI * 2);
      c.fill();
      from += part * Math.PI * 2;
    }
    c.fillStyle = "#fff";
    c.beginPath();
    c.arc(43, 55, 12, 0, 7);
    c.fill();
    [ORANGE, AMBER, TEAL].forEach((f, i) => {
      box(c, 11, 91 + i * 8, 5, 5, 1.5, f);
      box(c, 20, 92 + i * 8, 40 - i * 7, 3, 1.5, GREY);
    });
  },
  (c) => {
    box(c, 9, 10, 69, 42, 4, BLUE);
    box(c, 16, 19, 38, 6, 2, "#ffffff");
    box(c, 16, 30, 26, 4, 2, "rgba(255,255,255,0.7)");
    box(c, 9, 57, 32, 26, 4, AMBER);
    box(c, 46, 57, 32, 26, 4, ORANGE);
    lines(c, 93, [65, 58, 36]);
  },
];

/** Outer edge, inner creases and middle of the crumpled ball: x, y (of a radius of 1) and height, which sets the shade. */
const RIM = [[0.97, 0.05, 0.1], [0.8, 0.42, 0.3], [0.62, 0.8, 0], [0.18, 0.86, 0.25], [-0.2, 0.99, 0], [-0.6, 0.74, 0.3], [-0.93, 0.45, 0.05], [-0.86, 0.02, 0.35], [-0.99, -0.34, 0], [-0.6, -0.66, 0.3], [-0.34, -0.97, 0.05], [0.12, -0.84, 0.35], [0.52, -0.88, 0], [0.78, -0.48, 0.3]] as const;
const FOLDS = [[0.52, 0.1, 0.95], [0.24, 0.5, 0.55], [-0.3, 0.52, 1], [-0.56, 0.04, 0.5], [-0.36, -0.46, 0.95], [0.22, -0.4, 0.6]] as const;
const PEAK = [-0.02, 0.06, 0.8] as const;
/** For each step along the rim, the inner fold it leans on. */
const LEAN = [0, 0, 1, 1, 2, 2, 3, 3, 3, 4, 4, 5, 5, 0];

type Point = readonly [number, number, number];

function crumpled(scale: number): Sprite {
  const size = (BALL_R + PAD) * 2;
  return sprite(size, size, scale, (c) => {
    c.translate(size / 2, size / 2);
    const trace = (pts: readonly Point[]) => {
      c.beginPath();
      pts.forEach(([x, y], i) => (i ? c.lineTo(x * BALL_R, y * BALL_R) : c.moveTo(x * BALL_R, y * BALL_R)));
      c.closePath();
    };
    // Each facet is lit from the upper left, like a folded sheet.
    const facet = (p: Point, q: Point, r: Point) => {
      const [ax, ay, az] = [q[0] - p[0], q[1] - p[1], q[2] - p[2]];
      const [bx, by, bz] = [r[0] - p[0], r[1] - p[1], r[2] - p[2]];
      let n = [ay * bz - az * by, az * bx - ax * bz, ax * by - ay * bx];
      if (n[2] < 0) n = n.map((v) => -v);
      const light = (-0.45 * n[0] - 0.6 * n[1] + 0.66 * n[2]) / (Math.hypot(n[0], n[1], n[2]) || 1);
      const v = Math.round(178 + 76 * Math.max(0, Math.min(1, light)));
      c.fillStyle = `rgb(${v},${v + 1},${Math.min(255, v + 4)})`;
      c.strokeStyle = c.fillStyle;
      c.lineWidth = 0.8;
      trace([p, q, r]);
      c.fill();
      c.stroke();
    };
    c.lineJoin = "round";
    shadow(c, scale, true);
    c.fillStyle = "#dfe2e6";
    trace(RIM);
    c.fill();
    shadow(c, scale, false);
    RIM.forEach((p, i) => {
      const q = RIM[(i + 1) % RIM.length];
      const from = FOLDS[LEAN[i]];
      const to = FOLDS[LEAN[(i + 1) % RIM.length]];
      facet(p, q, from);
      if (from !== to) facet(q, from, to);
    });
    FOLDS.forEach((p, i) => facet(p, FOLDS[(i + 1) % FOLDS.length], PEAK));
    // Broken bits of print, so it reads as a spoiled page.
    c.save();
    trace(RIM);
    c.clip();
    for (const [x, y, w, a] of [[-24, -14, 15, 0.5], [-21, -7, 11, 0.5], [6, -20, 14, -0.35], [9, -13, 10, -0.35], [-12, 17, 13, -0.2], [12, 14, 12, 0.7]] as const) {
      c.save();
      c.translate(x, y);
      c.rotate(a);
      box(c, 0, 0, w, 2.4, 1.2, "rgba(15,18,23,0.34)");
      c.restore();
    }
    c.restore();
    c.strokeStyle = "rgba(15,18,23,0.18)";
    c.lineWidth = 1;
    trace(RIM);
    c.stroke();
  });
}

export function makeArt(scale: number, font: string): Art {
  return {
    scale,
    font,
    page: PLAIN.map((p) => paper(scale, p)),
    color: COLOUR.map((p) => paper(scale, p)),
    ball: crumpled(scale),
    sheet: sprite(SHEET_W, SHEET_H, scale, (c) => {
      box(c, 0, 0, SHEET_W, SHEET_H, 1.5, "#c9ced5");
      box(c, 0, 0, SHEET_W, SHEET_H - 1.4, 1.5, "#ffffff");
    }),
  };
}

/* ---------- short effects ---------- */

type Landing = { t: number; dx: number; y: number; angle: number; img: Sprite };
type Bit = { t: number; life: number; x: number; y: number; vx: number; vy: number; a: number; va: number; w: number; h: number; fill: string };
type Label = { t: number; x: number; y: number; text: string; fill: string };
type Bundle = { t: number; x: number };
export type Effects = { landing: Landing[]; bits: Bit[]; labels: Label[]; bundles: Bundle[]; shake: number; dip: number };

export function newEffects(): Effects {
  return { landing: [], bits: [], labels: [], bundles: [], shake: 0, dip: 0 };
}

const LAND_S = 0.13;
const LABEL_S = 0.8;
const BUNDLE_S = 0.65;
const CONFETTI = [ORANGE, AMBER, TEAL, BLUE];

export function addEffect(fx: Effects, e: CatchEvent, f: Field, art: Art): void {
  if (e.type === "catch") {
    fx.landing.push({ t: 0, dx: e.x - f.tray, y: e.y, angle: e.angle, img: art[e.kind][e.look] });
    fx.dip = 1;
    const milestone = e.run % 5 === 0;
    fx.labels.push({
      t: 0,
      x: e.x,
      y: e.y - 128,
      text: milestone ? `${e.run} in a row` : `+${e.points}`,
      fill: milestone || e.points > 1 ? "#d9441c" : "#5b616b",
    });
    if (e.points > 1 || milestone) {
      for (let i = 0; i < 12; i++) {
        fx.bits.push({ t: 0, life: 0.7, x: e.x, y: e.y - 10, vx: (Math.random() * 2 - 1) * 260, vy: -160 - Math.random() * 240, a: Math.random() * 6, va: 8, w: 9, h: 6, fill: CONFETTI[i % 4] });
      }
    }
  } else if (e.type === "stack") {
    fx.landing.length = 0;
    fx.bundles.push({ t: 0, x: e.x });
  } else if (e.type === "bump") {
    fx.shake = 1;
    fx.landing.length = 0;
    for (let i = 0; i < e.lost; i++) {
      fx.bits.push({ t: 0, life: 0.9, x: e.x, y: e.y - 12, vx: (i - 1) * 260 + 60, vy: -380 - i * 40, a: 0, va: (i - 1) * 5 + 2, w: 58, h: 80, fill: "#ffffff" });
    }
    if (e.lost) fx.labels.push({ t: 0, x: e.x, y: e.y - 74, text: `-${e.lost}`, fill: "#5b616b" });
  }
}

/** Ages everything by `dt` seconds. */
export function stepEffects(fx: Effects, dt: number): void {
  const live = <T extends { t: number }>(list: T[], life: (v: T) => number) => {
    for (const v of list) v.t += dt;
    return list.filter((v) => v.t < life(v));
  };
  fx.landing = live(fx.landing, () => LAND_S);
  fx.labels = live(fx.labels, () => LABEL_S);
  fx.bundles = live(fx.bundles, () => BUNDLE_S);
  fx.bits = live(fx.bits, (b) => b.life);
  for (const b of fx.bits) {
    b.x += b.vx * dt;
    b.y += b.vy * dt;
    b.vy += 900 * dt;
    b.a += b.va * dt;
  }
  fx.shake = Math.max(0, fx.shake - dt * 2.4);
  fx.dip = Math.max(0, fx.dip - dt * 6);
}

/* ---------- one frame ---------- */

function put(c: Ctx, img: Sprite, scale: number, x: number, y: number, angle: number, sx = 1, sy = 1): void {
  const w = img.width / scale;
  const h = img.height / scale;
  c.save();
  c.translate(x, y);
  if (angle) c.rotate(angle);
  if (sx !== 1 || sy !== 1) c.scale(sx, sy);
  c.drawImage(img, -w / 2, -h / 2, w, h);
  c.restore();
}

/** Small fixed offsets, so the stack looks like real paper. */
const nudge = (i: number) => ((i * 37) % 11) - 5;

function sheets(c: Ctx, art: Art, n: number, x: number, floor: number): void {
  for (let i = 0; i < n; i++) c.drawImage(art.sheet, x - SHEET_W / 2 + nudge(i), floor - (i + 1) * SHEET_H, SHEET_W, SHEET_H);
}

function tray(c: Ctx, x: number, y: number): void {
  const half = TRAY_W / 2;
  c.fillStyle = "rgba(15,18,23,0.10)";
  c.beginPath();
  c.ellipse(x, FIELD_H - 24, half * 0.94, 9, 0, 0, 7);
  c.fill();
  box(c, x - half, y - 40, 11, 54, 5.5, INK);
  box(c, x + half - 11, y - 40, 11, 54, 5.5, INK);
  box(c, x - half, y, TRAY_W, 16, 8, INK);
  box(c, x - 22, y + 6, 44, 4, 2, ORANGE);
}

export function drawField(c: Ctx, art: Art, f: Field, fx: Effects): void {
  const s = art.scale;
  c.setTransform(s, 0, 0, s, 0, 0);
  c.clearRect(0, 0, FIELD_W, FIELD_H);

  for (const it of f.items) {
    // A missed one fades away below the tray instead of piling up.
    c.globalAlpha = it.missed ? Math.max(0, 1 - (it.y + PAGE_H / 2 - TRAY_Y) / 90) : 1;
    put(c, it.kind === "ball" ? art.ball : art[it.kind][it.look], s, it.x, it.y, it.angle);
  }
  c.globalAlpha = 1;

  const x = f.tray + Math.sin(fx.shake * 26) * 9 * fx.shake;
  const y = TRAY_Y + Math.sin(fx.dip * Math.PI) * 5;
  // Pages that are still lying down are not drawn as sheets yet.
  sheets(c, art, Math.max(0, f.stack - fx.landing.length), x, y);
  tray(c, x, y);
  for (const l of fx.landing) {
    const k = l.t / LAND_S;
    const flat = k * k;
    put(c, l.img, s, x + l.dx * (1 - k), l.y - PAGE_H * 0.42 * (1 - flat), l.angle * (1 - k), 1 + (SHEET_W / PAGE_W - 1) * flat, 1 - 0.95 * flat);
  }

  for (const b of fx.bundles) {
    const k = b.t / BUNDLE_S;
    const e = k * k * (3 - 2 * k);
    c.save();
    c.globalAlpha = 1 - Math.max(0, k - 0.75) * 4;
    c.translate(b.x + (FIELD_W - 130 - b.x) * e, TRAY_Y - 30 + (30 - TRAY_Y) * e);
    c.scale(1 - 0.55 * e, 1 - 0.55 * e);
    sheets(c, art, STACK_FULL, 0, 30);
    box(c, -13, -31, 26, 62, 3, ORANGE);
    c.restore();
  }

  for (const b of fx.bits) {
    c.save();
    c.globalAlpha = Math.min(1, (b.life - b.t) * 4);
    c.translate(b.x, b.y);
    c.rotate(b.a);
    box(c, -b.w / 2, -b.h / 2, b.w, b.h, 2, b.fill);
    if (b.fill === "#ffffff") {
      c.strokeStyle = "rgba(15,18,23,0.18)";
      c.lineWidth = 1;
      c.stroke();
    }
    c.restore();
  }

  c.textAlign = "center";
  for (const l of fx.labels) {
    const k = l.t / LABEL_S;
    c.globalAlpha = Math.min(1, (1 - k) * 2.5);
    c.font = `600 30px ${art.font}`;
    c.fillStyle = l.fill;
    c.fillText(l.text, Math.max(90, Math.min(FIELD_W - 90, l.x)), Math.min(l.y, catchLine(f) - 110) - 34 * (1 - (1 - k) * (1 - k)));
  }
  c.globalAlpha = 1;
}
