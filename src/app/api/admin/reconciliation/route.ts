import "server-only";
import { audit } from "@/lib/api";
import { authorizeAdmin } from "@/lib/server/admin-auth";
import { reconcilePendingOrders } from "@/lib/server/reconciliation";

export const dynamic = "force-dynamic";

export async function POST(req: Request) {
  const authz = await authorizeAdmin("refunds.manage");
  if (!authz.ok) return authz.res;

  try {
    const outcome = await reconcilePendingOrders();
    await audit({ user: authz.user, ip: authz.ip }, "reconciliation.run", "payment", "*", {
      checked: (outcome as { totalChecked?: number })?.totalChecked,
      reconciled: (outcome as { totalReconciled?: number })?.totalReconciled,
      markedFailed: (outcome as { totalMarkedFailed?: number })?.totalMarkedFailed,
    });
    return Response.json({
      ok: true,
      ...outcome,
    });
  } catch (err) {
    console.error("[reconciliation] Job execution failed:", err);
    return Response.json(
      { error: "Reconciliation failed: " + (err as Error).message },
      { status: 500 }
    );
  }
}

