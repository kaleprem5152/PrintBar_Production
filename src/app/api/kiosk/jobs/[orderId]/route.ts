/**
 * GET  /api/kiosk/jobs/[orderId]  — Poll job status (kiosk polling during printing)
 * POST /api/kiosk/jobs/[orderId]  — Kiosk "Continue to print" tap: starts the print
 *
 * Only this tap moves the order paid -> pin_accepted, which is what the Pi agent claims, opens the flap for and prints.
 * It works only on the kiosk where the PIN was just entered. It is a compare-and-set on `paid`, so a second tap or a
 * retry after a lost answer changes nothing: it reports the current state and never rewinds or repeats a job.
 */
import { findByOrderId, toPublic, getKioskState, transitionOrder, updateOrderStatus } from "@/lib/server/orders";
import { announceJob } from "@/lib/server/job-signal";
import { isProduction } from "@/lib/server/security";
import { requireKioskSession } from "@/lib/server/kiosk-identity";
import { IN_PIPELINE, ownedByDevice, pinVerifiedOnDevice } from "@/lib/server/kiosk-order-access";

export const dynamic = "force-dynamic";

export async function GET(_req: Request, ctx: { params: Promise<{ orderId: string }> }) {
  const gate = await requireKioskSession();
  if (!gate.ok) return gate.res;
  const { orderId } = await ctx.params;
  const o = await findByOrderId(orderId);
  if (!o || !ownedByDevice(o, gate.session.deviceId)) return Response.json({ error: "not_found" }, { status: 404 });
  return Response.json(toPublic(o, false));
}

export async function POST(_req: Request, ctx: { params: Promise<{ orderId: string }> }) {
  const gate = await requireKioskSession();
  if (!gate.ok) return gate.res;
  const { deviceId } = gate.session;
  const { orderId } = await ctx.params;
  let o = await findByOrderId(orderId);
  const allowed = !!o && (o.status === "paid" ? await pinVerifiedOnDevice(o.orderId, deviceId) : ownedByDevice(o, deviceId));
  if (!o || !allowed) return Response.json({ error: "not_found" }, { status: 404 });

  const printerState = await getKioskState(deviceId);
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

  if (o.status === "paid") {
    const moved = await transitionOrder({
      orderId: o.orderId,
      to: "pin_accepted",
      from: ["paid"],
      actor: `kiosk:${deviceId}`,
      reason: "print_confirmed",
      set: { deviceId }, // the agent claims by device id: it prints where the customer stands
    });
    if (moved.ok && !moved.noop) announceJob();
    o = moved.ok ? moved.order : await findByOrderId(orderId);
    if (!o || !ownedByDevice(o, deviceId)) return Response.json({ error: "not_found" }, { status: 404 });
  }

  if (!IN_PIPELINE.has(o.status)) {
    return Response.json({ error: "not_ready" }, { status: 409 });
  }

  // From here on the agent drives all transitions.
  return Response.json(toPublic(o, false));
}
