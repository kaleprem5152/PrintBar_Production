import "server-only";
import type { DownloadResult, FileMeta, StorageClient } from "./upload-core";

// Must equal BUCKET in files.ts (the Pi download route and cleanup read the same bucket).
const BUCKET = "printbar-documents";

function config() {
  const url = process.env.SUPABASE_URL?.replace(/\/+$/, "");
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) throw new Error("Supabase Storage configuration is missing.");
  return { url, key };
}

const auth = (key: string) => ({ apikey: key, Authorization: `Bearer ${key}` });
const enc = (p: string) => p.split("/").map(encodeURIComponent).join("/");

/** Real Supabase Storage client over REST. The service-role key stays on the server. */
export const supabaseStorage: StorageClient = {
  async createSignedUpload(path) {
    const { url, key } = config();
    const res = await fetch(`${url}/storage/v1/object/upload/sign/${BUCKET}/${enc(path)}`, {
      method: "POST",
      headers: { ...auth(key), "Content-Type": "application/json" },
      body: "{}",
      cache: "no-store",
    });
    if (!res.ok) throw new Error(`Signed upload URL failed (${res.status}): ${(await res.text().catch(() => "")).slice(0, 300)}`);
    const data = (await res.json()) as { url?: string };
    if (!data.url) throw new Error("Signed upload URL response had no url.");
    // Response is a path like /object/upload/sign/<bucket>/<path>?token=...
    return { url: data.url.startsWith("http") ? data.url : `${url}/storage/v1${data.url}` };
  },

  async download(path, maxBytes): Promise<DownloadResult> {
    const { url, key } = config();
    const res = await fetch(`${url}/storage/v1/object/${BUCKET}/${enc(path)}`, { headers: auth(key), cache: "no-store" });
    if (!res.ok) {
      const detail = await res.text().catch(() => "");
      if (res.status === 404 || /not found/i.test(detail)) return { status: "missing" };
      throw new Error(`Storage download failed (${res.status}): ${detail.slice(0, 300)}`);
    }
    const declared = Number(res.headers.get("content-length"));
    if (Number.isFinite(declared) && declared > maxBytes) {
      await res.body?.cancel().catch(() => {});
      return { status: "too_large" };
    }
    if (!res.body) return { status: "missing" };
    const reader = res.body.getReader();
    const chunks: Buffer[] = [];
    let total = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        return { status: "too_large" };
      }
      chunks.push(Buffer.from(value));
    }
    return { status: "ok", buffer: Buffer.concat(chunks, total) };
  },

  async writeMeta(id: string, meta: FileMeta) {
    const { url, key } = config();
    const res = await fetch(`${url}/storage/v1/object/${BUCKET}/${id}.meta`, {
      method: "POST",
      headers: { ...auth(key), "Content-Type": "application/json", "x-upsert": "true" },
      body: JSON.stringify(meta),
      cache: "no-store",
    });
    if (!res.ok) throw new Error(`Meta write failed (${res.status}): ${(await res.text().catch(() => "")).slice(0, 300)}`);
  },

  async writePdf(id: string, pdf: Uint8Array) {
    const { url, key } = config();
    const res = await fetch(`${url}/storage/v1/object/${BUCKET}/${id}.pdf`, {
      method: "POST",
      headers: { ...auth(key), "Content-Type": "application/pdf", "x-upsert": "true" },
      body: Buffer.from(pdf),
      cache: "no-store",
    });
    if (!res.ok) throw new Error(`PDF write failed (${res.status}): ${(await res.text().catch(() => "")).slice(0, 300)}`);
  },

  async remove(paths) {
    if (!paths.length) return;
    const { url, key } = config();
    const res = await fetch(`${url}/storage/v1/object/${BUCKET}`, {
      method: "DELETE",
      headers: { ...auth(key), "Content-Type": "application/json" },
      body: JSON.stringify({ prefixes: paths }),
      cache: "no-store",
    });
    if (!res.ok) throw new Error(`Storage deletion failed (${res.status}): ${(await res.text().catch(() => "")).slice(0, 300)}`);
  },
};
