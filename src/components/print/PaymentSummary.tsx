"use client";

import { rupees } from "@/lib/config";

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
 * Read-only order summary for the payment sheet: document list, total pages, black & white
 * vs colour pages and the final amount. Nothing here is priced or computed in the browser;
 * while the quote is still loading only the amount the order was created with is shown.
 */
export function PaymentSummary({
  orderId,
  amount,
  quote,
}: {
  orderId: string;
  amount: number;
  quote: PaymentQuote | null;
}) {
  return (
    <section aria-label="Order summary" className="rounded-2xl border border-line bg-white p-4">
      <div className="flex items-baseline justify-between gap-3">
        <h3 className="text-[12px] font-semibold uppercase tracking-wider text-mute">Order summary</h3>
        <span className="font-mono text-[12px] text-ink/70">{orderId}</span>
      </div>

      {quote ? (
        <>
          <ul className="mt-3 space-y-1.5 text-[13.5px]">
            {quote.documents.map((d, i) => (
              <li key={`${d.name}-${i}`} className="flex justify-between gap-3">
                <span className="min-w-0 truncate text-ink">{d.name}</span>
                <span className="shrink-0 tabular-nums text-mute">
                  {d.selected} {d.selected === 1 ? "page" : "pages"}
                </span>
              </li>
            ))}
          </ul>

          <dl className="mt-3 space-y-1.5 border-t border-line/70 pt-3 text-[13.5px]">
            <Row k="Copies" v={String(quote.copies)} />
            <Row k="Paper" v={`${quote.paperSize}, ${quote.sides === "double" ? "double-sided" : "single-sided"}`} />
            <Row k="Sheets" v={String(quote.physicalSheets)} />
            <Row k="Total pages to print" v={String(quote.totalPages)} strong />
            <Row k="Black & white pages" v={String(quote.bwPages)} />
            <Row k="Colour pages" v={String(quote.colourPages)} />
          </dl>
        </>
      ) : (
        <p className="mt-3 text-[13px] text-mute">Loading your order details…</p>
      )}

      <div className="mt-3 flex items-center justify-between border-t border-line/70 pt-3">
        <span className="text-[13px] font-semibold text-ink">Amount to pay</span>
        <span className="text-2xl font-bold tabular-nums tracking-tight text-ink">{rupees(amount)}</span>
      </div>
    </section>
  );
}

function Row({ k, v, strong }: { k: string; v: string; strong?: boolean }) {
  return (
    <div className="flex justify-between gap-3">
      <dt className="text-mute">{k}</dt>
      <dd className={`tabular-nums ${strong ? "font-semibold text-ink" : "text-ink/80"}`}>{v}</dd>
    </div>
  );
}
