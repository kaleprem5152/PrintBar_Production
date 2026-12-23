
import "server-only";
import JSZip from "jszip";
import { syncOrderToPrintJob } from "./orders";
import { printCache } from "./print-cache";

const BUCKET = "printbar-documents";
const UUID = /^[0-9a-f-]{36}$/i;
const EXTENSIONS = ["pdf", "doc", "docx", "jpg", "jpeg", "png"];

export type FileMeta = {
  name: string;
  size: number;
  pages: number;
  estimated: boolean;
  kind: string;
};

function config() {
  const url = process.env.SUPABASE_URL?.replace(/\/+$/, "");
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;

  if (!url || !key) {
    throw new Error("Supabase Storage configuration is missing.");
  }

  return { url, key };
}

function objectUrl(id: string, suffix: string) {
  const { url } = config();
  return `${url}/storage/v1/object/${BUCKET}/${id}${suffix}`;
}

async function requestStorage(
  url: string,
  init: RequestInit = {}
): Promise<Response> {
  const { key } = config();

  const response = await fetch(url, {
    ...init,
    headers: {
      apikey: key,
      Authorization: `Bearer ${key}`,
      ...init.headers,
    },
    cache: "no-store",
  });

  if (!response.ok) {
    const detail = await response.text().catch(() => "");

    const missing =
      response.status === 404 ||
      /object not found|not found/i.test(detail);

    if (missing) return response;

    throw new Error(
      `Supabase Storage HTTP ${response.status}: ${detail.slice(0, 400)}`
    );
  }

  return response;
}

async function readObject(
  id: string,
  suffix: string
): Promise<Buffer | null> {
  const response = await requestStorage(
    objectUrl(id, suffix),
    { method: "GET" }
  );

  if (!response.ok) return null;

  return Buffer.from(await response.arrayBuffer());
}

async function removeObjects(paths: string[]): Promise<void> {
  if (!paths.length) return;

  const { url, key } = config();

  const response = await fetch(
    `${url}/storage/v1/object/${BUCKET}`,
    {
      method: "DELETE",
      headers: {
        apikey: key,
        Authorization: `Bearer ${key}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ prefixes: paths }),
      cache: "no-store",
    }
  );

  if (!response.ok) {
    const detail = await response.text().catch(() => "");
    throw new Error(
      `Storage deletion failed (${response.status}): ${detail.slice(0, 400)}`
    );
  }
}

// storeFile() (server-buffered upload) was removed: uploads now go browser -> Supabase directly,
// see upload-core.ts / upload-storage.ts.

export async function readMeta(id: string): Promise<FileMeta | null> {
  if (!UUID.test(id)) return null;

  const raw = await readObject(id, ".meta");
  if (!raw) return null;

  try {
    const meta = JSON.parse(raw.toString("utf8")) as FileMeta;

    if (
      !meta ||
      typeof meta.name !== "string" ||
      !Number.isFinite(meta.size) ||
      !EXTENSIONS.includes(meta.kind)
    ) {
      return null;
    }

    return meta;
  } catch {
    return null;
  }
}

export async function getStoredFile(
  id: string
): Promise<{ buffer: Buffer; meta: FileMeta; ext: string } | null> {
  if (!UUID.test(id)) return null;

  const meta = await readMeta(id);
  if (!meta) return null;

  const extensions =
    meta.kind === "jpg"
      ? ["jpg", "jpeg"]
      : meta.kind === "jpeg"
        ? ["jpeg", "jpg"]
        : meta.kind === "doc" || meta.kind === "docx"
          ? ["pdf", meta.kind] // the PDF made at upload (word-convert.ts) is what gets printed
          : [meta.kind];

  for (const ext of extensions) {
    const buffer = await readObject(id, `.${ext}`);

    if (buffer) {
      return { buffer, meta, ext };
    }
  }

  return null;
}

export async function storedFileExists(id: string): Promise<boolean> {
  return (await getStoredFile(id)) !== null;
}

export async function deleteStoredFiles(
  ids: string[]
): Promise<boolean> {
  try {
    const paths: string[] = [];

    for (const id of ids) {
      if (!UUID.test(id)) continue;
      printCache.dropDocument(id);

      for (const ext of EXTENSIONS) {
        paths.push(`${id}.${ext}`);
      }

      paths.push(`${id}.meta`);
    }

    await removeObjects(paths);

    // Verify every object is gone, not just that DELETE returned success.
    for (const id of ids) {
      if (!UUID.test(id)) continue;

      for (const suffix of [
        ...EXTENSIONS.map((ext) => `.${ext}`),
        ".meta",
      ]) {
        const remaining = await readObject(id, suffix);
        if (remaining !== null) return false;
      }
    }

    return true;
  } catch (error) {
    console.error("[storage] Document deletion failed:", error);
    return false;
  }
}

/**
 * Opportunistic, throttled cleanup pass (at most once a minute per process).
 * The real guarantee is the Railway cron -> /api/internal/cleanup (see docs/CLEANUP.md);
 * this never throws and never blocks the caller beyond one pass.
 */
let lastSweepAt = 0;
export async function sweepOldFiles(): Promise<{ swept: number }> {
  if (Date.now() - lastSweepAt < 60_000) return { swept: 0 };
  lastSweepAt = Date.now();
  try {
    const { createDefaultDeps, runCleanup } = await import("./cleanup");
    const metrics = await runCleanup(await createDefaultDeps(), { skipOrphans: true });
    return { swept: metrics.deleted };
  } catch (error) {
    console.error("[storage] sweepOldFiles failed:", (error as Error).message);
    return { swept: 0 };
  }
}

/**
 * Policy-checked cleanup of one order. Only completed orders (immediately) and
 * aged terminal-failed/cancelled/refunded orders are deleted; active, paid-unprinted,
 * manual-review and uncertain-payment orders are left untouched (success: true, skipped).
 * Deletion is verified by re-listing storage; failures are retried by the worker with backoff.
 */
export async function cleanupOrderFiles(
  orderId: string
): Promise<{ success: boolean; error?: string; skipped?: string }> {
  try {
    const { createDefaultDeps, cleanupSingleOrder } = await import("./cleanup");
    return await cleanupSingleOrder(orderId, await createDefaultDeps());
  } catch (error) {
    return { success: false, error: (error as Error).message };
  }
}

export function countPdfPages(buf: Buffer): number {
  const text = buf.toString("latin1");

  const counts = [
    ...text.matchAll(
      /\/Type\s*\/Pages[\s\S]{0,400}?\/Count\s+(\d+)/g
    ),
  ].map((match) => parseInt(match[1], 10));

  const counts2 = [
    ...text.matchAll(
      /\/Count\s+(\d+)[\s\S]{0,200}?\/Type\s*\/Pages/g
    ),
  ].map((match) => parseInt(match[1], 10));

  const best = Math.max(0, ...counts, ...counts2);

  if (best > 0) return best;

  return [
    ...text.matchAll(/\/Type\s*\/Page(?![s\w])/g),
  ].length;
}

export async function countDocxPages(
  buf: Buffer
): Promise<number> {
  try {
    const zip = await JSZip.loadAsync(buf);
    const xml = await zip.file("docProps/app.xml")?.async("string");
    const match = xml?.match(/<Pages>(\d+)<\/Pages>/);

    return match ? Math.max(1, parseInt(match[1], 10)) : 0;
  } catch {
    return 0;
  }
}
