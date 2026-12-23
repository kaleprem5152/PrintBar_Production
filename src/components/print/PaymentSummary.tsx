"use client";

import { JobTicket } from "./JobTicket";

/** Shape of `quote` returned by GET /api/payments/status. Every number is computed on the server. */
export type PaymentQuote = {
  documents: { name: string; pages: number; selected: number; range: string | null }[];
  copies: number;
  paperSize: string;
  sides: string;
  pagesPerSheet: number;
  physicalSheets: number;
  totalPages: number;
  colorMode: "bw" | "color";
  bwPages: number;
  colourPages: number;
};

/**
 * Read-only order summary for the payment sheet. Nothing here is priced or computed in the browser;
 * while the quote is still loading only the amount the order was created with is shown.
 */
export function PaymentSummary({ orderId, amount, quote }: { orderId: string; amount: number; quote: PaymentQuote | null }) {
  return <JobTicket orderId={orderId} amountLabel="Amount to pay" amount={amount} job={quote && { ...quote, sheets: quote.physicalSheets }} />;
}
