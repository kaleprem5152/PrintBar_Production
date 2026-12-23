import { sql } from "drizzle-orm";
import { db } from "@/db";
import { devices } from "@/db/schema";
import { authorizeAdmin } from "@/lib/server/admin-auth";

export const dynamic = "force-dynamic";

const PAID_STATUSES = ["paid", "pin_accepted", "queued", "claimed", "processing", "printing", "fallback_pending", "fallback_printing", "completed"];
const ACTIVE_STATUSES = ["queued", "claimed", "processing", "printing", "fallback_pending", "fallback_printing"];

/**
 * Aggregated in SQL (one grouped query) instead of loading every order into memory.
 * Response shape is unchanged. Semantics match the previous in-memory loop:
 *  - revenue/pages count only paid-or-later statuses; pages = pages_printed, else pages_to_print when 0.
 *  - "today" is the server's local calendar day, as before.
 */
export async function GET() {
  const authz = await authorizeAdmin("overview.view");
  if (!authz.ok) return authz.res;

  try {
    const now = new Date();
    const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).toISOString();

    const agg = await db.execute(sql`
      SELECT
        count(*)                                                                        AS total_jobs,
        coalesce(sum(amount)  FILTER (WHERE status::text = ANY(${sql.param(PAID_STATUSES)}::text[])), 0)    AS total_revenue,
        coalesce(sum(amount)  FILTER (WHERE status::text = ANY(${sql.param(PAID_STATUSES)}::text[]) AND paid_at >= ${startOfToday}::timestamptz), 0) AS today_revenue,
        coalesce(sum(CASE WHEN pages_printed <> 0 THEN pages_printed ELSE pages_to_print END)
                 FILTER (WHERE status::text = ANY(${sql.param(PAID_STATUSES)}::text[]) AND color_mode::text = 'color'), 0) AS color_pages,
        coalesce(sum(CASE WHEN pages_printed <> 0 THEN pages_printed ELSE pages_to_print END)
                 FILTER (WHERE status::text = ANY(${sql.param(PAID_STATUSES)}::text[]) AND color_mode::text <> 'color'), 0) AS bw_pages,
        count(*) FILTER (WHERE status::text = 'completed')                              AS completed_jobs,
        count(*) FILTER (WHERE status::text = 'failed')                                 AS failed_jobs,
        count(*) FILTER (WHERE status::text = ANY(${sql.param(ACTIVE_STATUSES)}::text[]))                  AS active_jobs
      FROM orders`);
    const a = (agg.rows?.[0] ?? {}) as Record<string, string | number | null>;
    const n = (k: string) => Number(a[k] ?? 0);

    const allDevices = await db.select().from(devices);

    return Response.json({
      revenue: {
        total: n("total_revenue"),
        today: n("today_revenue"),
      },
      pages: {
        total: n("bw_pages") + n("color_pages"),
        bw: n("bw_pages"),
        color: n("color_pages"),
      },
      jobs: {
        total: n("total_jobs"),
        completed: n("completed_jobs"),
        active: n("active_jobs"),
        failed: n("failed_jobs"),
      },
      devices: allDevices.map((d) => ({
        id:              d.id,
        name:            d.name,
        location:        d.location,
        isActive:        d.isActive,
        kyoceraReady:    d.kyoceraReady,
        canonReady:      d.canonReady,
        kyoceraPaper:    d.kyoceraPaper ?? 250,
        canonPaper:      d.canonPaper ?? 250,
        paperReady:      d.paperReady ?? true,
        maintenanceMode: d.maintenanceMode,
        lastHeartbeat:   d.lastHeartbeat,
      })),
    });
  } catch (err) {
    console.error("[admin stats] error:", err);
    return Response.json({ error: "Failed to load stats." }, { status: 500 });
  }
}
