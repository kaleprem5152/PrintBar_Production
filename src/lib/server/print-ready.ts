import "server-only";
import type { Orientation, Sides } from "@/lib/config";
import type { PagesPerSheet } from "@/lib/pricing";
import { getStoredFile } from "./files";
import { imposeFile } from "./imposition";
import { printCache, type PrintFile } from "./print-cache";
import { createSemaphore } from "./upload-core";

type PrintDoc = { id: string; range?: string | null };

type PrintOrder = {
  orderId: string;
  docs: PrintDoc[];
  pagesPerSheet: number | null;
  orientation: string;
  sides: string;
};

const MIME_MAP: Record<string, string> = {
  pdf:  "application/pdf",
  doc:  "application/msword",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  jpg:  "image/jpeg",
  jpeg: "image/jpeg",
  png:  "image/png",
};

/** Why a document cannot be printed; `status` is what the device file route answers. */
export class PrintFileError extends Error {
  constructor(readonly status: 410 | 422, message: string) {
    super(message);
  }
}

async function build(order: PrintOrder, doc: PrintDoc): Promise<PrintFile> {
  const stored = await getStoredFile(doc.id);
  if (!stored) throw new PrintFileError(410, "Document file no longer available on server.");
  const ext = stored.ext.toLowerCase();

  // PDFs and pictures: the finished sheets (page range, pages per sheet, orientation applied).
  if (ext === "pdf" || ext === "jpg" || ext === "jpeg" || ext === "png") {
    try {
      const imposed = await imposeFile(new Uint8Array(stored.buffer), ext, {
        pagesPerSheet: (order.pagesPerSheet ?? 1) as PagesPerSheet,
        pageRange: doc.range,
        orientation: order.orientation as Orientation,
        sides: order.sides as Sides,
      });
      return {
        bytes: imposed.pdfBytes,
        contentType: "application/pdf",
        name: `${stored.meta.name.replace(/\.[^/.]+$/, "")}.pdf`,
        imposed: true,
      };
    } catch (imposeErr) {
      console.warn(`[files] Imposition failed for ${doc.id}:`, (imposeErr as Error).message);
      // The original file is only a fair substitute when the customer changed nothing. With a page range, layout or
      // landscape it would print something they did not order, so refuse: nothing was printed yet and the agent
      // reports a pre-print failure, which refunds automatically.
      const plain = ext === "pdf" && !doc.range && (order.pagesPerSheet ?? 1) === 1 && order.orientation === "portrait";
      if (!plain) throw new PrintFileError(422, "This document could not be prepared with the chosen print settings.");
    }
  }

  return {
    bytes: new Uint8Array(stored.buffer),
    contentType: MIME_MAP[stored.ext] ?? "application/octet-stream",
    name: stored.meta.name,
    imposed: false,
  };
}

/** The file the printer receives, from memory when it was prepared ahead. */
export function getPrintFile(order: PrintOrder, doc: PrintDoc): Promise<PrintFile> {
  const variant = JSON.stringify([doc.range ?? "", order.pagesPerSheet ?? 1, order.orientation, order.sides]);
  return printCache.get(doc.id, variant, () => build(order, doc));
}

// Ahead-of-time work runs one file at a time, so it cannot crowd out requests that someone is waiting for.
const slot = createSemaphore(1, 60_000);

/** Prepares an order's files while the customer is still paying. Never throws; the file route retries any failure. */
export async function preparePrintFiles(order: PrintOrder): Promise<void> {
  for (const doc of order.docs) {
    try {
      await slot.acquire();
    } catch {
      return; // busy: this order is prepared on demand
    }
    try {
      await getPrintFile(order, doc);
    } catch (e) {
      console.warn(`[files] Could not prepare ${order.orderId} ahead of time:`, (e as Error).message);
    } finally {
      slot.release();
    }
  }
}
