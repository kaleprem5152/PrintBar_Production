import "server-only";
import { authorizeAdmin } from "@/lib/server/admin-auth";
import { sweepOldFiles } from "@/lib/server/files";

export const dynamic = "force-dynamic";

export async function POST() {
  const authz = await authorizeAdmin("settings.manage");
  if (!authz.ok) return authz.res;

  try {
    const outcome = await sweepOldFiles();
    return Response.json({ ok: true, sweptFilesCount: outcome.swept });
  } catch (err) {
    return Response.json({ error: (err as Error).message }, { status: 500 });
  }
}

