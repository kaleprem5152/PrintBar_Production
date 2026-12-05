import "server-only";
import { eq } from "drizzle-orm";
import { db } from "@/db";
import { devices } from "@/db/schema";
import { DEVICE_ID } from "@/lib/config";
import { createRateLimiter, createUploadService, LIMITS, UploadError } from "./upload-core";
import { supabaseStorage } from "./upload-storage";
import { dbUploadStore } from "./upload-store";

async function kioskPrecheck() {
  try {
    const [dev] = await db.select().from(devices).where(eq(devices.id, DEVICE_ID)).limit(1);
    if (!dev) return;
    if (dev.maintenanceMode) {
      throw new UploadError(503, "The PrintBar kiosk is currently in maintenance mode. Document uploads are temporarily paused.");
    }
    if (!dev.paperReady || (dev.kyoceraPaper ?? 0) + (dev.canonPaper ?? 0) <= 0) {
      throw new UploadError(503, "The kiosk is currently out of paper. Document uploads are paused until an operator refills the paper.");
    }
  } catch (e) {
    if (e instanceof UploadError) throw e;
    // DB unavailable: do not block uploads on the status check (same as before).
  }
}

const g = globalThis as typeof globalThis & { __printbarUploadSvc?: ReturnType<typeof createUploadService> };

/** One service per process so the finalize semaphore and rate limiter are shared. */
export function uploadService() {
  return (g.__printbarUploadSvc ??= createUploadService({
    store: dbUploadStore,
    storage: supabaseStorage,
    rateLimit: createRateLimiter(LIMITS.authorizePerMinute, 60_000),
    precheck: kioskPrecheck,
  }));
}

export function clientKey(req: Request): string {
  const xff = req.headers.get("x-forwarded-for");
  // Last hop is the one appended by the platform proxy; earlier entries are client-supplied.
  return xff?.split(",").pop()?.trim() || req.headers.get("x-real-ip") || "anon";
}

export function errorResponse(e: unknown): Response {
  if (e instanceof UploadError) {
    return Response.json(
      { error: e.message },
      { status: e.status, headers: e.retryAfter ? { "Retry-After": String(e.retryAfter) } : undefined },
    );
  }
  console.error("[upload] unexpected error:", e);
  return Response.json({ error: "Upload failed. Please try again." }, { status: 500 });
}
