/**
 * POST /api/selfies?consent=<version>   body: the JPEG itself
 * Saves a landing-page selfie for PrintBar's advertising. Refused unless the person agreed to the current consent text.
 */
import { createSlidingLimiter } from "@/app/api/kiosk/verify-pin/limiter";
import { SELFIE_CONSENT, SELFIE_MAX_BYTES } from "@/lib/selfie";
import { checkCrossSite, clientIpFromHeaders, configuredAllowedOrigins } from "@/lib/server/security";
import { cleanJpeg, newSelfieName, storeIsFull } from "@/lib/server/selfie-core";
import { listSelfies, saveSelfie } from "@/lib/server/selfie-storage";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

// A campus shares one address, so the per-address limit is loose. Both only slow abuse down; storage has its own cap.
const perClient = createSlidingLimiter(20, 10 * 60_000);
const overall = createSlidingLimiter(120, 60 * 60_000);

const refuse = (status: number, error: string, headers?: Record<string, string>) => Response.json({ error }, { status, headers });

/** Reads at most `max` bytes; null when the body is longer. */
async function readBody(req: Request, max: number): Promise<Buffer | null> {
  if (Number(req.headers.get("content-length") ?? 0) > max) return null;
  const reader = req.body?.getReader();
  if (!reader) return Buffer.alloc(0);
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return Buffer.concat(chunks, total);
    total += value.byteLength;
    if (total > max) {
      await reader.cancel().catch(() => {});
      return null;
    }
    chunks.push(value);
  }
}

export async function POST(req: Request) {
  if (checkCrossSite(req.headers, req.method, configuredAllowedOrigins())) return refuse(403, "Cross-site request blocked.");
  if (new URL(req.url).searchParams.get("consent") !== String(SELFIE_CONSENT.version)) {
    return refuse(400, "Please reload the page and agree to the photo terms before uploading.");
  }

  const now = Date.now();
  const client = clientIpFromHeaders(req.headers) ?? "unknown";
  const waits = [perClient.check(client, now), overall.check("all", now)].filter((l) => !l.allowed);
  if (waits.length) {
    return refuse(429, "Too many selfies right now. Please try again in a few minutes.", { "Retry-After": String(Math.max(...waits.map((l) => l.retryAfterSec))) });
  }
  perClient.record(client, now);
  overall.record("all", now);

  const body = await readBody(req, SELFIE_MAX_BYTES).catch(() => Buffer.alloc(0));
  if (!body) return refuse(413, "This photo is too large.");
  const jpeg = cleanJpeg(body);
  if (!jpeg) return refuse(400, "This photo could not be read. Please take it again.");

  try {
    if (storeIsFull(await listSelfies(), jpeg.length)) {
      console.warn("[selfies] Storage limit reached. Delete selfies in Admin > Selfies to accept new ones.");
      return refuse(503, "We have all the selfies we can take for now. Thank you!");
    }
    const { name, code } = newSelfieName(SELFIE_CONSENT.version, new Date(now));
    await saveSelfie(name, jpeg);
    return Response.json({ code }, { status: 201, headers: { "Cache-Control": "no-store" } });
  } catch (err) {
    console.error("[selfies] Could not save a selfie:", err);
    return refuse(503, "Your selfie could not be uploaded. Please try again.");
  }
}
