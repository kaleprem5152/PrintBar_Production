import "server-only";
import { db } from "@/db";
import { orderRatings } from "@/db/schema";

/** One rating per order: rating again replaces the stars and keeps the first `created_at`. */
export async function saveRating(orderId: string, deviceId: string, stars: number): Promise<void> {
  const now = new Date();
  await db
    .insert(orderRatings)
    .values({ orderId, deviceId, stars, createdAt: now, updatedAt: now })
    .onConflictDoUpdate({ target: orderRatings.orderId, set: { stars, deviceId, updatedAt: now } });
}
