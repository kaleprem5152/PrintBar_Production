/**
 * POST /api/orders
 *
 * Creates a new print order from uploaded documents.
 * Pricing is strictly calculated server-side from server-stored metadata and the ACTIVE pricing_versions
 * row (src/lib/server/active-pricing.ts readChargePricing) — never from client input.
 * The legacy pricing_config table is no longer read for charging (kept in the schema for backward compatibility).
 */
import "server-only";
import { randomBytes } from "crypto";
import { after } from "next/server";
import type { OrderDoc } from "@/db/schema";
import { HARDWARE } from "@/lib/config";
import { calculatePrintQuote, limitErrors, type PagesPerSheet } from "@/lib/pricing";
import { readChargePricing } from "@/lib/server/active-pricing";
import { createOrderRecord, logAuditEvent, toPublic } from "@/lib/server/orders";
import { paymentView } from "@/lib/server/payment-view";
import { preparePrintFiles } from "@/lib/server/print-ready";
import { readMeta, type FileMeta } from "@/lib/server/files";
import { hashToken } from "@/lib/server/upload-core";
import { attachUploadsToOrder, draftOwnsDocs } from "@/lib/server/upload-store";

export const dynamic = "force-dynamic";

type Body = {
  draftToken?:    string;
  docs?:          { id: string; name: string; size: number; pages: number; range?: string | null; estimated?: boolean; kind?: string }[];
  copies?:        number;
  colorMode?:     string;
  paperSize?:     string;
  sides?:         string;
  orientation?:   string;
  pagesPerSheet?: number;
};

export async function POST(req: Request) {
  const b = (await req.json().catch(() => ({}))) as Body;

  if (!b.docs?.length || b.docs.length > HARDWARE.maxFiles) {
    return Response.json({ error: "Add at least one document." }, { status: 400 });
  }

  const copies = Math.floor(Number(b.copies));
  if (!(copies >= 1 && copies <= 99)) {
    return Response.json({ error: "Copies must be between 1 and 99." }, { status: 400 });
  }

  const colorMode: "bw" | "color" = b.colorMode === "color" ? "color" : "bw";
  if (b.colorMode !== "color" && b.colorMode !== "bw") {
    return Response.json({ error: "Choose a colour mode." }, { status: 400 });
  }

  const paperSize  = b.paperSize ?? "A4";
  const sides: "single" | "double" = b.sides === "double" ? "double" : "single";
  const orientation: "portrait" | "landscape" = b.orientation === "landscape" ? "landscape" : "portrait";
  const pagesPerSheet: PagesPerSheet = ([1, 2, 4, 6] as number[]).includes(Number(b.pagesPerSheet))
    ? (Number(b.pagesPerSheet) as PagesPerSheet)
    : 1;

  if (!HARDWARE.paperSizes.includes(paperSize)) {
    return Response.json({ error: "Paper size not supported by this kiosk." }, { status: 400 });
  }
  if (!HARDWARE.sides.includes(sides)) {
    return Response.json({ error: "Printing sides option not supported." }, { status: 400 });
  }
  if (!HARDWARE.orientations.includes(orientation)) {
    return Response.json({ error: "Orientation not supported." }, { status: 400 });
  }

  // Every document must belong to the caller's upload session (draft token), so one
  // customer can never order another customer's file even if its id leaks.
  if (typeof b.draftToken !== "string" || !/^[0-9a-f]{64}$/.test(b.draftToken)) {
    return Response.json({ error: "Your upload session expired. Please upload your documents again." }, { status: 409 });
  }
  if (!(await draftOwnsDocs(hashToken(b.draftToken), b.docs.map((d) => d.id)))) {
    return Response.json({ error: "These documents are not available. Please upload them again." }, { status: 409 });
  }

  // Page counts come from the server's own upload record — never trust client metadata
  const metas: FileMeta[] = [];
  const found = await Promise.all(b.docs.map((d) => readMeta(d.id)));
  for (const [i, d] of b.docs.entries()) {
    const meta = found[i];
    if (!meta) {
      return Response.json(
        { error: `${d.name} is no longer available. Please upload it again.` },
        { status: 409 }
      );
    }
    metas.push(meta);
  }

  // SINGLE SOURCE OF TRUTH: the active pricing_versions row (what the admin publishes and
  // /api/public/pricing serves). Read-only here; defaults (Rs2 B&W / Rs8 colour) only when no row exists.
  // If the database cannot be read we refuse to price (503) instead of silently charging a guess.
  let pricing: Awaited<ReturnType<typeof readChargePricing>>;
  try {
    pricing = await readChargePricing();
  } catch (err) {
    console.error("[orders] could not read active pricing:", (err as Error).message);
    return Response.json({ error: "Pricing is temporarily unavailable. Please try again in a moment." }, { status: 503 });
  }

  const quote = calculatePrintQuote(
    b.docs.map((d, i) => ({ name: metas[i].name, pages: metas[i].pages, range: d.range ?? null })),
    { copies, colorMode, sides, pagesPerSheet, config: { pricing, billingBasis: "per_sheet" } }
  );

  if (quote.error || quote.pagesPerCopy < 1) {
    return Response.json({ error: quote.error ?? "Select at least one page." }, { status: 400 });
  }

  // Limits published with the price card (max copies / pages, offered sheet layouts and sides).
  const limits = limitErrors(pricing, { pagesPerCopy: quote.pagesPerCopy, copies, sided: sides, pagesPerSheet: quote.pagesPerSheet });
  if (limits.length) {
    return Response.json({ error: limits[0] }, { status: 400 });
  }
  const hasEstimatedPages = metas.some((m) => m.estimated);

  const docs: OrderDoc[] = b.docs.map((d, i) => ({
    id:        d.id,
    name:      metas[i].name,
    size:      metas[i].size,
    pages:     metas[i].pages,
    selected:  quote.lines[i].selectedPages,
    range:     d.range?.trim() ? d.range.trim() : null,
    estimated: metas[i].estimated,
    kind:      metas[i].kind,
  }));

  const token = randomBytes(16).toString("hex");

  const row = await createOrderRecord({
    token,
    docs,
    pagesPerCopy:    quote.pagesPerCopy,
    copies,
    colorMode,
    paperSize,
    sides,
    orientation,
    pagesPerSheet:   quote.pagesPerSheet,
    physicalSheets:  quote.physicalSheets,
    billingBasis:    quote.billingBasis,
    amount:          quote.amount,
    amountPaise:     quote.totalPaise,
    // Integer rupees per billed sheet (column is integer; refunds.ts prorates from it). The exact paise
    // rate and price-card version are in pricingSnapshot / amountPaise (amountPaise is what Cashfree charges).
    rateApplied:     Math.max(1, Math.round(quote.ratePaise / 100)),
    pagesToPrint:    quote.totalLogicalPages,
    pricingSnapshot: quote.pricingSnapshot,
  });

  const orderId = row.orderId;
  await attachUploadsToOrder(orderId, b.docs.map((d) => d.id));

  await logAuditEvent({
    eventType: "order_created",
    orderId,
    details:   {
      pages: quote.totalLogicalPages,
      physicalSheets: quote.physicalSheets,
      pagesPerSheet: quote.pagesPerSheet,
      amount: quote.amount,
      colorMode,
      copies,
    },
  });

  // Build the printer's file while the customer pays and walks to the kiosk.
  after(() => preparePrintFiles({ orderId, docs, pagesPerSheet: quote.pagesPerSheet, orientation, sides }));

  return Response.json({
    orderId,
    token,
    amount: quote.amount,
    physicalSheets: quote.physicalSheets,
    pagesPerSheet: quote.pagesPerSheet,
    // true when a .doc/.docx page count is an estimate (see docs/PRODUCTION_READINESS.md "Page counts").
    hasEstimatedPages,
    quote,
    // Everything the payment sheet needs to open complete, without waiting for its first status request.
    payment: paymentView(toPublic(row, false)),
  });
}
