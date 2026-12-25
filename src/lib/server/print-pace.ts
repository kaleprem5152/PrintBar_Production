import "server-only";
import { and, desc, eq, gte, isNotNull, isNull } from "drizzle-orm";
import { db } from "@/db";
import { orders } from "@/db/schema";
import { guessPrintMs, paceOf } from "@/lib/print-progress";

const REFRESH_MS = 60_000;
const RECENT = 15;
/** Before agent 4.7.1 the end of a print was recorded many seconds late: those times would slow the bar down. */
const TIMED_SINCE = new Date("2026-12-25T07:45:00Z");

const pace = new Map<string, { value: number; at: number }>();

async function refresh(colorMode: "bw" | "color") {
  const rows = await db
    .select({ totalPages: orders.pagesToPrint, pagesPerSheet: orders.pagesPerSheet, started: orders.printStartedAt, done: orders.completedAt })
    .from(orders)
    .where(
      and(
        eq(orders.status, "completed"),
        eq(orders.isDemo, false),
        eq(orders.colorMode, colorMode),
        isNull(orders.fallbackPrinter), // a print that changed printer half-way says nothing about speed
        isNotNull(orders.printStartedAt),
        gte(orders.completedAt, TIMED_SINCE),
      ),
    )
    .orderBy(desc(orders.completedAt))
    .limit(RECENT);
  const prints = rows.map((r) => ({
    totalPages: r.totalPages,
    pagesPerSheet: r.pagesPerSheet ?? 1,
    colorMode,
    tookMs: new Date(r.done!).getTime() - new Date(r.started!).getTime(),
  }));
  pace.set(colorMode, { value: paceOf(prints), at: Date.now() });
}

/**
 * How long a print should take on this kiosk. Never waits for the database: it answers from the last
 * known pace and refreshes that in the background, so a slow or failed query only means an older pace.
 */
export function expectedPrintMs(job: { totalPages: number; pagesPerSheet: number; colorMode: string }): number {
  const known = pace.get(job.colorMode);
  if (!known || Date.now() - known.at > REFRESH_MS) {
    pace.set(job.colorMode, { value: known?.value ?? 1, at: Date.now() }); // one refresh at a time
    refresh(job.colorMode === "color" ? "color" : "bw").catch(() => {});
  }
  return Math.round(guessPrintMs(job) * (pace.get(job.colorMode)?.value ?? 1));
}
