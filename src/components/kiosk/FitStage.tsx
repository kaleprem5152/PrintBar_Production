"use client";

import { useEffect, useRef, useState } from "react";
import "./kiosk.css";
import { installTerminalLock } from "./terminalLock";
import { computeFitScale, KH, KW, stageSize } from "./viewport";

export { KW, KH };

/**
 * Fills the viewport with the fixed 1280x800 kiosk canvas, scaled to fit (a 10-inch landscape panel).
 * The stage never scrolls and never overflows; on the real 1280x800 display the scale is 1.
 */
export function FitStage({ children }: { children: React.ReactNode }) {
  const [s, setS] = useState(1);
  useEffect(() => {
    const on = () => setS(computeFitScale(window.innerWidth, window.innerHeight));
    on();
    window.addEventListener("resize", on);
    return () => window.removeEventListener("resize", on);
  }, []);
  useEffect(() => installTerminalLock(window), []);
  const { width, height } = stageSize(s);
  return (
    <div
      className="kiosk-stage fixed inset-0 flex items-center justify-center overflow-hidden bg-[#0b0c0f]"
      style={{ width: "100vw", height: "100dvh" }}
    >
      <div style={{ width, height }} className="relative overflow-hidden bg-white">
        <div style={{ width: KW, height: KH, transform: `scale(${s})`, transformOrigin: "top left" }} className="absolute left-0 top-0">
          {children}
        </div>
      </div>
    </div>
  );
}

/** Scales a 1280x800 kiosk screen to the width of its parent (used by the gallery and demo). */
export function Scaled({ children, className = "" }: { children: React.ReactNode; className?: string }) {
  const ref = useRef<HTMLDivElement>(null);
  const [s, setS] = useState(0.4);
  useEffect(() => {
    if (!ref.current) return;
    const ro = new ResizeObserver(([e]) => setS(e.contentRect.width / KW));
    ro.observe(ref.current);
    return () => ro.disconnect();
  }, []);
  return (
    <div ref={ref} className={`relative w-full overflow-hidden ${className}`} style={{ height: KH * s }}>
      <div style={{ width: KW, height: KH, transform: `scale(${s})`, transformOrigin: "top left" }} className="absolute left-0 top-0">
        {children}
      </div>
    </div>
  );
}
