import { and, asc, count, desc, eq, getTableColumns, gte, ilike, inArray, lt, or, sql } from "drizzle-orm";
import { db } from "@/db";
import { printJobs } from "@/db/schema";
import { dateRange, pageParams, route } from "@/lib/api";

export const dynamic = "force-dynamic";

const SORTS = {
  created: printJobs.createdAt,
  amount: printJobs.amountPaise,
  pages: printJobs.pages,
  status: printJobs.status,
  id: printJobs.id,
} as const;

export const GET = route("jobs.view", async ({ req }) => {
  const sp = req.nextUrl.searchParams;
  const { page, size, offset } = pageParams(sp);
  const q = sp.get("q")?.trim();
  const conds = [];
  if (q) {
    const like = `%${q.replace(/[%_]/g, "")}%`;
    conds.push(or(ilike(printJobs.id, like), ilike(printJobs.customerRef, like), ilike(printJobs.fileName, like)));
  }
  const status = sp.get("status");
  if (status) conds.push(eq(printJobs.status, status));
  // Manual-review orders are mirrored as status 'failed' with errorCode 'manual_review' (see orders.ts mirror).
  const manualReview = sp.get("manualReview") === "1";
  if (manualReview) conds.push(eq(printJobs.status, "failed"), eq(printJobs.errorCode, "manual_review"));
  const payment = sp.get("payment");
  if (payment) conds.push(payment === "refunded" ? inArray(printJobs.paymentStatus, ["refunded", "partially_refunded"]) : eq(printJobs.paymentStatus, payment));
  const mode = sp.get("mode");
  if (mode === "bw" || mode === "color") conds.push(eq(printJobs.colorMode, mode));
  const printer = sp.get("printer");
  if (printer) conds.push(eq(printJobs.printerId, printer));
  if (sp.get("from") || sp.get("to")) {
    const { from, to } = dateRange(sp, 30);
    conds.push(gte(printJobs.createdAt, from), lt(printJobs.createdAt, to));
  }
  const where = conds.length ? and(...conds) : undefined;
  const sortKey = (sp.get("sort") ?? "created") as keyof typeof SORTS;
  const col = SORTS[sortKey] ?? SORTS.created;
  const order = sp.get("dir") === "asc" ? asc(col) : desc(col);

  const rows = await db
    .select({ ...getTableColumns(printJobs), refundedPaise: sql<number>`(select coalesce(sum(p.refunded_paise),0)::int from payments p where p.job_id = "print_jobs"."id")` })
    .from(printJobs).where(where).orderBy(order, desc(printJobs.id)).limit(size).offset(offset);
  const [{ total }] = await db.select({ total: count() }).from(printJobs).where(where);
  const counts = await db.select({ status: printJobs.status, n: count() }).from(printJobs).groupBy(printJobs.status);
  const [{ manualN }] = await db
    .select({ manualN: count() })
    .from(printJobs)
    .where(and(eq(printJobs.status, "failed"), eq(printJobs.errorCode, "manual_review")));
  // `manual_review` is an additive, overlapping count (these jobs are also counted under `failed`).
  return { rows, total, page, size, statusCounts: { ...Object.fromEntries(counts.map((c) => [c.status, c.n])), manual_review: manualN } };
});
