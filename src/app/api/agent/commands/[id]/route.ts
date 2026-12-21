import { and, eq, inArray } from "drizzle-orm";
import type { NextRequest } from "next/server";
import { db } from "@/db";
import { deviceCommands } from "@/db/schema";
import { authenticateAgent } from "@/lib/agent";

export const dynamic = "force-dynamic";

export async function POST(req: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  const a = await authenticateAgent(req);
  if (!a.ok) return a.res;
  const { id } = await ctx.params;
  const cmdId = Number(id);
  if (!Number.isInteger(cmdId) || cmdId <= 0) return Response.json({ error: "Not found" }, { status: 404 });
  const b = (await req.json().catch(() => ({}))) as { status?: string; result?: string };
  if (!["succeeded", "failed"].includes(b.status ?? "")) return Response.json({ error: "status must be succeeded|failed" }, { status: 400 });
  // Only this device's own, delivered, not-yet-finished command can be acknowledged (a cancelled or
  // already-completed command can never be revived, and device B's id is simply "not found").
  const [row] = await db
    .update(deviceCommands)
    .set({ status: b.status!, result: String(b.result ?? "").slice(0, 500), completedAt: new Date() })
    .where(and(eq(deviceCommands.id, cmdId), eq(deviceCommands.kioskId, a.deviceId), inArray(deviceCommands.status, ["queued", "delivered"])))
    .returning();
  if (!row) return Response.json({ error: "Not found" }, { status: 404 });
  return Response.json({ ok: true });
}
