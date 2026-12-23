/**
 * GET /api/device/jobs/[orderId]/files/[docId]
 *
 * Secure document download endpoint for the Raspberry Pi hardware agent.
 * Requires device HMAC-SHA256 authentication.
 * Only permits downloading files for orders assigned to this device.
 */
import "server-only";
import { and, eq, inArray, isNull, or } from "drizzle-orm";
import { db } from "@/db";
import { devicePrintJobs, orders } from "@/db/schema";
import { authenticateDevice } from "@/lib/server/device-auth";
import type { PrintFile } from "@/lib/server/print-cache";
import { PrintFileError, getPrintFile } from "@/lib/server/print-ready";

export const dynamic = "force-dynamic";

type Params = { params: Promise<{ orderId: string; docId: string }> };

export async function GET(req: Request, ctx: Params) {
  const auth = await authenticateDevice(req);
  if (!auth.ok) {
    return Response.json({ error: auth.error }, { status: 401 });
  }

  const { orderId, docId } = await ctx.params;

  const [order] = await db
    .select()
    .from(orders)
    .where(and(eq(orders.orderId, orderId), eq(orders.deviceId, auth.deviceId!)));

  if (!order) {
    return Response.json({ error: "Order not found or not assigned to this device." }, { status: 404 });
  }

  // Gate by CURRENT order status: documents are only served while the order is live on this device.
  // A cancelled / refunded / completed / parked order (or one whose PIN was never accepted) gets nothing,
  // even to its own device. Credentials are the signed request itself (HMAC + timestamp skew + one-time nonce).
  if (!["queued", "claimed", "processing", "printing", "fallback_pending", "fallback_printing"].includes(order.status)) {
    return Response.json({ error: "Order is not in a printable state." }, { status: 409 });
  }
  const [openAttempt] = await db
    .select({ id: devicePrintJobs.id })
    .from(devicePrintJobs)
    .where(
      and(
        eq(devicePrintJobs.orderId, orderId),
        eq(devicePrintJobs.deviceId, auth.deviceId!),
        inArray(devicePrintJobs.status, ["queued", "printing"]),
        or(isNull(devicePrintJobs.docId), eq(devicePrintJobs.docId, docId)),
      ),
    )
    .limit(1);
  if (!openAttempt) {
    return Response.json({ error: "No active print attempt for this document." }, { status: 409 });
  }

  // Validate that docId belongs to this order
  const orderDocs = order.docs as { id: string; name: string; range?: string | null }[];
  const docMeta = orderDocs.find((d) => d.id === docId);
  if (!docMeta) {
    return Response.json({ error: "Document not found in order." }, { status: 404 });
  }

  let file: PrintFile;
  try {
    file = await getPrintFile(order, docMeta);
  } catch (e) {
    if (e instanceof PrintFileError) return Response.json({ error: e.message }, { status: e.status });
    throw e;
  }

  return new Response(new Uint8Array(file.bytes), {
    status: 200,
    headers: {
      "Content-Type":        file.contentType,
      "Content-Disposition": `attachment; filename="${encodeURIComponent(file.name)}"`,
      "Content-Length":      String(file.bytes.byteLength),
      "Cache-Control":       "no-store, no-cache, must-revalidate",
      // "1": the N-up layout is already applied and the Pi agent must not apply it again. "0": original file.
      "X-PrintBar-Imposed":  file.imposed ? "1" : "0",
    },
  });
}
