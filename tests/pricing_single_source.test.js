// P0-1: one source of truth for what customers are charged. Pure logic is imported for real
// (quote.ts + pricing.ts via tests/helpers/ts-resolve.mjs); route wiring is asserted on source text
// because route handlers use "@/" aliases + "server-only" and need a database.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import "./helpers/ts-resolve.mjs";

const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");
const { calculatePrintQuote } = await import("../src/lib/pricing.ts");
const { calcQuote, priceSheets, limitErrors, DEFAULT_PRICING } = await import("../src/lib/quote.ts");

const card = (over = {}) => ({ id: 1, ...DEFAULT_PRICING, ...over });
const docs = [{ name: "a.pdf", pages: 10, range: null }];
const charge = (pricing, o = {}) =>
  calculatePrintQuote(docs, { copies: 1, colorMode: "bw", sides: "single", pagesPerSheet: 1, config: { pricing }, ...o });

test("defaults are Rs2 B&W and Rs8 colour and match src/lib/config.ts", () => {
  const cfg = read("src/lib/config.ts");
  assert.equal(Number(/bw:\s*(\d+)/.exec(cfg)[1]) * 100, DEFAULT_PRICING.bwPaise);
  assert.equal(Number(/color:\s*(\d+)/.exec(cfg)[1]) * 100, DEFAULT_PRICING.colorPaise);
  assert.equal(charge(card()).totalPaise, 10 * 200);
  assert.equal(charge(card(), { colorMode: "color" }).totalPaise, 10 * 800);
});

test("an admin price change changes the charged amount (same document, new pricing_versions row)", () => {
  const before = charge(card({ id: 1 }));
  const after = charge(card({ id: 2, bwPaise: 300 }));
  assert.equal(before.amount, 20);
  assert.equal(after.amount, 30);
  assert.equal(after.totalPaise, 3000);
  assert.equal(after.pricingSnapshot.pricingVersionId, 2);
  assert.equal(after.pricingSnapshot.bwPaise, 300);
  assert.equal(after.pricingSnapshot.source, "pricing_versions");
  const colour = charge(card({ id: 3, colorPaise: 1200 }), { colorMode: "color" });
  assert.equal(colour.totalPaise, 12000);
});

test("non-whole-rupee prices are exact integer paise (no float drift)", () => {
  const q = charge(card({ bwPaise: 255 }), { copies: 3 });
  assert.equal(q.totalPaise, 30 * 255);
  assert.ok(Number.isInteger(q.totalPaise) && Number.isInteger(q.ratePaise));
});

test("minimum transaction and double-sided discount come from the price card", () => {
  const min = charge(card({ minTxnPaise: 5000 }));
  assert.equal(min.totalPaise, 5000);
  const dbl = charge(card({ duplexDiscountPct: 10 }), { sides: "double" });
  assert.equal(dbl.physicalSheets, 5);
  assert.equal(dbl.ratePaise, 180);
  assert.equal(dbl.totalPaise, 900);
});

test("charge (calculatePrintQuote) and preview/public quote (calcQuote) agree for the same card", () => {
  const cards = [card(), card({ bwPaise: 250, colorPaise: 900, duplexDiscountPct: 15, minTxnPaise: 700 })];
  for (const p of cards) {
    for (const pages of [1, 2, 3, 9, 10, 37]) {
      for (const copies of [1, 2, 3]) {
        for (const sided of ["single", "double"]) {
          for (const pps of [1, 2, 4, 6]) {
            for (const color of [false, true]) {
              const a = calculatePrintQuote([{ name: "d", pages, range: null }], {
                copies,
                colorMode: color ? "color" : "bw",
                sides: sided,
                pagesPerSheet: pps,
                config: { pricing: p },
              });
              const b = calcQuote(p, { pages, color, sided, pagesPerSheet: pps, copies });
              assert.equal(a.totalPaise, b.totalPaise, JSON.stringify({ pages, copies, sided, pps, color }));
              assert.equal(a.physicalSheets, b.sheets);
            }
          }
        }
      }
    }
  }
});

test("9 pages double-sided is 5 sheets (existing business rule is preserved)", () => {
  assert.equal(priceSheets(DEFAULT_PRICING, { logicalPages: 9, color: false, sided: "double", pagesPerSheet: 1 }).physicalSheets, 5);
});

test("limits published with the price card are enforced (copies, pages, layouts, sides)", () => {
  const p = card({ config: { pagesPerSheet: [1, 2], maxCopies: 5, maxPages: 20, singleSided: true, doubleSided: false } });
  assert.deepEqual(limitErrors(p, { pagesPerCopy: 10, copies: 1, sided: "single", pagesPerSheet: 1 }), []);
  assert.match(limitErrors(p, { pagesPerCopy: 21, copies: 1, sided: "single", pagesPerSheet: 1 })[0], /Maximum 20 pages/);
  assert.match(limitErrors(p, { pagesPerCopy: 5, copies: 6, sided: "single", pagesPerSheet: 1 })[0], /Copies must be between 1 and 5/);
  assert.match(limitErrors(p, { pagesPerCopy: 5, copies: 1, sided: "single", pagesPerSheet: 4 })[0], /4 pages per sheet/);
  assert.match(limitErrors(p, { pagesPerCopy: 5, copies: 1, sided: "double", pagesPerSheet: 1 })[0], /Double-sided/);
});

test("order route charges from the active pricing_versions row, never pricing_config or client input", () => {
  const route = read("src/app/api/orders/route.ts");
  assert.match(route, /readChargePricing\(\)/);
  assert.ok(!/pricingConfig|pricing_config/.test(route.replace(/\/\*[\s\S]*?\*\//g, "")), "route code must not read pricing_config");
  assert.match(route, /status:\s*503/, "unreadable pricing must fail closed");
  assert.ok(!/b\.(amount|price|rate)\b/i.test(route), "client body must not carry a price");
  const active = read("src/lib/server/active-pricing.ts");
  const readFn = active.slice(active.indexOf("export async function readChargePricing"));
  assert.ok(!/\.insert\(/.test(readFn), "charge read path must not write");
});

test("customer-facing price displays use the same price card (print page, /api/config)", () => {
  for (const f of ["src/app/print/page.tsx", "src/app/api/config/route.ts"]) {
    const t = read(f);
    assert.match(t, /readChargePricing/, f);
    assert.ok(!/pricingConfig/.test(t), `${f} must not read pricing_config`);
  }
});

test("public landing page shows only the active price card", () => {
  for (const f of ["src/app/page.tsx", "src/components/site/Sections.tsx"]) {
    const t = read(f);
    assert.ok(!/₹\s?\d|&#8377;\s?\d|\bRs\.?\s?\d|bwPaise:\s*\d|colorPaise:\s*\d/.test(t), `${f} must not hard-code a price`);
  }
  assert.match(read("src/app/page.tsx"), /readChargePricing/);
});
