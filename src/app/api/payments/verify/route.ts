/**
 * POST /api/payments/verify
 *
 * Asks Cashfree (server-side) whether the order is paid and, only if the gateway says
 * SUCCESS with the exact server-computed amount in INR, settles it (PIN issued once).
 * NOTHING in the request body is proof of payment.
 *
 * Simulation is decided on the server only: isSimulationEnabled() (NODE_ENV != production
 * AND ALLOW_PAYMENT_SIMULATION=true) AND the order is a simulation order (sim_ id) or
 * Cashfree is not configured. The body's `isSimulation` flag can only *ask* for simulation
 * when that gate is already open; it can never open it.
 *
 * Gateway docs: https://www.cashfree.com/docs/api-reference/payments/latest/payments/get-payments-for-order
 */
import "server-only";
import { randomBytes } from "crypto";
import { findByToken, logAuditEvent, settleConfirmedPayment, toPublic } from "@/lib/server/orders";
import { isCashfreeConfigured } from "@/lib/server/cashfree";
import { confirmAndSettleOrder } from "@/lib/server/reconciliation";
import { canMarkPaid } from "@/lib/server/security";
import { expectedPaise, isSimulationEnabled } from "@/lib/server/payments-core";

export const dynamic = "force-dynamic";

export async function POST(req: Request) {
  const { orderId, token, isSimulation, method } = (await req.json().catch(() => ({}))) as {
    orderId?: string;
    token?: string;
    isSimulation?: boolean;
    method?: string;
  };

  if (typeof orderId !== "string" || typeof token !== "string" || !orderId || !token) {
    return Response.json({ error: "orderId and token are required." }, { status: 400 });
  }

  const order = await findByToken(orderId, token);
  if (!order) {
    return Response.json({ error: "Order not found." }, { status: 404 });
  }

  // Anything already paid or further along (printing, completed, refunded...) is never re-verified.
  if (!canMarkPaid(order.status)) {
    return Response.json(toPublic(order, true));
  }

  const simOrder = order.cashfreeOrderId?.startsWith("sim_") || !isCashfreeConfigured();
  const wantsSim = simOrder || isSimulation === true;

  if (wantsSim) {
    if (!isSimulationEnabled()) {
      console.error("[verify] Simulated payment attempted while simulation is disabled");
      return Response.json(
        { error: "Simulated payments are disabled. Official Cashfree payment verification is required." },
        { status: 403 },
      );
    }

    const paymentId = `sim_pay_${randomBytes(6).toString("hex")}`;
    const { order: updated, transitioned } = await settleConfirmedPayment({
      orderId: order.orderId,
      paymentId,
      paymentMethod: typeof method === "string" ? method.slice(0, 32) : "test_gateway",
      amountPaise: expectedPaise(order),
      source: "simulation",
    });

    if (transitioned) {
      await logAuditEvent({
        eventType: "payment_success",
        orderId: order.orderId,
        details: { paymentId, amount: order.amount, mode: "test_simulation" },
      });
    }

    return Response.json(toPublic(updated, true));
  }

  if (!order.cashfreeOrderId) {
    return Response.json({ error: "No payment has been initiated for this order." }, { status: 409 });
  }

  try {
    const r = await confirmAndSettleOrder(order, "verify");

    if (r.state === "mismatch") {
      return Response.json({ error: "Payment amount could not be confirmed. Please contact the operator." }, { status: 409 });
    }
    if (r.state === "pending") {
      return Response.json(
        {
          error: "Payment has not been confirmed yet. If money was deducted, do not pay again: we will confirm it automatically.",
          pending: true,
          gatewayPaymentStatus: r.gatewayPaymentStatus,
        },
        { status: 402 },
      );
    }
    return Response.json(toPublic(r.order, true));
  } catch (err) {
    console.error("[verify] Cashfree verification failed:", (err as Error).name);
    return Response.json({ error: "Could not verify payment. Please wait a moment and try again." }, { status: 502 });
  }
}
