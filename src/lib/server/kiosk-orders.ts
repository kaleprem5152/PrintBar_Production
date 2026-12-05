import "server-only";
import { eq, sql } from "drizzle-orm";
import { db } from "@/db";
import { orders } from "@/db/schema";
import { hashPin, type OrderRow } from "./orders";
import { safeEqual } from "./kiosk-identity-core";

export const PIN_MAX_ATTEMPTS = 5;
export const PIN_LOCK_MINUTES = 15;

/** Constant-time PIN check against the stored HMAC hash (plaintext fallback for old rows). */
export function pinMatchesOrder(o: Pick<OrderRow, "pin" | "pinHash">, pin: string): boolean {
  const clean = pin.trim();
  if (o.pinHash) return safeEqual(hashPin(clean), o.pinHash);
  return !!o.pin && safeEqual(clean, o.pin);
}

/**
 * Atomic wrong-PIN accounting (single UPDATE, no read-modify-write race):
 * pin_attempts + 1, and a 15-minute lock when the new count reaches the limit.
 */
export async function recordWrongPinAtomic(orderId: string): Promise<{ attempts: number; lockedUntil: Date | null }> {
  const [row] = await db
    .update(orders)
    .set({
      pinAttempts: sql`${orders.pinAttempts} + 1`,
      pinLockedUntil: sql`CASE WHEN ${orders.pinAttempts} + 1 >= ${PIN_MAX_ATTEMPTS} THEN now() + (${PIN_LOCK_MINUTES} * interval '1 minute') ELSE ${orders.pinLockedUntil} END`,
      updatedAt: new Date(),
    })
    .where(eq(orders.orderId, orderId))
    .returning({ attempts: orders.pinAttempts, lockedUntil: orders.pinLockedUntil });
  return { attempts: row?.attempts ?? 0, lockedUntil: row?.lockedUntil ?? null };
}

export async function resetPinAttempts(orderId: string): Promise<void> {
  await db.update(orders).set({ pinAttempts: 0, pinLockedUntil: null }).where(eq(orders.orderId, orderId));
}
