import { desc, eq } from "drizzle-orm";
import { db } from "@/db";
import { pricingVersions } from "@/db/schema";
import { DEFAULT_PRICING, type PricingConfig } from "@/lib/quote";

export async function getActivePricing(): Promise<PricingConfig & { id: number; createdAt: Date; publishedBy: string | null }> {
  const [row] = await db.select().from(pricingVersions).where(eq(pricingVersions.active, true)).orderBy(desc(pricingVersions.id)).limit(1);
  if (row) return row;
  const [created] = await db
    .insert(pricingVersions)
    .values({ ...DEFAULT_PRICING, active: true, note: "Default pricing", publishedBy: "System" })
    .returning();
  return created;
}

/**
 * READ-ONLY price card used to CHARGE customers. Single source of truth = the active pricing_versions row
 * (what the admin publishes and /api/public/pricing shows). Never inserts (getActivePricing does, which could
 * race on first use). When no active row exists the in-code defaults (Rs2 B&W, Rs8 colour) apply.
 * Throws when the database cannot be read: the caller must fail the request (503) rather than guess a price.
 */
export async function readChargePricing(): Promise<PricingConfig & { id?: number }> {
  const [row] = await db.select().from(pricingVersions).where(eq(pricingVersions.active, true)).orderBy(desc(pricingVersions.id)).limit(1);
  if (!row) return { ...DEFAULT_PRICING };
  return {
    id: row.id,
    bwPaise: row.bwPaise,
    colorPaise: row.colorPaise,
    duplexDiscountPct: row.duplexDiscountPct,
    minTxnPaise: row.minTxnPaise,
    config: row.config,
  };
}
