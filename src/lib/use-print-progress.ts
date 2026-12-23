"use client";

import { useEffect, useRef, useState } from "react";
import { confirmedPercent, stepPercent, type ProgressJob } from "./print-progress";

/** Matches the linear CSS transition on the bars, so the steps join into one movement. */
export const PROGRESS_TICK_MS = 200;

/**
 * Smoothly moving percentage for a print job. `filling` is true while a job that has just completed
 * is still running the bar up to 100: keep the printing view until it is false. A job that is
 * already completed when first seen starts at 100.
 */
export function usePrintProgress(job: ProgressJob | null): { percent: number; filling: boolean } {
  const id = job?.orderId ?? null;
  const [bar, setBar] = useState<{ id: string; value: number } | null>(null);
  const latest = useRef(job);
  useEffect(() => {
    latest.current = job;
  });

  useEffect(() => {
    if (!id) return;
    let last = performance.now();
    const tick = () => {
      const now = performance.now();
      const dt = now - last;
      last = now;
      const j = latest.current;
      if (!j || j.orderId !== id) return;
      setBar((b) => {
        const from = b?.id === id ? b.value : confirmedPercent(j);
        const value = stepPercent(from, j, dt);
        return b?.id === id && b.value === value ? b : { id, value };
      });
    };
    tick();
    const timer = setInterval(tick, PROGRESS_TICK_MS);
    return () => {
      clearInterval(timer);
      setBar(null);
    };
  }, [id]);

  if (!job) return { percent: 0, filling: false };
  const percent = bar?.id === job.orderId ? bar.value : confirmedPercent(job);
  return { percent, filling: job.status === "completed" && percent < 100 };
}
