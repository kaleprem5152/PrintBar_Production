/**
 * POST /api/kiosk/jobs/[orderId]/rating  { stars: 1..5 }
 * Saves the customer's rating of a finished print. Safe to repeat: the last rating of an order wins.
 */
import { findByOrderId } from "@/lib/server/orders";
import { requireKioskSession } from "@/lib/server/kiosk-identity";
import { ownedByDevice } from "@/lib/server/kiosk-order-access";
import { saveRating } from "@/lib/server/ratings";
import { parseStars } from "@/lib/rating";

export const dynamic = "force-dynamic";

export async function POST(req: Request, ctx: { params: Promise<{ orderId: string }> }) {
  const gate = await requireKioskSession();
  if (!gate.ok) return gate.res;

  const body = (await req.json().catch(() => null)) as { stars?: unknown } | null;
  const stars = parseStars(body?.stars);
  if (stars === null) return Response.json({ error: "invalid_stars" }, { status: 400 });

  const { orderId } = await ctx.params;
  const o = await findByOrderId(orderId);
  if (!o || !ownedByDevice(o, gate.session.deviceId)) return Response.json({ error: "not_found" }, { status: 404 });
  if (o.status !== "completed") return Response.json({ error: "not_completed" }, { status: 409 });

  try {
    await saveRating(o.orderId, gate.session.deviceId, stars);
  } catch (err) {
    console.error("[ratings] Could not save a rating (has drizzle/0004_order_ratings.sql been applied?):", err);
    return Response.json({ error: "unavailable" }, { status: 503 });
  }
  return Response.json({ ok: true, stars });
}
