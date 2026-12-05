import "server-only";
import { authorizeAdmin } from "@/lib/server/admin-auth";
import { createDefaultDeps, getCleanupSummary, runCleanup } from "@/lib/server/cleanup";

export const dynamic = "force-dynamic";

/** Real cleanup counts for the admin screen (no side effects). */
export async function GET() {
  const authz = await authorizeAdmin("settings.manage");
  if (!authz.ok) return authz.res;
  try {
    return Response.json({ ok: true, summary: await getCleanupSummary() });
  } catch (err) {
    return Response.json({ error: (err as Error).message }, { status: 500 });
  }
}

/** Manual run. Orphans are dry-run here; use ?deleteOrphans=1 to delete clearly-orphaned objects. */
export async function POST(req: Request) {
  const authz = await authorizeAdmin("settings.manage");
  if (!authz.ok) return authz.res;
  try {
    const deleteOrphans = new URL(req.url).searchParams.get("deleteOrphans") === "1";
    const metrics = await runCleanup(await createDefaultDeps(), { deleteOrphans });
    return Response.json({
      ok: true,
      sweptFilesCount: metrics.deleted,
      metrics,
    });
  } catch (err) {
    return Response.json({ error: (err as Error).message }, { status: 500 });
  }
}
