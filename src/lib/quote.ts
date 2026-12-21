/* Pure, client-safe pricing logic (no DB imports). */
export type PricingConfig = {
  id?: number;
  bwPaise: number;
  colorPaise: number;
  duplexDiscountPct: number;
  minTxnPaise: number;
  config: {
    pagesPerSheet: number[];
    maxCopies: number;
    maxPages: number;
    singleSided: boolean;
    doubleSided: boolean;
  };
};

export const DEFAULT_PRICING: PricingConfig = {
  bwPaise: 200,
  colorPaise: 800,
  duplexDiscountPct: 0,
  minTxnPaise: 0,
  config: { pagesPerSheet: [1, 2, 4, 6], maxCopies: 50, maxPages: 200, singleSided: true, doubleSided: true },
};

export type QuoteInput = { pages: number; color: boolean; sided: "single" | "double"; pagesPerSheet: number; copies: number };

/** Limits published with the active price card (pricing_versions.config). */
export function limitErrors(p: PricingConfig, i: { pagesPerCopy: number; copies: number; sided: "single" | "double"; pagesPerSheet: number }): string[] {
  const errors: string[] = [];
  if (!(i.pagesPerCopy >= 1)) errors.push("Pages must be at least 1");
  if (i.pagesPerCopy > p.config.maxPages) errors.push(`Maximum ${p.config.maxPages} pages per job`);
  if (!p.config.pagesPerSheet.includes(i.pagesPerSheet)) errors.push(`${i.pagesPerSheet} pages per sheet is not offered`);
  if (i.sided === "single" && !p.config.singleSided) errors.push("Single-sided printing is disabled");
  if (i.sided === "double" && !p.config.doubleSided) errors.push("Double-sided printing is disabled");
  if (i.copies < 1 || i.copies > p.config.maxCopies) errors.push(`Copies must be between 1 and ${p.config.maxCopies}`);
  return errors;
}

export type SheetPrice = {
  physicalSheets: number;
  impressions: number;
  billableUnits: number;
  /** Paise per billable unit after the double-sided discount (integer). */
  ratePaise: number;
  subtotalPaise: number;
  totalPaise: number;
  minApplied: boolean;
};

/**
 * THE price formula (integer paise, no floats in the money path except one explicit rounding of the discount).
 * Used by the order route (what the customer is charged), /api/public/pricing and the admin preview,
 * so all three agree for the same pricing_versions row.
 *
 * Billing is per physical sheet by default (9 pages double-sided = 5 sheets). duplexDiscountPct, when non-zero,
 * further reduces the per-sheet rate of double-sided jobs (it is applied on top of the sheet saving).
 * `logicalPages` is the TOTAL across all copies.
 */
export function priceSheets(
  p: Pick<PricingConfig, "bwPaise" | "colorPaise" | "duplexDiscountPct" | "minTxnPaise">,
  i: { logicalPages: number; color: boolean; sided: "single" | "double"; pagesPerSheet: number; billing?: "per_sheet" | "per_side" },
): SheetPrice {
  const logical = Math.max(0, Math.floor(i.logicalPages));
  const n = Math.max(1, Math.floor(i.pagesPerSheet) || 1);
  const physicalSheets = logical === 0 ? 0 : Math.ceil(logical / (i.sided === "double" ? n * 2 : n));
  const impressions = i.sided === "double" ? Math.ceil(logical / n) : physicalSheets;
  const billableUnits = i.billing === "per_side" ? impressions : physicalSheets;
  const base = i.color ? p.colorPaise : p.bwPaise;
  const pct = Math.min(100, Math.max(0, p.duplexDiscountPct || 0));
  const ratePaise = i.sided === "double" && pct > 0 ? Math.round((base * (100 - pct)) / 100) : base;
  const subtotalPaise = billableUnits * ratePaise;
  const totalPaise = Math.max(subtotalPaise, p.minTxnPaise || 0);
  return { physicalSheets, impressions, billableUnits, ratePaise, subtotalPaise, totalPaise, minApplied: totalPaise > subtotalPaise };
}

/** Preview/public quote. Same formula as the charge (priceSheets); return shape kept for the admin UI. */
export function calcQuote(p: PricingConfig, i: QuoteInput) {
  const errors = limitErrors(p, { pagesPerCopy: i.pages, copies: i.copies, sided: i.sided, pagesPerSheet: i.pagesPerSheet });
  const printedPages = Math.max(0, i.pages) * Math.max(0, i.copies);
  const price = priceSheets(p, { logicalPages: printedPages, color: i.color, sided: i.sided, pagesPerSheet: i.pagesPerSheet });
  return {
    /** Paise per billed sheet (billing is per physical sheet; name kept for UI compatibility). */
    perPagePaise: price.ratePaise,
    printedPages,
    subtotalPaise: price.subtotalPaise,
    minApplied: price.minApplied,
    totalPaise: price.totalPaise,
    sheets: price.physicalSheets,
    valid: errors.length === 0,
    errors,
  };
}

