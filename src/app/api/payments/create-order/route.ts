/**
 * POST /api/payments/create-order
 *
 * Returns a Cashfree payment session for a PrintBar order, creating the gateway order
 * AT MOST ONCE per internal order:
 *   - Gateway order_id == internal order id, and Cashfree rejects a duplicate order_id with
 *     409 order_already_exists (Create Order doc). So refresh / retry / double click / two
 *     tabs / a create that timed out all converge on Get Order and REUSE the existing
 *     payment_session_id while the gateway order is ACTIVE.
 *   - PAID at the gateway -> settled through confirmAndSettleOrder (never a new order).
 *   - EXPIRED / TERMINATED -> explicit `expired` answer, no second gateway order.
 * Docs:
 *   https://www.cashfree.com/docs/api-reference/payments/latest/orders/create
 *   https://www.cashfree.com/docs/api-reference/payments/latest/orders/get
 *
 * If Cashfree credentials are not configured, a simulation session is returned ONLY when
 * isSimulationEnabled() (non-production AND ALLOW_PAYMENT_SIMULATION=true).
 */
import "server-only";
import { findByToken, updateOrderPaymentState, logAuditEvent } from "@/lib/server/orders";
import {
  CashfreeApiError,
  cashfreeEnv,
  checkoutUrlFor,
  createCashfreeOrder,
  findCashfreeOrder,
  isCashfreeConfigured,
  isUpiDirectEnabled,
  terminateCashfreeOrder,
} from "@/lib/server/cashfree";
import { confirmAndSettleOrder } from "@/lib/server/reconciliation";
import { canMarkPaid } from "@/lib/server/security";
import {
  CashfreeNetworkError,
  decideSessionAction,
  derivePaymentUiState,
  expectedPaise,
  gatewayExpiryFor,
  isSimulationEnabled,
  type GatewayOrderSnapshot,
} from "@/lib/server/payments-core";

export const dynamic = "force-dynamic";

export async function POST(req: Request) {
  const { orderId, token } = (await req.json().catch(() => ({}))) as {
    orderId?: string;
    token?: string;
  };

  if (typeof orderId !== "string" || typeof token !== "string" || !orderId || !token) {
    return Response.json({ error: "orderId and token are required." }, { status: 400 });
  }

  const order = await findByToken(orderId, token);
  if (!order) {
    return Response.json({ error: "Order not found." }, { status: 404 });
  }

  // Not payable any more: never touch the gateway or reset the order's status.
  if (!canMarkPaid(order.status)) {
    const ui = derivePaymentUiState(order.status);
    if (ui === "success") return Response.json({ orderId: order.orderId, paid: true, amount: order.amount });
    return Response.json({ error: "This order can no longer be paid.", state: ui }, { status: 409 });
  }

  // Check paper availability before accepting payment
  try {
    const { db } = await import("@/db");
    const { devices, kiosks, printers } = await import("@/db/schema");
    const { eq } = await import("drizzle-orm");
    const { DEVICE_ID, KIOSK_ID } = await import("@/lib/config");

    // KNOWN LIMIT (single-kiosk assumption): readiness is checked against the configured DEVICE_ID / KIOSK_ID, not the
    // device that will print this order. orders.device_id is only bound when the PIN is accepted at a kiosk (verify-pin),
    // so at payment time the order has NO target device; with several kiosks this would have to check the
    // fleet (any ready kiosk), which needs a product decision. Use the order's device when it is already set.
    // Do not take money for a kiosk that cannot print: kiosk maintenance / printing paused,
    // or every printer paused (admin console flags).
    const [kiosk] = await db.select().from(kiosks).where(eq(kiosks.id, KIOSK_ID)).limit(1);
    if (kiosk && (kiosk.maintenance || kiosk.printingPaused)) {
      return Response.json(
        { error: "This kiosk is not accepting print jobs right now. Payment cannot be accepted at this time." },
        { status: 503 },
      );
    }
    const kioskPrinters = await db.select().from(printers).where(eq(printers.kioskId, KIOSK_ID));
    if (kioskPrinters.length > 0 && kioskPrinters.every((p) => p.paused)) {
      return Response.json({ error: "Printing is paused on this kiosk. Payment cannot be accepted at this time." }, { status: 503 });
    }

    const [dev] = await db.select().from(devices).where(eq(devices.id, order.deviceId ?? DEVICE_ID)).limit(1);
    if (dev) {
      if (dev.maintenanceMode) {
        return Response.json(
          { error: "The kiosk is currently in maintenance mode. Payment cannot be accepted at this time." },
          { status: 503 },
        );
      }

      const sheetsNeeded = order.physicalSheets || Math.max(1, Math.ceil(order.pagesToPrint / (order.pagesPerSheet || 1)));
      const kyoceraPaper = dev.kyoceraPaper ?? 0;
      const canonPaper = dev.canonPaper ?? 0;

      if (!dev.paperReady || (kyoceraPaper <= 0 && canonPaper <= 0)) {
        return Response.json(
          { error: "The kiosk is completely out of paper. Please ask the kiosk operator to refill paper." },
          { status: 503 },
        );
      }

      if (order.colorMode === "color" && canonPaper < sheetsNeeded) {
        return Response.json(
          { error: `The colour printer does not have enough paper for this job (available: ${canonPaper} sheets, required: ${sheetsNeeded} sheets). Please contact the operator.` },
          { status: 503 },
        );
      }

      if (order.colorMode === "bw" && kyoceraPaper < sheetsNeeded && canonPaper < sheetsNeeded) {
        return Response.json(
          { error: `The kiosk does not have enough paper for this job (required: ${sheetsNeeded} sheets). Please contact the operator.` },
          { status: 503 },
        );
      }
    }
  } catch (err) {
    // Fail closed: if we cannot confirm the kiosk can print, do not take money.
    console.error("[create-order] kiosk readiness check failed:", (err as Error).message);
    return Response.json({ error: "Could not confirm the kiosk is ready. Please try again in a moment." }, { status: 503 });
  }

  const allowSimulation = isSimulationEnabled();

  if (!isCashfreeConfigured()) {
    if (!allowSimulation) {
      console.error("[create-order] Cashfree credentials are not configured");
      return Response.json(
        { error: "Cashfree payment gateway is not configured or unavailable. Please contact the kiosk administrator." },
        { status: 503 },
      );
    }

    const simCfOrderId = `sim_${order.orderId}`;
    if (order.cashfreeOrderId !== simCfOrderId || order.status === "created") {
      await updateOrderPaymentState({ orderId: order.orderId, cashfreeOrderId: simCfOrderId, status: "pending_payment" });
      await logAuditEvent({
        eventType: "payment_initiated",
        orderId: order.orderId,
        details: { cfOrderId: simCfOrderId, amount: order.amount, mode: "simulation" },
      });
    }

    return Response.json({
      cfOrderId: simCfOrderId,
      sessionId: `sim_sess_${order.orderId}`,
      orderId: order.orderId,
      amount: order.amount,
      isConfigured: false,
      isSimulation: true,
      isSimulationAllowed: true,
      env: "sandbox",
    });
  }

  const amountRupees = expectedPaise(order) / 100;
  const respondSession = (sessionId: string, expiresAt: string, reused: boolean) =>
    Response.json({
      cfOrderId: order.cashfreeOrderId ?? undefined,
      sessionId,
      checkoutUrl: checkoutUrlFor(sessionId),
      orderId: order.orderId,
      amount: order.amount,
      expiresAt,
      reused,
      isConfigured: true,
      isSimulation: false,
      isSimulationAllowed: allowSimulation,
      upiDirect: isUpiDirectEnabled(),
      env: cashfreeEnv(),
    });

  try {
    // 1) Does a gateway order already exist for this internal order?
    let existing: GatewayOrderSnapshot | null = null;
    if (order.cashfreeOrderId && !order.cashfreeOrderId.startsWith("sim_")) {
      existing = await findCashfreeOrder(order.orderId);
    }

    // 2) No: create it. A duplicate (409) or a timeout means it may already exist, so ask the gateway.
    if (!existing) {
      // Gateway expiry = min(now + 20 min, created_at + 30 min): an order created long ago must not stay payable
      // beyond the 30-minute unpaid-document deletion rule. Too little window left -> no gateway order at all.
      const win = gatewayExpiryFor(order.createdAt, Date.now());
      if (win.expired) {
        return Response.json(
          { error: "This payment session has expired. Nothing was charged. Go back and place the order again.", state: "expired" },
          { status: 410 },
        );
      }
      try {
        const cfOrder = await createCashfreeOrder({ internalOrderId: order.orderId, amount: amountRupees, token: order.token, expiresAt: win.expiresAt });
        await updateOrderPaymentState({ orderId: order.orderId, cashfreeOrderId: cfOrder.cfOrderId, status: "pending_payment" });
        await logAuditEvent({
          eventType: "payment_initiated",
          orderId: order.orderId,
          details: { cfOrderId: cfOrder.cfOrderId, amount: order.amount },
        });
        return Response.json({
          cfOrderId: cfOrder.cfOrderId,
          sessionId: cfOrder.sessionId,
          checkoutUrl: cfOrder.checkoutUrl,
          orderId: order.orderId,
          amount: order.amount,
          expiresAt: cfOrder.expiresAt,
          reused: false,
          isConfigured: true,
          isSimulation: false,
          isSimulationAllowed: allowSimulation,
          upiDirect: isUpiDirectEnabled(),
          env: cashfreeEnv(),
        });
      } catch (err) {
        const duplicate = err instanceof CashfreeApiError && err.status === 409;
        const maybeCreated = err instanceof CashfreeNetworkError;
        if (!duplicate && !maybeCreated) throw err;
        existing = await findCashfreeOrder(order.orderId);
        if (!existing) {
          return Response.json(
            { error: "The payment gateway did not respond in time. Nothing was charged. Please try again." },
            { status: 504 },
          );
        }
      }
    }

    // 3) Reuse / settle / expire according to the gateway's own state.
    if (!order.cashfreeOrderId && existing.cfOrderId) {
      await updateOrderPaymentState({ orderId: order.orderId, cashfreeOrderId: existing.cfOrderId, status: "pending_payment" });
    }
    const decision = decideSessionAction(existing, order, Date.now());
    switch (decision.action) {
      case "reuse":
        return respondSession(decision.sessionId, decision.expiresAt, true);
      case "check_paid": {
        const r = await confirmAndSettleOrder(order, "verify");
        if (r.state === "settled") return Response.json({ orderId: order.orderId, paid: true, amount: order.amount });
        if (r.state === "mismatch") {
          return Response.json({ error: "Payment amount could not be confirmed. Please contact the operator." }, { status: 409 });
        }
        return Response.json(
          { error: "Your payment is being confirmed. Do not pay again; this page will update automatically.", state: "pending", confirming: true },
          { status: 202 },
        );
      }
      case "expired":
        if (decision.terminate) {
          // Window over but the gateway order is still ACTIVE: close it (best effort, audited).
          const t = await terminateCashfreeOrder(order.orderId);
          await logAuditEvent({
            eventType: "payment_failed",
            orderId: order.orderId,
            details: { reason: "payable_window_elapsed", terminateRequested: t.requested, gatewayStatus: t.orderStatus ?? null, error: t.error ?? null },
          });
        }
        return Response.json(
          { error: "This payment session has expired. Nothing was charged. Go back and place the order again.", state: "expired" },
          { status: 410 },
        );
      case "amount_mismatch":
        console.error(`[create-order] Gateway order amount differs from the stored order for ${order.orderId}`);
        return Response.json({ error: "Payment could not be started for this order. Please contact the operator." }, { status: 409 });
      default:
        return Response.json({ error: "Payment gateway returned an unusable session. Please try again." }, { status: 502 });
    }
  } catch (err) {
    console.error("[create-order] Cashfree order handling failed:", (err as Error).name, (err as Error).message);
    return Response.json({ error: "Payment gateway temporarily unavailable. Please try again." }, { status: 502 });
  }
}
