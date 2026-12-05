import { findByOrderId, toPublic } from "@/lib/server/orders";
import { isCashfreeConfigured } from "@/lib/server/cashfree";
import { confirmAndSettleOrder } from "@/lib/server/reconciliation";
import { isProduction, orderTokenMatches } from "@/lib/server/security";

export const dynamic = "force-dynamic";

export async function GET(req: Request, ctx: { params: Promise<{ orderId: string }> }) {
  const { orderId } = await ctx.params;
  const k = new URL(req.url).searchParams.get("k");
  const o = await findByOrderId(orderId);
  if (!o) {
    return Response.json({ error: "Order not found." }, { status: 404 });
  }

  // The order token is required. It used to be skipped when `k` was absent,
  // which let anyone read any order's PIN by its (sequential) order id.
  // Demo orders are exempt only outside production.
  const demoBypass = o.isDemo && !isProduction();
  if (!demoBypass && !orderTokenMatches(k, o.token)) {
    return Response.json({ error: "Order not found." }, { status: 404 });
  }

  // A redirect back from Cashfree is NOT proof of payment: for an order still awaiting
  // payment we ask Cashfree, require SUCCESS and an exact amount match, then settle.
  if ((o.status === "pending_payment" || o.status === "payment_pending") && o.cashfreeOrderId && !o.cashfreeOrderId.startsWith("sim_") && isCashfreeConfigured()) {
    try {
      const r = await confirmAndSettleOrder(o, "poll");
      if (r.state === "settled") return Response.json(toPublic(r.order, true));
    } catch {
      // Cashfree/DB hiccup: return the current (unpaid) state; the webhook or reconciliation will settle it.
    }
  }

  return Response.json(toPublic(o, true));
}
