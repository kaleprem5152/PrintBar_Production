/**
 * Smooth print progress for the kiosk screen and the customer's order page. Pure (unit-tested).
 *
 * Most printers report no page count until the whole job is done, so the server value alone goes
 * 0 -> 100 in one step. Between reports the bar is therefore a time ESTIMATE, held inside what the
 * printer has confirmed:
 *  - never below the confirmed pages, never past the page being printed once pages are reported;
 *  - never above CAP until the server says the order is completed;
 *  - never backwards, and frozen when the job is stopped or no update arrives.
 * Page counts on screen stay the confirmed ones: only the bar and its percentage are estimated.
 */
export type ProgressJob = {
  orderId: string;
  status: string;
  pagesPrinted: number;
  totalPages: number;
  pagesPerSheet?: number;
  colorMode: string;
  /** Milliseconds since printing started, measured by the server. */
  printingForMs?: number | null;
};

const CAP = 97;
const ESTIMATE_MAX = 92;
const WARMUP_S = 6;
const SECONDS_PER_SIDE = { bw: 2.5, color: 5 };
const RUNNING = ["printing", "fallback_printing"];
const STOPPED = ["failed", "requires_manual_review", "refund_pending", "refunded", "cancelled"];

/** How far the server says the job is, in percent. */
export function confirmedPercent(j: ProgressJob): number {
  if (j.status === "completed") return 100;
  if (j.totalPages <= 0) return 0;
  return Math.min(CAP, Math.max(0, (j.pagesPrinted / j.totalPages) * 100));
}

/** Where the bar should be heading for the latest server update. */
export function targetPercent(j: ProgressJob): number {
  const confirmed = confirmedPercent(j);
  if (!RUNNING.includes(j.status) || j.totalPages <= 0) return confirmed;
  const perSide = Math.max(1, j.pagesPerSheet ?? 1);
  const expected = WARMUP_S + Math.ceil(j.totalPages / perSide) * (j.colorMode === "color" ? SECONDS_PER_SIDE.color : SECONDS_PER_SIDE.bw);
  const elapsed = Math.max(0, j.printingForMs ?? 0) / 1000;
  const estimate = ESTIMATE_MAX * (1 - Math.exp((-1.8 * elapsed) / expected));
  const ceiling = j.pagesPrinted > 0 ? Math.min(CAP, ((j.pagesPrinted + 0.9 * perSide) / j.totalPages) * 100) : CAP;
  return Math.max(confirmed, Math.min(estimate, ceiling));
}

/** One animation step from `shown` towards the target. */
export function stepPercent(shown: number, j: ProgressJob, dtMs: number): number {
  const target = targetPercent(j);
  // Stopped jobs show exactly what was confirmed; nothing is estimated any more.
  if (STOPPED.includes(j.status)) return target;
  const gap = target - shown;
  if (gap <= 0) return shown;
  const dt = Math.min(1000, Math.max(0, dtMs)) / 1000;
  // Finishing fills at a steady pace (0 -> 100 in about 2.2 s); otherwise ease over about a second.
  const move = j.status === "completed" ? 45 * dt : Math.min(gap * (1 - Math.exp(-dt)), 30 * dt);
  const next = Math.min(target, shown + move);
  return target - next < 0.05 ? target : next;
}
