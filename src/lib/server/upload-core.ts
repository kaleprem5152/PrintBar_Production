/**
 * Direct-upload core: authorize -> (browser PUTs straight to Supabase Storage) -> finalize.
 *
 * Deliberately free of framework, DB and `server-only` imports so tests import this exact
 * module and inject a fake store + fake storage client (tests/upload_*.test.js).
 * Never trusts the browser: size, type and page count all come from the stored bytes.
 */
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { PDFDocument } from "pdf-lib";
import JSZip from "jszip";

export const LIMITS = {
  maxBytes: 25 * 1024 * 1024,
  maxDocsPerDraft: 5,
  /**
   * Server-side cap on LIVE documents per client address (hashed), across draft tokens. The draft token is
   * client-generated, so a fresh token alone must not reset the 5-document cap. Generous on purpose: campus users
   * share a NAT address, so this is an abuse brake, not a per-person limit.
   */
  maxLiveDocsPerClient: 40,
  /** Our own deadline for finalize; Supabase's signed upload URL itself lives ~2h (fixed by Supabase). */
  uploadTtlMs: 15 * 60 * 1000,
  maxConcurrentFinalizes: 4,
  finalizeQueueTimeoutMs: 15_000,
  authorizePerMinute: 40,
} as const;

export const EXTENSIONS = ["pdf", "doc", "docx", "jpg", "jpeg", "png"] as const;
type Ext = (typeof EXTENSIONS)[number];
export type Kind = "pdf" | "doc" | "docx" | "jpg" | "png";

export const CONTENT_TYPE: Record<Kind, string> = {
  pdf: "application/pdf",
  doc: "application/msword",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  jpg: "image/jpeg",
  png: "image/png",
};

const ACCEPTED_DECLARED: Record<Kind, string[]> = {
  pdf: ["application/pdf", "application/x-pdf", "application/acrobat", "applications/vnd.pdf", "text/pdf"],
  doc: ["application/msword", "application/doc", "application/x-msword"],
  docx: [CONTENT_TYPE.docx, "application/zip", "application/x-zip-compressed"],
  jpg: ["image/jpeg", "image/pjpeg", "image/jpg"],
  png: ["image/png", "image/x-png"],
};

export type FileMeta = { name: string; size: number; pages: number; estimated: boolean; kind: string; landscape?: boolean };

export type UploadRow = {
  id: string;
  draftHash: string;
  ext: string;
  name: string;
  declaredSize: number;
  declaredType: string | null;
  status: string; // uploading | ready | rejected
  rejectReason: string | null;
  size: number | null;
  pages: number | null;
  estimated: boolean | null;
  kind: string | null;
  orderId: string | null;
  /** sha256 of the proxy-derived client address; null when the address is unknown (no per-client cap then). */
  clientHash?: string | null;
  expiresAt: Date;
  finalizedAt: Date | null;
  createdAt: Date;
};

export interface UploadStore {
  get(id: string): Promise<UploadRow | null>;
  /**
   * Atomically insert unless the draft already holds `max` live documents (false) or, when `clientMax` is given,
   * the client already holds `clientMax` live documents across all drafts ("client_full").
   */
  insertWithLimit(row: UploadRow, max: number, now: Date, clientMax?: number): Promise<boolean | "client_full">;
  update(id: string, patch: Partial<UploadRow>): Promise<void>;
  remove(id: string): Promise<void>;
}

export type DownloadResult =
  | { status: "ok"; buffer: Buffer }
  | { status: "missing" }
  | { status: "too_large" };

export interface StorageClient {
  /** Short-lived signed upload target for exactly this object path. */
  createSignedUpload(path: string): Promise<{ url: string }>;
  /** Streams the object into a buffer, aborting once it exceeds maxBytes. */
  download(path: string, maxBytes: number): Promise<DownloadResult>;
  writeMeta(id: string, meta: FileMeta): Promise<void>;
  /** Stores the converted PDF of a Word file next to the original. */
  writePdf(id: string, pdf: Uint8Array): Promise<void>;
  remove(paths: string[]): Promise<void>;
}

export class UploadError extends Error {
  status: number;
  retryAfter?: number;
  constructor(status: number, message: string, retryAfter?: number) {
    super(message);
    this.status = status;
    this.retryAfter = retryAfter;
  }
}

/* ───────────────────────── helpers ───────────────────────── */

export const DRAFT_TOKEN = /^[0-9a-f]{64}$/;
const DOC_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export const hashToken = (t: string) => createHash("sha256").update(t).digest("hex");
export const newDraftToken = () => randomBytes(32).toString("hex");
/** 128 random bits laid out as a UUID-shaped id (compatible with the existing id checks). */
export function newDocId(): string {
  const h = randomBytes(16).toString("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}
export const isDocId = (s: unknown): s is string => typeof s === "string" && DOC_ID.test(s);

function sameHash(a: string, b: string): boolean {
  const x = Buffer.from(a, "utf8");
  const y = Buffer.from(b, "utf8");
  return x.length === y.length && timingSafeEqual(x, y);
}

/** Display name only. Never used in a storage path. */
export function sanitizeFilename(raw: string): string {
  const base = raw.split(/[\\/]/).pop() ?? "";
  // eslint-disable-next-line no-control-regex
  const cleaned = base.replace(/[\u0000-\u001f\u007f]/g, "").replace(/[^\w.\- ()]/g, "_").trim();
  return cleaned.slice(0, 120) || "document";
}

export function extensionOf(name: string): Ext | null {
  const m = /\.([A-Za-z0-9]+)$/.exec(name.trim());
  const ext = m?.[1].toLowerCase();
  return ext && (EXTENSIONS as readonly string[]).includes(ext) ? (ext as Ext) : null;
}

export const kindOfExt = (ext: Ext): Kind => (ext === "jpeg" ? "jpg" : ext);
export const objectPath = (id: string, kind: Kind) => `${id}.${kind}`;
/** Everything stored for one document. A Word file also has its converted PDF. */
const allPaths = (id: string, kind: Kind) => [
  objectPath(id, kind),
  ...(kind === "doc" || kind === "docx" ? [objectPath(id, "pdf")] : []),
  `${id}.meta`,
];

const hasPrefix = (b: Buffer, sig: number[]) => b.length >= sig.length && sig.every((v, i) => b[i] === v);

/** Cheap magic-byte sniff. docx vs a generic zip is decided separately. */
export function sniffKind(b: Buffer): "pdf" | "png" | "jpg" | "zip" | "ole" | null {
  if (hasPrefix(b, [0x25, 0x50, 0x44, 0x46, 0x2d])) return "pdf"; // %PDF-
  if (hasPrefix(b, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return "png";
  if (hasPrefix(b, [0xff, 0xd8, 0xff])) return "jpg";
  if (hasPrefix(b, [0x50, 0x4b, 0x03, 0x04])) return "zip";
  if (hasPrefix(b, [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1])) return "ole";
  return null;
}

async function isDocx(buf: Buffer): Promise<boolean> {
  try {
    const names = Object.keys((await JSZip.loadAsync(buf)).files);
    return names.length <= 10_000 && names.includes("[Content_Types].xml") && names.some((n) => n.startsWith("word/"));
  } catch {
    return false;
  }
}

export type Verified = {
  pages: number;
  estimated: boolean;
  /** Word files only: the PDF that is printed, and the direction of its first page. */
  pdf?: Uint8Array;
  landscape?: boolean;
};

/** Decrypts a protected PDF, or throws when it needs a password to open. */
export type UnlockPdf = (bytes: Uint8Array) => Promise<Uint8Array>;

/** Lays a Word file out as PDF, or throws when it cannot be opened. */
export type WordToPdf = (bytes: Uint8Array, kind: "doc" | "docx") => Promise<Uint8Array>;
export type Converters = { unlockPdf?: UnlockPdf; wordToPdf?: WordToPdf };

/** The printers only take PDF, so a Word file that cannot be converted is refused here, before payment. */
async function convertWord(kind: "doc" | "docx", buf: Buffer, wordToPdf?: WordToPdf): Promise<Verified> {
  try {
    if (!wordToPdf) throw new Error("no Word converter configured");
    const pdf = await wordToPdf(buf, kind);
    const doc = await PDFDocument.load(pdf, { updateMetadata: false });
    const { width, height } = doc.getPage(0).getSize();
    return { pages: doc.getPageCount(), estimated: false, pdf, landscape: width > height };
  } catch (e) {
    if (e instanceof UploadError) throw e; // e.g. server busy: worth a retry
    console.error("[upload] Word conversion failed:", (e as Error).message);
    throw new UploadError(422, "We couldn't open this Word file. Please save it as a PDF and upload that.");
  }
}

/** Throws UploadError for anything that does not match the declared extension. */
export async function verifyAndCount(kind: Kind, buf: Buffer, { unlockPdf, wordToPdf }: Converters = {}): Promise<Verified> {
  const sniff = sniffKind(buf);
  const mismatch = () => new UploadError(415, "File content does not match its extension.");
  switch (kind) {
    case "png":
    case "jpg":
      if (sniff !== kind) throw mismatch();
      return { pages: 1, estimated: false };
    case "pdf": {
      if (sniff !== "pdf") throw mismatch();
      let pages = 0;
      try {
        const opts = { ignoreEncryption: true, updateMetadata: false };
        let doc = await PDFDocument.load(buf, opts);
        // Refused here, before payment, if it cannot be opened: it could never be printed.
        if (doc.isEncrypted) {
          const unlocked = await unlockPdf?.(buf).catch(() => null);
          if (!unlocked) {
            throw new UploadError(422, "This PDF is locked with a password. Please save a copy without the password and upload that.");
          }
          doc = await PDFDocument.load(unlocked, opts);
        }
        pages = doc.getPageCount();
      } catch (e) {
        if (e instanceof UploadError) throw e;
        pages = 0;
      }
      if (!pages) {
        throw new UploadError(
          422,
          "We couldn't read the pages in this PDF. Please re-save or export it as a new PDF and try again.",
        );
      }
      return { pages, estimated: false };
    }
    case "docx": {
      if (sniff !== "zip") throw mismatch();
      if (!(await isDocx(buf))) throw mismatch();
      return convertWord(kind, buf, wordToPdf);
    }
    case "doc":
      if (sniff !== "ole") throw mismatch();
      return convertWord(kind, buf, wordToPdf);
  }
}

/* ───────────────────────── limiter + semaphore ───────────────────────── */

export function createRateLimiter(max: number, windowMs: number, now: () => number = Date.now) {
  const hits = new Map<string, number[]>();
  return (key: string): boolean => {
    const t = now();
    const recent = (hits.get(key) ?? []).filter((x) => t - x < windowMs);
    if (recent.length >= max) {
      hits.set(key, recent);
      return false;
    }
    recent.push(t);
    hits.set(key, recent);
    if (hits.size > 5000) for (const [k, v] of hits) if (!v.some((x) => t - x < windowMs)) hits.delete(k);
    return true;
  };
}

export function createSemaphore(limit: number, timeoutMs: number) {
  let active = 0;
  const queue: { go: () => void; timer: ReturnType<typeof setTimeout> }[] = [];
  const acquire = () =>
    new Promise<void>((resolve, reject) => {
      if (active < limit) {
        active++;
        return resolve();
      }
      const entry = {
        go: () => {
          clearTimeout(entry.timer);
          active++;
          resolve();
        },
        timer: setTimeout(() => {
          const i = queue.indexOf(entry);
          if (i >= 0) queue.splice(i, 1);
          reject(new UploadError(503, "The server is busy processing uploads. Please retry in a moment.", 5));
        }, timeoutMs),
      };
      queue.push(entry);
    });
  const release = () => {
    active--;
    queue.shift()?.go();
  };
  return { acquire, release, stats: () => ({ active, queued: queue.length }) };
}

/* ───────────────────────── service ───────────────────────── */

export type ServiceDeps = {
  store: UploadStore;
  storage: StorageClient;
  now?: () => Date;
  rateLimit?: (key: string) => boolean;
  /** Optional gate (maintenance / out of paper). Throw UploadError to refuse. */
  precheck?: () => Promise<void>;
  unlockPdf?: UnlockPdf;
  wordToPdf?: WordToPdf;
  maxConcurrentFinalizes?: number;
  finalizeQueueTimeoutMs?: number;
};

export type AuthorizeInput = { filename: unknown; size: unknown; type?: unknown; draftToken?: unknown; clientKey?: string };
export type FinalizeInput = { id: unknown; draftToken: unknown };

export function createUploadService(deps: ServiceDeps) {
  const now = deps.now ?? (() => new Date());
  const sem = createSemaphore(
    deps.maxConcurrentFinalizes ?? LIMITS.maxConcurrentFinalizes,
    deps.finalizeQueueTimeoutMs ?? LIMITS.finalizeQueueTimeoutMs,
  );
  const inflight = new Map<string, Promise<FileMeta & { id: string }>>();

  async function owned(idIn: unknown, tokenIn: unknown): Promise<UploadRow> {
    // Same answer for "does not exist" and "not yours": no probing of other people's ids.
    const notFound = new UploadError(404, "Upload not found.");
    if (!isDocId(idIn) || typeof tokenIn !== "string" || !DRAFT_TOKEN.test(tokenIn)) throw notFound;
    const row = await deps.store.get(idIn);
    if (!row || !sameHash(row.draftHash, hashToken(tokenIn))) throw notFound;
    return row;
  }

  async function discard(row: UploadRow, reason: string) {
    // Delete the object first; only mark rejected when storage is clean, else cleanup can retry.
    await deps.storage.remove(allPaths(row.id, (row.kind ?? kindOfExt(row.ext as Ext)) as Kind)).catch(() => {});
    await deps.store.update(row.id, { status: "rejected", rejectReason: reason });
  }

  async function authorize(input: AuthorizeInput) {
    if (deps.rateLimit && !deps.rateLimit(input.clientKey ?? "anon")) {
      throw new UploadError(429, "Too many uploads. Please wait a minute and try again.", 30);
    }
    if (typeof input.filename !== "string" || !input.filename.trim() || input.filename.length > 500) {
      throw new UploadError(400, "A file name is required.");
    }
    const ext = extensionOf(input.filename);
    if (!ext) throw new UploadError(415, "Unsupported file type. Use PDF, DOC, DOCX, JPG or PNG.");
    const kind = kindOfExt(ext);
    const size = input.size;
    if (typeof size !== "number" || !Number.isInteger(size) || size <= 0) throw new UploadError(400, "This file is empty.");
    if (size > LIMITS.maxBytes) throw new UploadError(413, "File is larger than 25 MB.");
    const declared = typeof input.type === "string" ? input.type.trim().toLowerCase().slice(0, 100) : "";
    if (declared && declared !== "application/octet-stream" && !ACCEPTED_DECLARED[kind].includes(declared)) {
      throw new UploadError(415, "File content does not match its extension.");
    }

    let draftToken: string;
    if (input.draftToken === undefined || input.draftToken === null || input.draftToken === "") draftToken = newDraftToken();
    else if (typeof input.draftToken === "string" && DRAFT_TOKEN.test(input.draftToken)) draftToken = input.draftToken;
    else throw new UploadError(400, "Invalid upload session.");

    if (deps.precheck) await deps.precheck();

    const t = now();
    const id = newDocId();
    const row: UploadRow = {
      id,
      draftHash: hashToken(draftToken),
      ext: kind,
      name: sanitizeFilename(input.filename),
      declaredSize: size,
      declaredType: declared || null,
      status: "uploading",
      rejectReason: null,
      size: null,
      pages: null,
      estimated: null,
      kind,
      orderId: null,
      clientHash: input.clientKey && input.clientKey !== "anon" ? hashToken(`client:${input.clientKey}`) : null,
      expiresAt: new Date(t.getTime() + LIMITS.uploadTtlMs),
      finalizedAt: null,
      createdAt: t,
    };
    const inserted = await deps.store.insertWithLimit(row, LIMITS.maxDocsPerDraft, t, row.clientHash ? LIMITS.maxLiveDocsPerClient : undefined);
    if (inserted === "client_full") {
      throw new UploadError(429, "Too many documents are waiting from this connection. Please try again in a few minutes.", 300);
    }
    if (!inserted) {
      throw new UploadError(409, `You can add up to ${LIMITS.maxDocsPerDraft} files per order.`);
    }
    let signed: { url: string };
    try {
      signed = await deps.storage.createSignedUpload(objectPath(id, kind));
    } catch (e) {
      await deps.store.remove(id).catch(() => {});
      console.error("[upload] signed URL failed:", e);
      throw new UploadError(502, "Upload service is unavailable. Please try again.");
    }
    return {
      draftToken,
      id,
      uploadUrl: signed.url,
      method: "PUT" as const,
      contentType: CONTENT_TYPE[kind],
      name: row.name,
      kind,
      maxBytes: LIMITS.maxBytes,
      expiresAt: row.expiresAt.toISOString(),
    };
  }

  async function runFinalize(row: UploadRow): Promise<FileMeta & { id: string }> {
    const kind = (row.kind ?? kindOfExt(row.ext as Ext)) as Kind;
    const path = objectPath(row.id, kind);
    await sem.acquire();
    try {
      const dl = await deps.storage.download(path, LIMITS.maxBytes);
      if (dl.status === "missing") throw new UploadError(409, "The file has not finished uploading yet.");
      if (dl.status === "too_large") {
        await discard(row, "too_large");
        throw new UploadError(413, "File is larger than 25 MB.");
      }
      const buf = dl.buffer;
      if (buf.length === 0) {
        await discard(row, "empty");
        throw new UploadError(400, "This file is empty.");
      }
      if (buf.length !== row.declaredSize) {
        await discard(row, "size_mismatch");
        throw new UploadError(422, "Uploaded file size did not match. Please try again.");
      }
      let v: Verified;
      try {
        v = await verifyAndCount(kind, buf, deps);
      } catch (e) {
        if (e instanceof UploadError && e.status < 500) await discard(row, `invalid:${e.status}`);
        throw e;
      }
      const meta: FileMeta = { name: row.name, size: buf.length, pages: v.pages, estimated: v.estimated, kind };
      if (v.landscape !== undefined) meta.landscape = v.landscape;
      if (v.pdf) await deps.storage.writePdf(row.id, v.pdf);
      await deps.storage.writeMeta(row.id, meta);
      await deps.store.update(row.id, {
        status: "ready",
        size: meta.size,
        pages: meta.pages,
        estimated: meta.estimated,
        kind,
        finalizedAt: now(),
      });
      return { id: row.id, ...meta };
    } finally {
      sem.release();
    }
  }

  async function finalize(input: FinalizeInput): Promise<FileMeta & { id: string }> {
    const row = await owned(input.id, input.draftToken);
    if (row.status === "ready") {
      return { id: row.id, name: row.name, size: row.size ?? 0, pages: row.pages ?? 1, estimated: !!row.estimated, kind: row.kind ?? kindOfExt(row.ext as Ext) };
    }
    if (row.status === "rejected") throw new UploadError(422, "This upload was rejected. Please upload the file again.");
    if (row.expiresAt.getTime() < now().getTime()) {
      await discard(row, "expired");
      throw new UploadError(410, "This upload expired. Please upload the file again.");
    }
    const running = inflight.get(row.id);
    if (running) return running;
    const p = runFinalize(row).finally(() => inflight.delete(row.id));
    inflight.set(row.id, p);
    return p;
  }

  async function remove(input: FinalizeInput): Promise<{ ok: true }> {
    const row = await owned(input.id, input.draftToken);
    if (row.orderId) throw new UploadError(409, "This document is already part of an order.");
    const kind = (row.kind ?? kindOfExt(row.ext as Ext)) as Kind;
    try {
      await deps.storage.remove(allPaths(row.id, kind));
    } catch (e) {
      console.error("[upload] delete failed:", e);
      throw new UploadError(502, "Could not delete the file right now. Please try again.");
    }
    await deps.store.remove(row.id);
    return { ok: true };
  }

  return { authorize, finalize, remove, semaphore: sem };
}
