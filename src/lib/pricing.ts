import { PRICING, type ColorMode, type Sides } from "./config";
import { DEFAULT_PRICING, priceSheets, type PricingConfig } from "./quote";

export { calcQuote, DEFAULT_PRICING, limitErrors, priceSheets } from "./quote";
export type { PricingConfig, QuoteInput } from "./quote";

export type PagesPerSheet = 1 | 2 | 4 | 6;

export type RangeResult = { count: number; error?: string };

/**
 * Parse a custom page range string like "1-5, 8, 11-13" against a document's total page count.
 */
export function parsePageRange(input: string | null | undefined, total: number): RangeResult {
  if (!input || !input.trim()) return { count: total };
  const set = new Set<number>();
  for (const raw of input.split(",")) {
    const part = raw.trim();
    if (!part) continue;
    const m = part.match(/^(\d+)(?:\s*-\s*(\d+))?$/);
    if (!m) return { count: 0, error: "Use a format like 1-5, 8, 11-13" };
    const a = parseInt(m[1], 10);
    const b = m[2] ? parseInt(m[2], 10) : a;
    if (a < 1 || b < a) return { count: 0, error: "Page ranges must go upward, e.g. 3-7" };
    if (b > total) return { count: 0, error: `This document has only ${total} page${total === 1 ? "" : "s"}` };
    for (let i = a; i <= b; i++) set.add(i);
  }
  if (set.size === 0) return { count: 0, error: "Enter at least one page" };
  return { count: set.size };
}

/** Set of 1-based page numbers selected by a range string (all pages when empty/invalid). */
export function expandRange(input: string | null | undefined, total: number): Set<number> {
  const all = new Set<number>();
  for (let i = 1; i <= total; i++) all.add(i);
  if (!input || !input.trim()) return all;
  if (parsePageRange(input, total).error) return all;
  const set = new Set<number>();
  for (const part of input.split(",")) {
    const m = part.trim().match(/^(\d+)(?:\s*-\s*(\d+))?$/);
    if (!m) continue;
    const a = parseInt(m[1], 10);
    const b = m[2] ? parseInt(m[2], 10) : a;
    for (let i = a; i <= b; i++) set.add(i);
  }
  return set;
}

export type QuoteDocInput = {
  name:   string;
  pages:  number;
  range?: string | null;
};

export type PricingConfigParams = {
  bwPerPage?:           number; // in Rupees (legacy client preview path)
  colorPerPage?:        number; // in Rupees (legacy client preview path)
  billingBasis?:        "per_sheet" | "per_side";
  minOrderAmount?:      number; // in Rupees
  duplexDiscountPaise?: number; // in paise
  /**
   * Authoritative price card (the active pricing_versions row). When present it wins over every
   * rupee field above and the charge is computed in integer paise.
   */
  pricing?:             PricingConfig & { id?: number };
};

export type PricingSnapshot = {
  bwRate:         number;
  colorRate:      number;
  billingBasis:   "per_sheet" | "per_side";
  minOrderAmount: number;
  calculatedAt:   string;
  /** Present when charged from pricing_versions: which row and the exact paise values. */
  pricingVersionId?:  number | null;
  bwPaise?:           number;
  colorPaise?:        number;
  duplexDiscountPct?: number;
  minTxnPaise?:       number;
  source?:            "pricing_versions" | "defaults" | "legacy_params";
};

export type DetailedQuote = {
  lines: Array<{
    name:          string;
    totalPages:    number;
    selectedPages: number;
    range:         string | null;
  }>;
  pagesPerCopy:        number;
  copies:              number;
  totalLogicalPages:   number;
  pagesPerSheet:       PagesPerSheet;
  sides:               Sides;
  colorMode:           ColorMode;
  physicalSheets:      number; // Actual paper sheets required
  impressions:         number; // Printed sides
  billingBasis:        "per_sheet" | "per_side";
  rate:                number; // in Rupees per unit
  ratePaise:           number;
  subtotalPaise:       number;
  totalPaise:          number;
  amount:              number; // Final payable in Rupees (integer)
  pricingSnapshot:     PricingSnapshot;
  error?:              string;
};

/**
 * Calculates physical sheets based on N-up and duplex configuration.
 *
 * Formula:
 *   - Single-sided: CEIL(Logical pages / N-up)
 *   - Double-sided: CEIL(Logical pages / (N-up * 2))
 */
export function calculatePhysicalSheets(
  logicalPages: number,
  pagesPerSheet: PagesPerSheet = 1,
  sides: Sides = "single"
): number {
  if (logicalPages <= 0) return 0;
  const n = pagesPerSheet || 1;
  const factor = sides === "double" ? n * 2 : n;
  return Math.ceil(logicalPages / factor);
}

/**
 * Authoritative central pricing engine.
 * Calculates exact physical sheets, billable units, and integer paise total.
 * Never uses floating-point arithmetic for money.
 */
export function calculatePrintQuote(
  docs: QuoteDocInput[],
  options: {
    copies?:        number;
    colorMode?:     ColorMode;
    sides?:         Sides;
    pagesPerSheet?: PagesPerSheet;
    config?:        PricingConfigParams;
  }
): DetailedQuote {
  const copies = Math.max(1, Math.min(99, options.copies ?? 1));
  const colorMode = options.colorMode === "color" ? "color" : "bw";
  const sides = options.sides === "double" ? "double" : "single";
  const pagesPerSheet = options.pagesPerSheet ?? 1;

  const cfg = options.config ?? {};
  const authoritative = cfg.pricing;
  // Rupee fields are only the legacy/client-preview path; the server charge passes `pricing` (paise).
  const bwPaise = authoritative ? authoritative.bwPaise : Math.round((cfg.bwPerPage ?? PRICING.bw) * 100);
  const colorPaise = authoritative ? authoritative.colorPaise : Math.round((cfg.colorPerPage ?? PRICING.color) * 100);
  const minOrderPaise = authoritative ? authoritative.minTxnPaise : Math.round((cfg.minOrderAmount ?? 2) * 100);
  const duplexDiscountPct = authoritative ? authoritative.duplexDiscountPct : 0;
  const bwRate = bwPaise / 100;
  const colorRate = colorPaise / 100;
  const billingBasis = cfg.billingBasis ?? "per_sheet";
  const minOrderAmount = minOrderPaise / 100;

  let error: string | undefined;

  const lines = docs.map((d) => {
    const r = parsePageRange(d.range, d.pages);
    if (r.error && !error) error = `${d.name}: ${r.error}`;
    return {
      name:          d.name,
      totalPages:    d.pages,
      selectedPages: r.count,
      range:         d.range ?? null,
    };
  });

  const pagesPerCopy = lines.reduce((acc, l) => acc + l.selectedPages, 0);
  const totalLogicalPages = pagesPerCopy * copies;

  // One shared formula (quote.ts priceSheets): sheets, impressions, billable units, integer paise.
  const price = priceSheets(
    { bwPaise, colorPaise, duplexDiscountPct, minTxnPaise: minOrderPaise },
    { logicalPages: totalLogicalPages, color: colorMode === "color", sided: sides, pagesPerSheet, billing: billingBasis },
  );
  const physicalSheets = price.physicalSheets;
  const impressions = price.impressions;
  const ratePaise = price.ratePaise;
  const applicableRateRupees = ratePaise / 100;
  const subtotalPaise = price.subtotalPaise;
  const totalPaise = price.totalPaise;
  const amountRupees = Math.round(totalPaise / 100);

  const pricingSnapshot: PricingSnapshot = {
    bwRate,
    colorRate,
    billingBasis,
    minOrderAmount,
    calculatedAt: new Date().toISOString(),
    ...(authoritative
      ? {
          pricingVersionId: authoritative.id ?? null,
          bwPaise,
          colorPaise,
          duplexDiscountPct,
          minTxnPaise: minOrderPaise,
          source: authoritative.id ? ("pricing_versions" as const) : ("defaults" as const),
        }
      : { source: "legacy_params" as const }),
  };

  return {
    lines,
    pagesPerCopy,
    copies,
    totalLogicalPages,
    pagesPerSheet,
    sides,
    colorMode,
    physicalSheets,
    impressions,
    billingBasis,
    rate: applicableRateRupees,
    ratePaise,
    subtotalPaise,
    totalPaise,
    amount: amountRupees,
    pricingSnapshot,
    error,
  };
}

/** Legacy signature adapter for backward compatibility */
export function buildQuote(
  docs: QuoteDocInput[],
  copies: number,
  mode: ColorMode,
  sides: Sides = "single",
  pagesPerSheet: PagesPerSheet = 1
): DetailedQuote {
  return calculatePrintQuote(docs, { copies, colorMode: mode, sides, pagesPerSheet });
}
