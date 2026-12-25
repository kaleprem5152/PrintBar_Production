import "server-only";
import { audit } from "@/lib/api";
import { authorizeAdmin } from "@/lib/server/admin-auth";
import { syncRefunds } from "@/lib/server/refund-gateway";

export const dynamic = "force-dynamic";

export async function POST() {
  const authz = await authorizeAdmin("refunds.manage");
  if (!authz.ok) return authz.res;

  try {
    const results = await syncRefunds({ scope: "all", days: 60 });
    await audit({ user: authz.user, ip: authz.ip }, "refund.sync", "refund", "*", results);
    return Response.json({ ok: true, syncedCount: results.updated, details: results });
  } catch (err) {
    return Response.json({ error: (err as Error).message }, { status: 500 });
  }
}

