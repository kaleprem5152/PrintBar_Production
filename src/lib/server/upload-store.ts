import "server-only";
import { and, eq, gt, inArray, lt, or, sql } from "drizzle-orm";
import { db } from "@/db";
import { uploads } from "@/db/schema";
import type { UploadRow, UploadStore } from "./upload-core";

/** Drizzle/Postgres implementation of the upload registry. */
export const dbUploadStore: UploadStore = {
  async get(id) {
    const [r] = await db.select().from(uploads).where(eq(uploads.id, id)).limit(1);
    return (r as UploadRow | undefined) ?? null;
  },

  async insertWithLimit(row, max, now, clientMax) {
    return db.transaction(async (tx) => {
      // Serialise concurrent authorizes for the same draft so the cap cannot be raced.
      await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${row.draftHash}))`);
      // ...and for the same client, so a flood of fresh draft tokens cannot race past the per-client cap.
      if (clientMax && row.clientHash) {
        await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${"client:" + row.clientHash}))`);
        const [c] = await tx
          .select({ n: sql<number>`count(*)::int` })
          .from(uploads)
          .where(
            and(
              eq(uploads.clientHash, row.clientHash),
              or(eq(uploads.status, "ready"), and(eq(uploads.status, "uploading"), gt(uploads.expiresAt, now))),
            ),
          );
        if ((c?.n ?? 0) >= clientMax) return "client_full" as const;
      }
      const live = await tx
        .select({ id: uploads.id })
        .from(uploads)
        .where(
          and(
            eq(uploads.draftHash, row.draftHash),
            or(eq(uploads.status, "ready"), and(eq(uploads.status, "uploading"), gt(uploads.expiresAt, now))),
          ),
        );
      if (live.length >= max) return false;
      await tx.insert(uploads).values(row);
      return true as const;
    });
  },

  async update(id, patch) {
    await db.update(uploads).set(patch).where(eq(uploads.id, id));
  },

  async remove(id) {
    await db.delete(uploads).where(eq(uploads.id, id));
  },
};

/* Helpers for the cleanup worker and the orders route */

/** Unfinalised uploads past their deadline, plus rejected rows: objects may still exist. */
export async function listOrphanUploads(now: Date, limit = 200): Promise<UploadRow[]> {
  const rows = await db
    .select()
    .from(uploads)
    .where(or(and(eq(uploads.status, "uploading"), lt(uploads.expiresAt, now)), eq(uploads.status, "rejected")))
    .limit(limit);
  return rows as UploadRow[];
}

/** Ready uploads never attached to an order and created before `olderThan`. */
export async function listUnattachedReadyUploads(olderThan: Date, limit = 200): Promise<UploadRow[]> {
  const rows = await db
    .select()
    .from(uploads)
    .where(and(eq(uploads.status, "ready"), sql`${uploads.orderId} is null`, lt(uploads.createdAt, olderThan)))
    .limit(limit);
  return rows as UploadRow[];
}

export async function deleteUploadRows(ids: string[]): Promise<void> {
  if (ids.length) await db.delete(uploads).where(inArray(uploads.id, ids));
}

/** Call once an order is created so DELETE /api/upload/<id> refuses and cleanup knows the owner. */
export async function attachUploadsToOrder(orderId: string, ids: string[]): Promise<void> {
  if (ids.length) await db.update(uploads).set({ orderId }).where(inArray(uploads.id, ids));
}

/** True only if every id is a finalised upload belonging to this draft token's hash. */
export async function draftOwnsDocs(draftHash: string, ids: string[]): Promise<boolean> {
  if (!ids.length) return false;
  const rows = await db.select().from(uploads).where(inArray(uploads.id, ids));
  return rows.length === new Set(ids).size && rows.every((r) => r.draftHash === draftHash && r.status === "ready");
}
