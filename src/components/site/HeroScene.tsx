"use client";

import dynamic from "next/dynamic";
import { useEffect, useState } from "react";

const KioskScene = dynamic(() => import("@/components/three/KioskScene"), { ssr: false });

function hasWebGL() {
  try {
    const c = document.createElement("canvas");
    return !!(c.getContext("webgl2") || c.getContext("webgl"));
  } catch {
    return false;
  }
}

export function HeroScene() {
  const [gl, setGl] = useState<boolean | null>(null);
  const [ready, setReady] = useState(false);

  useEffect(() => {
    // Defer the heavy 3D bundle until the browser is idle so text paints first.
    const start = () => setGl(hasWebGL());
    const w = window as Window & { requestIdleCallback?: (cb: () => void, o?: { timeout: number }) => number };
    if (w.requestIdleCallback) w.requestIdleCallback(start, { timeout: 800 });
    else setTimeout(start, 200);
  }, []);

  return (
    <div className="relative h-full w-full" role="img" aria-label="3D view of a PrintBar kiosk printing an A4 page into the collection tray">
      {/* Soft placeholder while the 3D kiosk loads (and on devices without WebGL). */}
      <div
        aria-hidden="true"
        className={`pointer-events-none absolute inset-0 flex items-center justify-center transition-opacity duration-700 ${
          ready ? "opacity-0" : "opacity-100"
        }`}
      >
        <div className="cmy-gradient h-[60%] w-[60%] rounded-full opacity-20 blur-3xl" />
      </div>
      {gl && <KioskScene onReady={() => setTimeout(() => setReady(true), 250)} />}
    </div>
  );
}
