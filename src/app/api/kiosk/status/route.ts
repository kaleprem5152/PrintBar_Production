import { DEVICE_ID } from "@/lib/config";
import { ensureSeed, getKioskState, setDemoStateOverride } from "@/lib/server/orders";
import { isProduction } from "@/lib/server/security";

export const dynamic = "force-dynamic";

const VALID = ["ready", "offline", "paper_out", "paper_jam", "error"];

export async function GET() {
  await ensureSeed();
  const state = await getKioskState(DEVICE_ID);
  return Response.json({ state });
}

/**
 * Demo / prototype control for the /demo page only. It is unauthenticated, so it is
 * disabled in production: real printer state comes from the device heartbeat.
 */
export async function POST(req: Request) {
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
