import "server-only";
import { eq } from "drizzle-orm";
import { db } from "@/db";
import { devices } from "@/db/schema";
import { DEVICE_ID } from "@/lib/config";
import { clientIpFromHeaders } from "./security";
import { createRateLimiter, createSemaphore, createUploadService, LIMITS, UploadError } from "./upload-core";
import { unlockPdf } from "./pdf-unlock";
import { wordToPdf } from "./word-convert";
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

// One LibreOffice at a time (it needs a few hundred MB); others wait, then get "busy" and the browser retries.
const wordSlot = createSemaphore(1, 30_000);
async function convertWordFile(bytes: Uint8Array, kind: "doc" | "docx") {
  await wordSlot.acquire();
  try {
    return await wordToPdf(bytes, kind);
  } finally {
    wordSlot.release();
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
    unlockPdf,
    wordToPdf: convertWordFile,
  }));
}

export function clientKey(req: Request): string {
  // Honours TRUSTED_PROXY_HOPS (same derivation as the rest of the app); entries left of the trusted hops are client-supplied.
  return clientIpFromHeaders(req.headers) || "anon";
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
