/**
 * Browser-side direct upload: authorize -> PUT straight to Supabase Storage -> finalize.
 * Handles progress, cancel, retry with backoff, and at most 3 uploads in flight.
 * Holds no secrets: the signed URL comes from our server and expires.
 */

export type UploadResult = { id: string; name: string; size: number; pages: number; estimated: boolean; kind: string; landscape?: boolean };

export class UploadFailure extends Error {
  retryable: boolean;
  retryAfterMs?: number;
  constructor(message: string, retryable = false, retryAfterMs?: number) {
    super(message);
    this.retryable = retryable;
    this.retryAfterMs = retryAfterMs;
  }
}

export type UploadHandle = { done: Promise<UploadResult>; cancel: () => void };

const MAX_PARALLEL = 3;
const MAX_ATTEMPTS = 4;
const DRAFT_HEADER = "x-upload-draft";

const sleep = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    if (signal.aborted) return reject(new DOMException("Cancelled", "AbortError"));
    const t = setTimeout(resolve, ms);
    signal.addEventListener(
      "abort",
      () => {
        clearTimeout(t);
        reject(new DOMException("Cancelled", "AbortError"));
      },
      { once: true },
    );
  });

const isAbort = (e: unknown) => e instanceof DOMException && e.name === "AbortError";

function newDraftToken(): string {
  const b = new Uint8Array(32);
  crypto.getRandomValues(b);
  return Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
}

async function postJson<T>(url: string, body: unknown, signal: AbortSignal): Promise<T> {
  let res: Response;
  try {
    res = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body), signal });
  } catch (e) {
    if (isAbort(e)) throw e;
    throw new UploadFailure("Network problem. Check your connection and retry.", true);
  }
  const j = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (res.ok) return j as T;
  const retryAfter = Number(res.headers.get("Retry-After"));
  const msg = typeof j.error === "string" ? j.error : "Upload failed. Please try again.";
  // 409 from finalize means "file not fully uploaded yet"; from authorize it means the 5-file cap.
  const retryable = res.status >= 500 || res.status === 429;
  throw new UploadFailure(msg, retryable, Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : undefined);
}

function putFile(url: string, file: File, contentType: string, onProgress: (frac: number) => void, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open("PUT", url);
    xhr.setRequestHeader("Content-Type", contentType);
    xhr.upload.onprogress = (e) => {
      if (e.lengthComputable) onProgress(e.loaded / e.total);
    };
    xhr.onload = () => {
      if (xhr.status >= 200 && xhr.status < 300) return resolve();
      // Signed URL expired or rejected: a fresh authorize can fix it, so let the caller retry.
      reject(new UploadFailure("The upload was interrupted. Retrying...", true));
    };
    xhr.onerror = () => reject(new UploadFailure("Network problem. Check your connection and retry.", true));
    xhr.ontimeout = () => reject(new UploadFailure("The upload timed out. Check your connection and retry.", true));
    xhr.timeout = 10 * 60 * 1000;
    signal.addEventListener(
      "abort",
      () => {
        xhr.abort();
        reject(new DOMException("Cancelled", "AbortError"));
      },
      { once: true },
    );
    xhr.send(file);
  });
}

export function createUploadClient() {
  const draftToken = newDraftToken();
  let running = 0;
  const waiting: (() => void)[] = [];

  const acquire = (signal: AbortSignal) =>
    new Promise<void>((resolve, reject) => {
      const go = () => {
        running++;
        resolve();
      };
      if (running < MAX_PARALLEL) return go();
      const entry = () => {
        signal.removeEventListener("abort", onAbort);
        go();
      };
      const onAbort = () => {
        const i = waiting.indexOf(entry);
        if (i >= 0) waiting.splice(i, 1);
        reject(new DOMException("Cancelled", "AbortError"));
      };
      signal.addEventListener("abort", onAbort, { once: true });
      waiting.push(entry);
    });
  const release = () => {
    running--;
    waiting.shift()?.();
  };

  function removeRemote(id: string) {
    void fetch(`/api/upload/${encodeURIComponent(id)}`, { method: "DELETE", headers: { [DRAFT_HEADER]: draftToken } }).catch(() => {});
  }

  function upload(file: File, onProgress: (percent: number) => void): UploadHandle {
    const ctrl = new AbortController();
    const { signal } = ctrl;
    let currentId: string | null = null;

    async function run(): Promise<UploadResult> {
      await acquire(signal);
      try {
        let lastError: UploadFailure | null = null;
        for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
          if (attempt > 0) {
            const backoff = lastError?.retryAfterMs ?? Math.min(8000, 1000 * 2 ** (attempt - 1));
            await sleep(backoff, signal);
          }
          try {
            onProgress(0);
            if (currentId) removeRemote(currentId); // abandon the previous attempt's slot
            currentId = null;
            const auth = await postJson<{ id: string; uploadUrl: string; contentType: string }>(
              "/api/upload/authorize",
              { filename: file.name, size: file.size, type: file.type, draftToken },
              signal,
            );
            currentId = auth.id;
            await putFile(auth.uploadUrl, file, auth.contentType, (f) => onProgress(Math.min(95, Math.round(f * 95))), signal);
            onProgress(96);
            // Finalize can legitimately be busy (503) or early (409): retry it in place.
            let result: UploadResult | null = null;
            for (let f = 0; f < 4 && !result; f++) {
              try {
                result = await postJson<UploadResult>("/api/upload/finalize", { id: auth.id, draftToken }, signal);
              } catch (e) {
                const busy = e instanceof UploadFailure && (e.retryable || /not finished uploading/i.test(e.message));
                if (!busy || f === 3) throw e;
                await sleep((e instanceof UploadFailure && e.retryAfterMs) || 1000 * (f + 1), signal);
              }
            }
            onProgress(100);
            return result as UploadResult;
          } catch (e) {
            if (isAbort(e)) throw e;
            if (e instanceof UploadFailure && e.retryable) {
              lastError = e;
              continue;
            }
            throw e;
          }
        }
        throw lastError ?? new UploadFailure("Upload failed. Please try again.");
      } finally {
        release();
      }
    }

    const done = run().catch((e) => {
      // Do not leave a half-finished object behind on failure or cancel.
      if (currentId) removeRemote(currentId);
      throw e;
    });
    return {
      done,
      cancel: () => ctrl.abort(),
    };
  }

  return { draftToken, upload, remove: removeRemote };
}

export type UploadClient = ReturnType<typeof createUploadClient>;
