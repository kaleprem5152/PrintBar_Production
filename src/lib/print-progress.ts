/**
 * Smooth print progress for the kiosk screen and the customer's order page. Pure (unit-tested).
 *
 * Most printers report no usable page count until the job is done (CUPS counts pages when they are
 * SENT, seconds before the paper moves), so the bar is a time ESTIMATE, paced by how long this
 * kiosk's recent prints really took (src/lib/server/print-pace.ts):
 *  - it reaches PACED_TO when the paper should be out, then keeps creeping, never parked, below CAP;
 *  - it never passes the page being printed while the printer is still counting pages;
 *  - 100 only when the server says the order is completed;
 *  - never backwards, and frozen when the job is stopped or no update arrives.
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
  /** How long this print should take, from the kiosk's recent prints. */
  expectedPrintMs?: number;
};

const CAP = 99;
const PACED_TO = 90;
/** Starting guess, used until enough real prints have been timed. */
const WARMUP_S = 6;
const SECONDS_PER_SIDE = { bw: 1.8, color: 5 }; // Kyocera PA3500x: 35 pages a minute
const RUNNING = ["printing", "fallback_printing"];
const STOPPED = ["failed", "requires_manual_review", "refund_pending", "refunded", "cancelled"];

/** How far the server says the job is, in percent. */
export function confirmedPercent(j: ProgressJob): number {
  if (j.status === "completed") return 100;
  if (j.totalPages <= 0) return 0;
  return Math.min(CAP, Math.max(0, (j.pagesPrinted / j.totalPages) * 100));
}

/** The starting guess for a print, before it is scaled by real print times. */
export function guessPrintMs(j: Pick<ProgressJob, "totalPages" | "pagesPerSheet" | "colorMode">): number {
  const sides = Math.ceil(j.totalPages / Math.max(1, j.pagesPerSheet ?? 1));
  return 1000 * (WARMUP_S + sides * (j.colorMode === "color" ? SECONDS_PER_SIDE.color : SECONDS_PER_SIDE.bw));
}

/** One finished print: what it was and how long it really took. */
export type TimedPrint = { totalPages: number; pagesPerSheet: number; colorMode: string; tookMs: number };

const MIN_PRINTS = 3;

/**
 * How much slower (>1) or faster (<1) real prints are than the starting guess. A print is never recorded
 * as faster than it was, but often as slower (late confirmation, paper refill, printer waking up), so this
 * is the lower quartile, not the average. 1 until enough prints have been timed.
 */
export function paceOf(prints: TimedPrint[]): number {
  const ratios = prints
    .filter((p) => p.totalPages > 0 && p.tookMs >= 1000)
    .map((p) => p.tookMs / guessPrintMs(p))
    .sort((a, b) => a - b);
  if (ratios.length < MIN_PRINTS) return 1;
  const lowerQuartile = ratios[Math.floor((ratios.length - 1) / 4)];
  return Math.min(4, Math.max(0.25, lowerQuartile));
}

/** Where the bar should be heading for the latest server update. */
export function targetPercent(j: ProgressJob): number {
  if (!RUNNING.includes(j.status) || j.totalPages <= 0) return confirmedPercent(j);
  const x = Math.max(0, j.printingForMs ?? 0) / Math.max(1000, j.expectedPrintMs ?? guessPrintMs(j));
  const estimate = x <= 1 ? PACED_TO * x : PACED_TO + (CAP - PACED_TO) * (1 - Math.exp(-1.5 * (x - 1)));
  const counting = j.pagesPrinted > 0 && j.pagesPrinted < j.totalPages;
  const ceiling = counting ? ((j.pagesPrinted + 0.9 * Math.max(1, j.pagesPerSheet ?? 1)) / j.totalPages) * 100 : CAP;
  return Math.min(estimate, ceiling, CAP);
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
