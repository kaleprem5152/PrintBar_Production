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
import { getStoredFile } from "@/lib/server/files";
import { imposeFile } from "@/lib/server/imposition";
import type { PagesPerSheet } from "@/lib/pricing";

export const dynamic = "force-dynamic";

type Params = { params: Promise<{ orderId: string; docId: string }> };

const MIME_MAP: Record<string, string> = {
  pdf:  "application/pdf",
  doc:  "application/msword",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  jpg:  "image/jpeg",
  jpeg: "image/jpeg",
  png:  "image/png",
};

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

  const stored = await getStoredFile(docId);
  if (!stored) {
    return Response.json({ error: "Document file no longer available on server." }, { status: 410 });
  }

  const ext = stored.ext.toLowerCase();

  // PDFs and pictures: serve the finished sheets (page range, pages per sheet, orientation applied).
  if (ext === "pdf" || ext === "jpg" || ext === "jpeg" || ext === "png") {
    try {
      const imposed = await imposeFile(new Uint8Array(stored.buffer), ext, {
        pagesPerSheet: (order.pagesPerSheet ?? 1) as PagesPerSheet,
        pageRange: docMeta.range,
        orientation: order.orientation,
        sides: order.sides,
      });

      return new Response(Buffer.from(imposed.pdfBytes), {
        status: 200,
        headers: {
          "Content-Type":        "application/pdf",
          "Content-Disposition": `attachment; filename="${encodeURIComponent(stored.meta.name.replace(/\.[^/.]+$/, ""))}.pdf"`,
          "Content-Length":       String(imposed.pdfBytes.length),
          "Cache-Control":       "no-store, no-cache, must-revalidate",
          // Tells the Pi agent the N-up layout is already applied (it must not apply it again).
          "X-PrintBar-Imposed":  "1",
        },
      });
    } catch (imposeErr) {
      console.warn(`[files] Imposition failed for ${docId}:`, (imposeErr as Error).message);
      // The original file is only a fair substitute when the customer changed nothing. With a page range, layout or
      // landscape it would print something they did not order, so refuse: nothing was printed yet and the agent
      // reports a pre-print failure, which refunds automatically.
      const plain = ext === "pdf" && !docMeta.range && (order.pagesPerSheet ?? 1) === 1 && order.orientation === "portrait";
      if (!plain) {
        return Response.json({ error: "This document could not be prepared with the chosen print settings." }, { status: 422 });
      }
    }
  }

  const mimeType = MIME_MAP[stored.ext] ?? "application/octet-stream";

  return new Response(new Uint8Array(stored.buffer), {
    status: 200,
    headers: {
      "Content-Type":        mimeType,
      "Content-Disposition": `attachment; filename="${encodeURIComponent(stored.meta.name)}"`,
      "Content-Length":       String(stored.buffer.length),
      "Cache-Control":       "no-store, no-cache, must-revalidate",
      // Original file, no imposition applied: the agent may apply N-up itself.
      "X-PrintBar-Imposed":  "0",
    },
  });
}
