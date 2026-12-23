/**
 * Kiosk client API helpers. The response mappers are pure (tested); the fetchers only call the
 * kiosk's own same-origin endpoints. PINs are sent in the POST body only, never in a URL, never
 * logged, and PIN hashes are never returned by the server or shown.
 */
import type { KOrder, PrinterState } from "./types";
import type { StartResult, StatusResult, VerifyResult } from "./state";

const PRINTER_STATES: readonly string[] = ["ready", "offline", "paper_out", "paper_jam", "error"];

function isOrder(b: unknown): b is KOrder {
  return !!b && typeof b === "object" && typeof (b as { orderId?: unknown }).orderId === "string" && typeof (b as { status?: unknown }).status === "string";
}

/** HTTP status of /api/kiosk/verify-pin -> UI result. Each status is handled on its own. */
export function mapVerifyResponse(status: number, body: unknown): VerifyResult {
  if (status === 200) return isOrder(body) ? { kind: "ok", order: body } : { kind: "error" };
  if (status === 400 || status === 404) return { kind: "invalid" };
  if (status === 409) return { kind: "used" };
  if (status === 410) return { kind: "expired" };
  if (status === 423 || status === 429) return { kind: "locked" };
  return { kind: "error" };
}

/** HTTP status of POST /api/kiosk/jobs/[id] -> UI result. */
export function mapStartResponse(status: number, body: unknown): StartResult {
  if (status === 200) return isOrder(body) ? { kind: "ok", order: body } : { kind: "network" };
  if (status === 404) return { kind: "not_found" };
  if (status === 409) {
    const err = body && typeof body === "object" ? (body as { error?: unknown }).error : undefined;
    if (typeof err === "string" && PRINTER_STATES.includes(err) && err !== "ready") return { kind: "printer", state: err as PrinterState };
    return { kind: "not_ready" };
  }
  return { kind: "network" };
}

export function mapStatusResponse(status: number, body: unknown): StatusResult {
  const s = body && typeof body === "object" ? (body as { state?: unknown }).state : undefined;
  if (status === 200 && typeof s === "string" && PRINTER_STATES.includes(s)) return { kind: "status", printer: s as PrinterState };
  return { kind: "network" };
}

async function json(r: Response): Promise<unknown> {
  return r.json().catch(() => null);
}

const TIMEOUT_MS = 8000;

export async function verifyPinRequest(pin: string): Promise<VerifyResult> {
  try {
    const r = await fetch("/api/kiosk/verify-pin", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ pin }),
      cache: "no-store",
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    return mapVerifyResponse(r.status, await json(r));
  } catch {
    return { kind: "network" };
  }
}

/** Idempotent: the server only reports the job's state (and checks the printer); safe to repeat after a reload. */
export async function startJobRequest(orderId: string, action: "start" | "resume"): Promise<StartResult> {
  try {
    const r = await fetch(`/api/kiosk/jobs/${encodeURIComponent(orderId)}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action }),
      cache: "no-store",
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    return mapStartResponse(r.status, await json(r));
  } catch {
    return { kind: "network" };
  }
}

/** `build` is the deploy that answered, for update.ts. */
export async function statusRequest(): Promise<StatusResult & { unauthorized?: boolean; build?: string | null }> {
  try {
    const r = await fetch("/api/kiosk/status", { cache: "no-store", signal: AbortSignal.timeout(5000) });
    if (r.status === 401) return { kind: "network", unauthorized: true };
    const b = await json(r);
    const build = b && typeof b === "object" ? (b as { build?: unknown }).build : null;
    return { ...mapStatusResponse(r.status, b), build: typeof build === "string" ? build : null };
  } catch {
    return { kind: "network" };
  }
}

export type JobPoll = { kind: "order"; order: KOrder } | { kind: "gone" } | { kind: "network" } | { kind: "ignore" };

export async function pollJobRequest(orderId: string): Promise<JobPoll> {
  try {
    const r = await fetch(`/api/kiosk/jobs/${encodeURIComponent(orderId)}`, { cache: "no-store", signal: AbortSignal.timeout(5000) });
    if (r.status === 404) return { kind: "gone" };
    if (!r.ok) return { kind: "network" };
    const b = await json(r);
    return isOrder(b) ? { kind: "order", order: b } : { kind: "network" };
  } catch {
    return { kind: "network" };
  }
}

/** Statuses worth sending again: the network, a busy server or a database hiccup. Anything else will not change. */
export function ratingShouldRetry(status: number | null): boolean {
  return status === null || status === 429 || status >= 500;
}

const RATING_RETRY_MS = [1000, 3000];

/** Saves a rating, trying up to three times. `wanted` turns false once the customer has picked other stars. */
export async function rateOrderRequest(orderId: string, stars: number, wanted: () => boolean = () => true): Promise<boolean> {
  for (let attempt = 0; ; attempt++) {
    let status: number | null = null;
    try {
      const r = await fetch(`/api/kiosk/jobs/${encodeURIComponent(orderId)}/rating`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ stars }),
        cache: "no-store",
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      if (r.ok) return true;
      status = r.status;
    } catch {
      /* no answer: try again */
    }
    if (attempt >= RATING_RETRY_MS.length || !ratingShouldRetry(status) || !wanted()) return false;
    await new Promise((done) => setTimeout(done, RATING_RETRY_MS[attempt]));
    if (!wanted()) return false;
  }
}

/* ---------- public price card (admin-editable; never hard-coded in the UI) ---------- */

export type PriceCard = { bwPaise: number; colorPaise: number };

/** Validates GET /api/public/pricing. Anything unexpected -> null (the UI then shows no price). */
export function mapPricingResponse(status: number, body: unknown): PriceCard | null {
  if (status !== 200 || !body || typeof body !== "object") return null;
  const { bwPaise, colorPaise } = body as { bwPaise?: unknown; colorPaise?: unknown };
  const ok = (v: unknown): v is number => typeof v === "number" && Number.isInteger(v) && v >= 0 && v < 1_000_000;
  return ok(bwPaise) && ok(colorPaise) ? { bwPaise, colorPaise } : null;
}

/** 200 -> "₹2", 250 -> "₹2.50". */
export function formatPaise(paise: number): string {
  const rupees = paise / 100;
  return `₹${Number.isInteger(rupees) ? rupees : rupees.toFixed(2)}`;
}

export async function pricingRequest(): Promise<PriceCard | null> {
  try {
    const r = await fetch("/api/public/pricing", { cache: "no-store", signal: AbortSignal.timeout(5000) });
    return mapPricingResponse(r.status, await json(r));
  } catch {
    return null;
  }
}
