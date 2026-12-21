// Shared helpers for scenarios that need a real uploaded document first (C, D, E).
import http from "k6/http";
import { sleep } from "k6";
import { BASE_URL, JSON_HEADERS, track } from "./common.js";

/** authorize -> PUT -> finalize for one in-memory file. Returns finalize metadata or null. */
export function uploadOne(file, name) {
  const a = track(http.post(`${BASE_URL}/api/upload/authorize`, JSON.stringify({ filename: name, size: file.byteLength, type: "application/pdf" }), { headers: JSON_HEADERS, tags: { kind: "authorize" } }));
  if (a.status === 429) {
    sleep(Number(a.headers["Retry-After"] || 5));
    return null;
  }
  if (a.status !== 200) return null;
  const auth = a.json();
  const p = http.put(auth.uploadUrl, file, { headers: { "Content-Type": auth.contentType || "application/pdf" }, timeout: "5m", tags: { kind: "storage_put" } });
  if (p.status < 200 || p.status >= 300) return null;
  for (let i = 0; i < 4; i++) {
    const f = track(http.post(`${BASE_URL}/api/upload/finalize`, JSON.stringify({ id: auth.id, draftToken: auth.draftToken }), { headers: JSON_HEADERS, timeout: "70s", tags: { kind: "finalize" } }));
    // draftToken is needed by POST /api/orders (a document must belong to the caller's upload session)
    if (f.status === 200) return { ...f.json(), draftToken: auth.draftToken };
    if (f.status === 503 || f.status === 409) {
      sleep(Number(f.headers["Retry-After"] || i + 1));
      continue;
    }
    return null;
  }
  return null;
}

/** POST /api/orders for one finalized document. Returns the raw k6 response. */
export function createOrder(meta) {
  const body = {
    draftToken: meta.draftToken,
    docs: [{ id: meta.id, name: meta.name, size: meta.size, pages: meta.pages }],
    copies: 1,
    colorMode: "bw",
    paperSize: "A4",
    sides: "single",
    orientation: "portrait",
    pagesPerSheet: 1,
  };
  return track(http.post(`${BASE_URL}/api/orders`, JSON.stringify(body), { headers: JSON_HEADERS, tags: { kind: "order" } }));
}
