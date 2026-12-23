import { buildId } from "@/lib/server/build-id";
import { requireKioskSession } from "@/lib/server/kiosk-identity";
import { ensureSeed, getKioskState, setDemoStateOverride } from "@/lib/server/orders";
import { isProduction } from "@/lib/server/security";

export const dynamic = "force-dynamic";

const VALID = ["ready", "offline", "paper_out", "paper_jam", "error"];

export async function GET() {
  const gate = await requireKioskSession();
  if (!gate.ok) return gate.res;
  await ensureSeed();
  const state = await getKioskState(gate.session.deviceId);
  return Response.json({ state, build: buildId() });
}

/**
 * Demo / prototype control for the /demo page only. It is unauthenticated, so it is
 * disabled in production: real printer state comes from the device heartbeat.
 */
export async function POST(req: Request) {
  const gate = await requireKioskSession();
  if (!gate.ok) return gate.res;
  if (isProduction()) {
    return Response.json({ error: "Not available" }, { status: 403 });
  }
  await ensureSeed();
  const { state } = (await req.json().catch(() => ({}))) as { state?: string };
  if (!state || !VALID.includes(state)) {
    return Response.json({ error: "Invalid state" }, { status: 400 });
  }
  setDemoStateOverride(state);
  return Response.json({ state });
}
