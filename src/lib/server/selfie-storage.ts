import "server-only";
import { SELFIE_MAX_BYTES } from "@/lib/selfie";
import { parseSelfieName, SELFIE_STORE_LIMIT } from "./selfie-core";

/**
 * Private bucket for selfies only. It must stay separate from printbar-documents: the cleanup worker deletes
 * files from that bucket and never looks at this one.
 */
export const SELFIE_BUCKET = "printbar-selfies";

export type StoredSelfie = { name: string; code: string; consentVersion: number; takenAt: string; size: number };

function storage(path: string, init: RequestInit & { headers?: Record<string, string> } = {}): Promise<Response> {
  const url = process.env.SUPABASE_URL?.replace(/\/+$/, "");
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) throw new Error("Supabase Storage configuration is missing.");
  return fetch(`${url}/storage/v1/${path}`, { ...init, headers: { apikey: key, Authorization: `Bearer ${key}`, ...init.headers }, cache: "no-store" });
}

const json = (method: string, body: unknown) => ({ method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
const fail = (what: string, res: Response, detail: string) => new Error(`Selfie ${what} failed (${res.status}): ${detail.slice(0, 300)}`);
const noBucket = (detail: string) => /bucket not found/i.test(detail);

/** Created on first use, so there is nothing to set up in Supabase. */
async function createBucket(): Promise<void> {
  const res = await storage("bucket", json("POST", { id: SELFIE_BUCKET, name: SELFIE_BUCKET, public: false, file_size_limit: SELFIE_MAX_BYTES, allowed_mime_types: ["image/jpeg"] }));
  if (res.ok) return;
  const detail = await res.text().catch(() => "");
  if (!/already exists|duplicate/i.test(detail)) throw fail("bucket creation", res, detail);
}

export async function saveSelfie(name: string, jpeg: Buffer): Promise<void> {
  const put = () => storage(`object/${SELFIE_BUCKET}/${name}`, { method: "POST", headers: { "Content-Type": "image/jpeg" }, body: new Uint8Array(jpeg) });
  let res = await put();
  if (res.ok) return;
  let detail = await res.text().catch(() => "");
  if (noBucket(detail)) {
    await createBucket();
    res = await put();
    if (res.ok) return;
    detail = await res.text().catch(() => "");
  }
  throw fail("upload", res, detail);
}

/** Every stored selfie, newest first. */
export async function listSelfies(): Promise<StoredSelfie[]> {
  const res = await storage(`object/list/${SELFIE_BUCKET}`, json("POST", { prefix: "", limit: SELFIE_STORE_LIMIT.files, offset: 0, sortBy: { column: "name", order: "desc" } }));
  if (!res.ok) {
    const detail = await res.text().catch(() => "");
    if (noBucket(detail)) return [];
    throw fail("list", res, detail);
  }
  const rows = (await res.json()) as { name: string; metadata?: { size?: number } | null }[];
  return rows.flatMap((r) => {
    const parsed = parseSelfieName(r.name);
    return parsed ? [{ name: r.name, ...parsed, size: Number(r.metadata?.size ?? 0) }] : [];
  });
}

/** Null when there is no such selfie. `name` must have passed parseSelfieName. */
export async function openSelfie(name: string): Promise<ReadableStream<Uint8Array> | null> {
  const res = await storage(`object/${SELFIE_BUCKET}/${name}`);
  if (res.ok) return res.body;
  const detail = await res.text().catch(() => "");
  if (res.status === 404 || /not found/i.test(detail)) return null;
  throw fail("download", res, detail);
}

export async function deleteSelfie(name: string): Promise<void> {
  const res = await storage(`object/${SELFIE_BUCKET}`, json("DELETE", { prefixes: [name] }));
  if (!res.ok) throw fail("deletion", res, await res.text().catch(() => ""));
}
