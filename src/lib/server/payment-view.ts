/**
 * What the payment sheet draws: the server-computed quote and which Cashfree mode the browser must use.
 * Sent with the new order, so the sheet is complete the moment it opens, and again by GET /api/payments/status.
 */
import "server-only";
import { cashfreeEnv, isCashfreeConfigured } from "@/lib/server/cashfree";
import type { PublicOrder } from "@/lib/server/orders";

export function paymentView(pub: PublicOrder) {
  const colourPages = pub.colorMode === "color" ? pub.totalPages : 0;
  return {
    quote: {
      documents: pub.docs.map((d) => ({ name: d.name, pages: d.pages, selected: d.selected, range: d.range })),
      copies: pub.copies,
      paperSize: pub.paperSize,
      sides: pub.sides,
      pagesPerSheet: pub.pagesPerSheet,
      physicalSheets: pub.physicalSheets,
      totalPages: pub.totalPages,
      // One colour mode per order: the other bucket is genuinely 0, not invented.
      colorMode: pub.colorMode,
      bwPages: pub.totalPages - colourPages,
      colourPages,
    },
    gatewayEnv: isCashfreeConfigured() ? cashfreeEnv() : null,
  };
}
