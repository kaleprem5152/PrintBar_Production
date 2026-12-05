import { listRecentOrders } from "@/lib/server/orders";
import { authorizeAdmin } from "@/lib/server/admin-auth";

export const dynamic = "force-dynamic";

export async function GET(req: Request) {
  const authz = await authorizeAdmin("jobs.view");
  if (!authz.ok) return authz.res;

  const url = new URL(req.url);
  const limit = Math.min(100, parseInt(url.searchParams.get("limit") || "50", 10));

  try {
    const list = await listRecentOrders(limit);
    // Never hand out collection PINs or customer order tokens, even to admins.
    const safe = list.map(({ pin: _pin, pinHash: _pinHash, token: _token, ...rest }) => rest);
    return Response.json({ orders: safe });
  } catch (err) {
    console.error("[admin orders] error:", err);
    return Response.json({ error: "Failed to load orders." }, { status: 500 });
  }
}
