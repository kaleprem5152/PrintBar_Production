/**
 * POST /api/payments/verify
 *
 * Verifies payment for an order and issues collection PIN.
 * Supports both real Cashfree API verification and sandbox test simulation.
 */
import "server-only";
import { randomBytes } from "crypto";
import { findByToken, logAuditEvent, settleConfirmedPayment, toPublic } from "@/lib/server/orders";
import { isCashfreeConfigured } from "@/lib/server/cashfree";
import { confirmAndSettleOrder } from "@/lib/server/reconciliation";
import { canMarkPaid } from "@/lib/server/security";
import { expectedPaise } from "@/lib/server/payments-core";

export const dynamic = "force-dynamic";

export async function POST(req: Request) {
  const { orderId, token, isSimulation, method } = (await req.json().catch(() => ({}))) as {
    orderId?: string;
    token?:   string;
    isSimulation?: boolean;
    method?: string;
  };

  if (!orderId || !token) {
    return Response.json({ error: "orderId and token are required." }, { status: 400 });
  }

  const order = await findByToken(orderId, token);
  if (!order) {
    return Response.json({ error: "Order not found." }, { status: 404 });
  }

  // Already paid — return current state (idempotent)
  // Anything already paid or further along (printing, completed, refunded...) is never re-verified.
  if (!canMarkPaid(order.status)) {
    return Response.json(toPublic(order, true));
  }

  // Handle Simulation / Test Mode Payment
  const isSim = isSimulation || order.cashfreeOrderId?.startsWith("sim_") || !isCashfreeConfigured();
  const allowSimulation = process.env.NODE_ENV !== "production" && process.env.ALLOW_PAYMENT_SIMULATION === "true";

  if (isSim) {
    if (!allowSimulation) {
      console.error("[verify] Attempted simulated payment in production environment without explicit override");
      return Response.json(
        { error: "Simulated payments are strictly disabled in production. Official Cashfree payment verification required." },
        { status: 403 }
      );
    }

    const paymentId = `sim_pay_${randomBytes(6).toString("hex")}`;
    const { order: updated } = await settleConfirmedPayment({
      orderId: order.orderId,
      paymentId,
      paymentMethod: method ?? "test_gateway",
      amountPaise: expectedPaise(order),
      source: "simulation",
    });

    await logAuditEvent({
      eventType: "payment_success",
      orderId:   order.orderId,
      details:   { paymentId, amount: order.amount, mode: "test_simulation" },
    });

    return Response.json(toPublic(updated, true));
  }

  if (!order.cashfreeOrderId) {
    return Response.json({ error: "No payment has been initiated for this order." }, { status: 409 });
  }

  try {
    // The request body (and any redirect) is never proof of payment: ask Cashfree,
    // require SUCCESS + exact amount, then settle through the one-way guard.
    const r = await confirmAndSettleOrder(order, "verify");

    if (r.state === "mismatch") {
      return Response.json(
        { error: "Payment amount could not be confirmed. Please contact the operator." },
        { status: 409 }
      );
    }
    if (r.state === "pending") {
      return Response.json(
        { error: "Payment has not been confirmed yet. Please wait a moment and try again." },
        { status: 402 }
      );
    }
    return Response.json(toPublic(r.order, true));
  } catch (err) {
    console.error("[verify] Cashfree verification failed:", err);
    return Response.json(
      { error: "Could not verify payment. Please wait a moment and try again." },
      { status: 502 }
    );
  }
}
