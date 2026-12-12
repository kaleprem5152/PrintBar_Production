/**
 * GET /api/payments/status?orderId=PB-...[&refresh=1]   with  Authorization: Bearer <order token>
 * (legacy: ?k=<order token> is still accepted for one release; it leaks into logs / Referer)
 *
 * Feeds the payment sheet: the server-computed quote (pages, colour mode, amount) and the
 * live payment state. The client never computes a price.
 *
 *  - Without `refresh`: reads LOCAL state only (cheap; the signed webhook updates it).
 *  - With `refresh=1`: also asks Cashfree (Get Payments + Get Order) through the same
 *    confirm-and-settle path as /api/payments/verify, throttled per order so a polling
 *    browser cannot hammer the gateway. A payment is only ever settled by that path.
 *
 * Never returns the PIN, a payment id or any gateway secret.
 */
import "server-only";
import { findByOrderId, toPublic } from "@/lib/server/orders";
import { findCashfreeOrder, isCashfreeConfigured, isUpiDirectEnabled } from "@/lib/server/cashfree";
import { confirmAndSettleOrder } from "@/lib/server/reconciliation";
import { isProduction, orderTokenMatches } from "@/lib/server/security";
import { derivePaymentUiState, expectedPaise, extractOrderToken, type GatewayOrderSnapshot } from "@/lib/server/payments-core";

export const dynamic = "force-dynamic";

const REFRESH_MIN_INTERVAL_MS = 3_000;
const lastRefresh = new Map<string, number>();

function pruneThrottle(now: number) {
  if (lastRefresh.size < 500) return;
  for (const [k, t] of lastRefresh) if (now - t > 60_000) lastRefresh.delete(k);
}

export async function GET(req: Request) {
  const url = new URL(req.url);
  const orderId = url.searchParams.get("orderId") ?? "";
  // Token: Authorization: Bearer / x-order-token header (preferred); ?k= still accepted for one release.
  // The URL (query included) is never logged here, and every answer carries Referrer-Policy: no-referrer.
  const k = extractOrderToken(req.headers, url.searchParams.get("k")).token;
  const refresh = url.searchParams.get("refresh") === "1";

  const o = orderId ? await findByOrderId(orderId) : null;
  const demoBypass = !!o?.isDemo && !isProduction();
  if (!o || (!demoBypass && !orderTokenMatches(k, o.token))) {
    return Response.json({ error: "Order not found." }, { status: 404, headers: { "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" } });
  }

  let order = o;
  let gateway: GatewayOrderSnapshot | null = null;
  let gatewayPaymentStatus = "";
  let gatewayUnreachable = false;
  let throttled = false;

  const gatewayOrder = !!order.cashfreeOrderId && !order.cashfreeOrderId.startsWith("sim_");
  if (refresh && gatewayOrder && isCashfreeConfigured() && derivePaymentUiState(order.status) !== "success") {
    const now = Date.now();
    pruneThrottle(now);
    if (now - (lastRefresh.get(order.orderId) ?? 0) < REFRESH_MIN_INTERVAL_MS) {
      throttled = true;
    } else {
      lastRefresh.set(order.orderId, now);
      try {
        const r = await confirmAndSettleOrder(order, "poll");
        if (r.state === "settled") order = r.order;
        else if (r.state === "pending") gatewayPaymentStatus = r.gatewayPaymentStatus;
        if (derivePaymentUiState(order.status) !== "success") gateway = await findCashfreeOrder(order.orderId);
      } catch {
        gatewayUnreachable = true; // reported honestly; the webhook / reconciliation still settle it
      }
    }
  }

  const pub = toPublic(order, false);
  const colourPages = pub.colorMode === "color" ? pub.totalPages : 0;
  const state = derivePaymentUiState(order.status, gateway?.orderStatus);

  return Response.json(
    {
      orderId: pub.orderId,
      state,
      status: order.status,
      currency: "INR",
      amount: pub.amount,
      amountPaise: expectedPaise(order),
      quote: {
        documents: pub.docs.map((d) => ({ name: d.name, pages: d.pages, selected: d.selected, range: d.range })),
        copies: pub.copies,
        paperSize: pub.paperSize,
        sides: pub.sides,
        pagesPerSheet: pub.pagesPerSheet,
        physicalSheets: pub.physicalSheets,
        totalPages: pub.totalPages,
        // One colour mode per order: the other bucket is genuinely 0, not invented.
        colorMode: pub.colorMode,
        bwPages: pub.totalPages - colourPages,
        colourPages,
      },
      session: gateway ? { status: gateway.orderStatus ?? "", expiresAt: gateway.expiresAt ?? null } : null,
      gatewayPaymentStatus,
      gatewayUnreachable,
      throttled,
      // Capability flag only (no secrets): lets the sheet offer UPI app / QR when Order Pay is enabled.
      upiDirect: isUpiDirectEnabled() && isCashfreeConfigured(),
    },
    { headers: { "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" } },
  );
}
