import { eq } from "drizzle-orm";
import { db } from "@/db";
import { refundTransactions } from "@/db/schema";
import { ApiError, audit, int, oneOf, pageParams, route } from "@/lib/api";
import { reconcileRefund } from "@/lib/refunds";
import { syncOrderRefunds } from "@/lib/server/refund-gateway";
import { countRefunds, listRefunds } from "@/lib/server/refund-ledger";

export const dynamic = "force-dynamic";

export const GET = route("payments.view", async ({ req }) => {
  const sp = req.nextUrl.searchParams;
  const { page, size, offset } = pageParams(sp);
  const filter = { status: sp.get("status") || undefined, q: sp.get("q")?.trim() || undefined };
  const [rows, total] = await Promise.all([listRefunds(filter, { limit: size, offset }), countRefunds(filter)]);
  return { rows, total, page, size };
});

/** Reconcile a refund against Cashfree. This is the only manual path that can move a refund forward. */
export const POST = route("refunds.manage", async ({ user, ip, body }) => {
  const b = await body();
  oneOf(b.action, "action", ["reconcile"] as const);
  const id = int(b.id, "Refund id", { min: 1 });
  const ledger = oneOf(b.ledger ?? "admin", "ledger", ["admin", "auto"] as const);
  let r: { refundRef: string; status: string; gatewayStatus: string | null } | undefined;
  if (ledger === "admin") r = await reconcileRefund(id);
  else {
    const [row] = await db.select({ orderId: refundTransactions.orderId }).from(refundTransactions).where(eq(refundTransactions.id, id));
    if (!row) throw new ApiError(404, "Refund not found");
    try {
      await syncOrderRefunds(row.orderId, "reconcile");
    } catch (e) {
      throw new ApiError(502, `Gateway: ${(e as Error).message}`);
    }
    r = (await listRefunds({ jobId: row.orderId })).find((x) => x.ledger === "auto" && x.id === id);
  }
  if (!r) throw new ApiError(404, "Refund not found");
  await audit({ user, ip }, "refund.reconcile", "refund", r.refundRef, { status: r.status, gatewayStatus: r.gatewayStatus });
  return {
    ok: true,
    refund: r,
    message: r.status === "success" ? "Refund is complete (gateway-confirmed)." : r.status === "failed" ? "Gateway reports the refund failed." : `Still ${r.status} at the gateway.`,
  };
});
