import "server-only";
import { createDefaultDeps, isCronAuthorized, runCleanup } from "@/lib/server/cleanup";

export const dynamic = "force-dynamic";
export const maxDuration = 120;

/**
 * Railway cron trigger. POST with `Authorization: Bearer $CRON_SECRET`.
 * Fails closed (401) when CRON_SECRET is unset or shorter than 16 chars.
 * Orphan deletion is OFF unless CLEANUP_ORPHAN_DELETE=true (or ?deleteOrphans=1).
 */
export async function POST(req: Request) {
  if (!isCronAuthorized(req.headers.get("authorization"))) {
    return Response.json({ error: "Unauthorized" }, { status: 401 });
  }
  const url = new URL(req.url);
  const deleteOrphans =
    url.searchParams.get("deleteOrphans") === "1" || process.env.CLEANUP_ORPHAN_DELETE === "true";
  try {
    const deps = await createDefaultDeps();
    const metrics = await runCleanup(deps, { deleteOrphans });
    return Response.json({ ok: true, metrics });
  } catch (err) {
    console.error(JSON.stringify({ svc: "cleanup", evt: "cleanup.crash", error: (err as Error).message }));
    return Response.json({ ok: false, error: "cleanup run failed" }, { status: 500 });
  }
}
