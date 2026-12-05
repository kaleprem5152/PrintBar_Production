/**
 * GET  /api/kiosk/jobs/[orderId]  — Poll job status (kiosk polling during printing)
 * POST /api/kiosk/jobs/[orderId]  — Kiosk "Print" tap: confirms the job is in the print pipeline
 *
 * The Pi agent claims an order as soon as its PIN is accepted (status `pin_accepted`),
 * so the kiosk tap must NOT change order state. It used to blindly set any order to
 * `queued` with no auth, which (a) let anyone on the internet rewrite order status and
 * (b) raced the agent's claim, orphaning jobs at 0% or rewinding finished ones.
 */
import { findByOrderId, toPublic, getKioskState, updateOrderStatus } from "@/lib/server/orders";
import { isProduction } from "@/lib/server/security";

export const dynamic = "force-dynamic";

const IN_PIPELINE = new Set([
  "pin_accepted",
  "queued",
  "claimed",
  "processing",
  "printing",
  "fallback_pending",
  "fallback_printing",
  "completed",
]);

export async function GET(_req: Request, ctx: { params: Promise<{ orderId: string }> }) {
  const { orderId } = await ctx.params;
  const o = await findByOrderId(orderId);
  if (!o) return Response.json({ error: "not_found" }, { status: 404 });
  return Response.json(toPublic(o, false));
}

export async function POST(_req: Request, ctx: { params: Promise<{ orderId: string }> }) {
  const { orderId } = await ctx.params;
  const o = await findByOrderId(orderId);
  if (!o) return Response.json({ error: "not_found" }, { status: 404 });

  const printerState = await getKioskState();
  if (printerState !== "ready") {
    return Response.json({ error: printerState }, { status: 409 });
  }

  // Simulated printer for local demos only.
  if (o.isDemo && !isProduction()) {
    o.status = "printing";
    o.printStartedAt = new Date();
    o.failureReason = null;
    o.updatedAt = new Date();
    await updateOrderStatus(o.orderId, "printing");
    return Response.json(toPublic(o, false));
  }

  if (!IN_PIPELINE.has(o.status)) {
    return Response.json({ error: "not_ready" }, { status: 409 });
  }

  // Read-only: report the current state; the agent drives all transitions.
  return Response.json(toPublic(o, false));
}
