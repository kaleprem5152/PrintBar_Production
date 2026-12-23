"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { Icon } from "@/components/ui/Icon";
import { KIOSK_KEY_EVENT, keyEventToInput, parseExternalKeyName, type KioskInput } from "./input";
import { FIELD_H, FIELD_W, advance, aim, newField } from "./pageCatch";
import { addEffect, drawField, makeArt, newEffects, stepEffects, type Art } from "./pageCatchArt";
import { BackPill, Keycap, Shell, type Common } from "./screens";
import { classifyOrder } from "./state";
import type { KOrder } from "./types";

const MUTED = "#5b616b";
/** The pages start by themselves if nobody has touched the screen yet. */
const AUTO_START_S = 4;
/** Nobody is playing: go back to the print status, so the next person sees that. */
const AWAY_MS = 45_000;
/** How long "Your pages are ready" stays before the ready screen follows. */
const GOODBYE_MS = 2_800;
/** One press of a hardware keypad, which reports no key release. */
const KEYPAD_STEP = 170;

/** -1 left, 1 right: arrow keys, or 4 and 6 on a number pad. */
function keyDir(i: KioskInput | null): -1 | 0 | 1 {
  if (i?.kind === "nav") return i.dir === "prev" ? -1 : 1;
  if (i?.kind === "digit") return i.digit === "4" ? -1 : i.digit === "6" ? 1 : 0;
  return 0;
}

/**
 * A short break while the job prints: catch the pages as they leave the print bar. On screen it is never
 * called a game. The print status stays visible above it, nothing waits for it, and it closes by itself.
 */
export function BreakScreen({
  order,
  percent,
  finished,
  onClose,
  printer = "ready",
  online = true,
  actions,
  onAction,
}: Common & { order: KOrder; percent: number; finished: boolean; onClose: () => void }) {
  const [count, setCount] = useState(0);
  const bar = finished ? 100 : Math.max(0, Math.min(100, percent));
  const printing = classifyOrder(order.status) !== "preparing";

  useEffect(() => {
    if (!finished) return;
    const id = setTimeout(onClose, GOODBYE_MS);
    return () => clearTimeout(id);
  }, [finished, onClose]);

  return (
    <Shell printer={printer} printing={printing && !finished} online={online} step={finished ? 3 : 2}>
      <div className="relative flex h-[92px] items-center justify-between px-12 pb-3">
        <div className="flex items-center gap-7">
          {!finished && <BackPill actions={actions} onAction={onAction} />}
          <p className="text-[30px] font-semibold tracking-tight" role="status">
            {!online ? (
              <span className="flex items-center gap-3 text-[26px] text-[#8a5300]">
                <Icon name="wifi" size={28} /> Connection lost. Your print continues.
              </span>
            ) : finished ? (
              "Printing finished"
            ) : printing ? (
              <>
                Printing your pages <span className="ml-2 tabular-nums text-[#d9441c]">{Math.floor(bar)}%</span>
              </>
            ) : (
              "Preparing your print"
            )}
          </p>
        </div>
        <p className="flex items-baseline gap-3 text-[26px] font-medium" style={{ color: MUTED }}>
          <span className="text-[52px] font-semibold leading-none tabular-nums tracking-tight text-[#0f1217]">{count}</span>
          caught
        </p>
      </div>
      {/* The pages leave from behind this bar. */}
      <div
        className="absolute inset-x-12 top-[92px] z-10 h-[16px] overflow-hidden rounded-[8px] bg-[#d4d7dc] shadow-[0_6px_14px_-6px_rgba(15,18,23,0.35)]"
        role="progressbar"
        aria-label="Print progress"
        aria-valuenow={Math.floor(bar)}
        aria-valuemin={0}
        aria-valuemax={100}
      >
        <div className={`h-full rounded-[8px] bg-[#f2542d] transition-[width] duration-200 ease-linear ${online && !finished ? "bar-moving" : ""}`} style={{ width: `${bar}%` }} />
      </div>
      <PageField feeding={!finished} onCount={setCount} onAway={onClose} />
      {finished && (
        <div className="animate-fade-in pointer-events-none absolute inset-x-0 bottom-0 top-[108px] flex flex-col items-center justify-center pb-16 text-center">
          <div className="flex h-[92px] w-[92px] items-center justify-center rounded-full bg-[#14925f] text-white">
            <Icon name="check" size={52} strokeWidth={2.8} />
          </div>
          <h1 className="mt-6 text-[64px] font-semibold leading-none tracking-tight">Your pages are ready</h1>
          <p className="mt-5 text-[30px]" style={{ color: MUTED }}>
            {count > 0 ? `You caught ${count} while they printed.` : "Please collect them from the output tray."}
          </p>
        </div>
      )}
    </Shell>
  );
}

const stay = () => {};

/** For the screen gallery, whose page runs on the server and cannot pass a function. */
export function BreakPreview({ order, actions }: { order: KOrder; actions: Common["actions"] }) {
  return <BreakScreen order={order} percent={order.progress} finished={false} onClose={stay} actions={actions} />;
}

function PageField({ feeding, onCount, onAway }: { feeding: boolean; onCount: (n: number) => void; onAway: () => void }) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const field = useRef(newField());
  const feedingRef = useRef(feeding);
  const startedRef = useRef(false);
  const lastInput = useRef(0);
  const [started, setStarted] = useState(false);

  useEffect(() => {
    feedingRef.current = feeding;
  }, [feeding]);

  const start = useCallback(() => {
    if (startedRef.current) return;
    startedRef.current = true;
    setStarted(true);
  }, []);
  const touched = useCallback(() => {
    lastInput.current = performance.now();
    start();
  }, [start]);

  /* ---------- keys: hold to move ---------- */
  const held = useRef<-1 | 0 | 1>(0);
  useEffect(() => {
    const down = (e: KeyboardEvent) => {
      const dir = keyDir(keyEventToInput(e));
      if (!dir) return;
      held.current = dir;
      touched();
    };
    const up = (e: KeyboardEvent) => {
      if (keyDir(keyEventToInput(e)) === held.current) held.current = 0;
    };
    const release = () => {
      held.current = 0;
    };
    const keypad = (e: Event) => {
      const dir = keyDir(parseExternalKeyName((e as CustomEvent).detail));
      if (!dir) return;
      aim(field.current, field.current.target + dir * KEYPAD_STEP);
      touched();
    };
    window.addEventListener("keydown", down);
    window.addEventListener("keyup", up);
    window.addEventListener("blur", release);
    window.addEventListener(KIOSK_KEY_EVENT, keypad);
    return () => {
      window.removeEventListener("keydown", down);
      window.removeEventListener("keyup", up);
      window.removeEventListener("blur", release);
      window.removeEventListener(KIOSK_KEY_EVENT, keypad);
    };
  }, [touched]);

  /* ---------- animation ---------- */
  useEffect(() => {
    const el = canvasRef.current;
    const c = el?.getContext("2d");
    if (!el || !c) return;
    const f = field.current;
    const fx = newEffects();
    let art: Art | null = null;
    const fit = () => {
      // Sharp on any display, and exactly one pixel per point on the kiosk's own 1280x800 panel.
      const scale = Math.max(0.5, Math.min(2, (el.getBoundingClientRect().width / FIELD_W) * window.devicePixelRatio || 1));
      if (art?.scale === scale) return;
      el.width = Math.round(FIELD_W * scale);
      el.height = Math.round(FIELD_H * scale);
      art = makeArt(scale, getComputedStyle(el).fontFamily);
    };
    fit();
    window.addEventListener("resize", fit);

    const opened = performance.now();
    lastInput.current = opened;
    let last = opened;
    let shown = 0;
    let raf = requestAnimationFrame(function frame(now) {
      raf = requestAnimationFrame(frame);
      const dt = Math.max(0, now - last) / 1000;
      last = now;
      if (!art) return;
      if (!startedRef.current) {
        // The tray drifts from side to side, to show that it moves.
        aim(f, FIELD_W / 2 + Math.sin(((now - opened) / 1000) * 1.8) * 110);
        if (now - opened > AUTO_START_S * 1000) start();
      } else if (feedingRef.current && now - lastInput.current > AWAY_MS) {
        lastInput.current = now;
        onAway();
      }
      for (const e of advance(f, dt, held.current, startedRef.current && feedingRef.current)) addEffect(fx, e, f, art);
      stepEffects(fx, Math.min(0.1, dt));
      drawField(c, art, f, fx);
      if (f.count !== shown && feedingRef.current) {
        shown = f.count;
        onCount(shown);
      }
    });
    return () => {
      cancelAnimationFrame(raf);
      window.removeEventListener("resize", fit);
    };
  }, [onAway, onCount, start]);

  const follow = (e: React.PointerEvent<HTMLDivElement>) => {
    const r = e.currentTarget.getBoundingClientRect();
    if (r.width) aim(field.current, ((e.clientX - r.left) / r.width) * FIELD_W);
    touched();
  };

  return (
    <div
      className="absolute inset-x-0 top-[100px] cursor-grab active:cursor-grabbing"
      style={{ height: FIELD_H, touchAction: "none" }}
      onPointerDown={(e) => {
        if (!e.isPrimary) return;
        e.currentTarget.setPointerCapture(e.pointerId);
        follow(e);
      }}
      onPointerMove={(e) => {
        if (e.isPrimary) follow(e);
      }}
    >
      <canvas ref={canvasRef} className={`block h-full w-full transition-opacity duration-300 ${feeding ? "" : "opacity-0"}`} aria-hidden="true" />
      <div className={`pointer-events-none absolute inset-x-0 top-[170px] text-center transition-opacity duration-300 ${started || !feeding ? "opacity-0" : ""}`}>
        <p className="flex items-center justify-center gap-5 text-[44px] font-semibold tracking-tight">
          Slide your finger to catch the pages <Keycap>← →</Keycap>
        </p>
        <p className="mt-3 text-[28px]" style={{ color: MUTED }}>
          Let the crumpled ones fall. Your print carries on by itself.
        </p>
      </div>
    </div>
  );
}
