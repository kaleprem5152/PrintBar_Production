/**
 * POST /api/payments/upi-session   { orderId, token, channel: "qrcode" | "link" }
 *
 * Starts a UPI payment (dynamic QR or app intent) on the order's EXISTING Cashfree session
 * through the Order Pay API. Opt-in: needs CASHFREE_ORDER_PAY_UPI=true, which should only be
 * set once Cashfree has enabled the S2S flag on the account (BLOCKED_EXTERNAL until then;
 * without it the sheet uses the hosted checkout modal).
 * Doc: https://www.cashfree.com/docs/api-reference/payments/latest/payments/order-pay
 *
 * Only UPI is handled here. Card data never touches this server (cards need Cashfree's
 * PCI DSS flag and go through the hosted checkout only).
 * Settlement is NOT done here: only the signed webhook / server-side verification settle.
 */
import "server-only";
import { findByToken } from "@/lib/server/orders";
import { findCashfreeOrder, isCashfreeConfigured, isUpiDirectEnabled, startCashfreeUpiPayment } from "@/lib/server/cashfree";
import { canMarkPaid } from "@/lib/server/security";
import { decideSessionAction } from "@/lib/server/payments-core";

export const dynamic = "force-dynamic";

const MIN_INTERVAL_MS = 5_000;
const lastStart = new Map<string, number>();

export async function POST(req: Request) {
  const { orderId, token, channel } = (await req.json().catch(() => ({}))) as {
    orderId?: string;
    token?: string;
    channel?: string;
  };
  if (typeof orderId !== "string" || typeof token !== "string" || !orderId || !token) {
    return Response.json({ error: "orderId and token are required." }, { status: 400 });
  }
  if (channel !== "qrcode" && channel !== "link") {
    return Response.json({ error: "Unsupported UPI channel." }, { status: 400 });
  }
  if (!isUpiDirectEnabled() || !isCashfreeConfigured()) {
    return Response.json({ error: "Direct UPI is not enabled. Use the secure checkout.", unavailable: true }, { status: 501 });
  }

  const order = await findByToken(orderId, token);
  if (!order) return Response.json({ error: "Order not found." }, { status: 404 });
  if (!canMarkPaid(order.status) || !order.cashfreeOrderId || order.cashfreeOrderId.startsWith("sim_")) {
    return Response.json({ error: "This order is not awaiting payment." }, { status: 409 });
  }

  const now = Date.now();
  const key = `${order.orderId}:${channel}`;
  if (now - (lastStart.get(key) ?? 0) < MIN_INTERVAL_MS) {
    return Response.json({ error: "Please wait a few seconds before trying again." }, { status: 429 });
  }
  lastStart.set(key, now);
  if (lastStart.size > 500) for (const [k, t] of lastStart) if (now - t > 60_000) lastStart.delete(k);

  try {
    const gw = await findCashfreeOrder(order.orderId);
    const decision = gw ? decideSessionAction(gw, order, now) : null;
    if (!decision || decision.action !== "reuse") {
      return Response.json({ error: "This payment session is no longer active.", state: decision?.action ?? "unknown" }, { status: 409 });
    }
    const r = await startCashfreeUpiPayment({ sessionId: decision.sessionId, channel });
    if (channel === "qrcode" && !r.qrImage) {
      return Response.json({ error: "A QR code could not be generated. Use the secure checkout instead.", unavailable: true }, { status: 502 });
    }
    if (channel === "link" && Object.keys(r.intentLinks).length === 0) {
      return Response.json({ error: "UPI app links could not be generated. Use the secure checkout instead.", unavailable: true }, { status: 502 });
    }
    return Response.json({ channel, qrImage: r.qrImage, intentLinks: r.intentLinks, expiresAt: decision.expiresAt });
  } catch (err) {
    console.error("[upi-session] failed:", (err as Error).name);
    return Response.json({ error: "Could not start UPI payment. Use the secure checkout instead.", unavailable: true }, { status: 502 });
  }
}
