import "server-only";
import { audit } from "@/lib/api";
import { authorizeAdmin } from "@/lib/server/admin-auth";
import { syncPendingRefunds } from "@/lib/server/refunds";

export const dynamic = "force-dynamic";

export async function POST() {
  const authz = await authorizeAdmin("refunds.manage");
  if (!authz.ok) return authz.res;

  try {
    const results = await syncPendingRefunds();
    await audit({ user: authz.user, ip: authz.ip }, "refund.sync", "refund", "*", { synced: results.synced });
    return Response.json({ ok: true, syncedCount: results.synced, details: results });
  } catch (err) {
    return Response.json({ error: (err as Error).message }, { status: 500 });
  }
}

