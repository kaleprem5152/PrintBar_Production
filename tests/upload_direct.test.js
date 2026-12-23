// Direct-upload tests. Import the real src/lib/server/upload-core.ts and inject a fake
// store + fake storage client. Nothing here talks to Supabase or Postgres.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import JSZip from "jszip";
import { PDFDocument } from "pdf-lib";
import {
  LIMITS,
  UploadError,
  createRateLimiter,
  createUploadService,
  extensionOf,
  hashToken,
  sanitizeFilename,
  sniffKind,
  verifyAndCount,
} from "../src/lib/server/upload-core.ts";

/* ---------- fakes ---------- */
function fakes(opts = {}) {
  const rows = new Map();
  const objects = new Map(); // path -> Buffer
  const calls = { download: 0, remove: [], signed: [] };
  let clock = new Date("2026-12-05T10:00:00Z");
  const store = {
    async get(id) { return rows.has(id) ? { ...rows.get(id) } : null; },
    async insertWithLimit(row, max, now) {
      const live = [...rows.values()].filter(
        (r) => r.draftHash === row.draftHash && (r.status === "ready" || (r.status === "uploading" && r.expiresAt > now)),
      );
      if (live.length >= max) return false;
      rows.set(row.id, { ...row });
      return true;
    },
    async update(id, patch) { rows.set(id, { ...rows.get(id), ...patch }); },
    async remove(id) { rows.delete(id); },
  };
  const storage = {
    async createSignedUpload(path) {
      if (opts.signFails) throw new Error("boom");
      calls.signed.push(path);
      return { url: `https://fake.supabase.co/storage/v1/object/upload/sign/b/${path}?token=t` };
    },
    async download(path, max) {
      calls.download++;
      if (opts.downloadDelay) await new Promise((r) => setTimeout(r, opts.downloadDelay));
      const b = objects.get(path);
      if (!b) return { status: "missing" };
      if (b.length > max) return { status: "too_large" };
      return { status: "ok", buffer: b };
    },
    async writeMeta(id) { objects.set(`${id}.meta`, Buffer.from("{}")); },
    async writePdf(id, pdf) { objects.set(`${id}.pdf`, Buffer.from(pdf)); },
    async remove(paths) { calls.remove.push(...paths); for (const p of paths) objects.delete(p); },
  };
  const svc = createUploadService({
    store, storage, now: () => clock,
    rateLimit: opts.rateLimit,
    wordToPdf: opts.wordToPdf ?? (async () => pdfBytes(6)),
    maxConcurrentFinalizes: opts.maxConcurrentFinalizes,
    finalizeQueueTimeoutMs: opts.finalizeQueueTimeoutMs,
  });
  return { rows, objects, calls, svc, tick: (ms) => { clock = new Date(clock.getTime() + ms); } };
}

const rejects = (p, status, re) =>
  assert.rejects(p, (e) => e instanceof UploadError && e.status === status && (!re || re.test(e.message)), `expected UploadError ${status}`);

async function pdfBytes(pages) {
  const d = await PDFDocument.create();
  for (let i = 0; i < pages; i++) d.addPage();
  return Buffer.from(await d.save({ useObjectStreams: true }));
}
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(64, 1)]);
const JPG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(64, 2)]);
const DOC = Buffer.concat([Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]), Buffer.alloc(60000, 3)]);
async function docxBytes({ pages, wordEntry = true } = {}) {
  const z = new JSZip();
  z.file("[Content_Types].xml", "<Types/>");
  if (wordEntry) z.file("word/document.xml", "<w:document/>");
  if (pages) z.file("docProps/app.xml", `<Properties><Pages>${pages}</Pages></Properties>`);
  return Buffer.from(await z.generateAsync({ type: "uint8array" }));
}

/** authorize + put the object in fake storage + return the authorize result. */
async function upload(f, name, bytes, { type, token, declaredSize } = {}) {
  const auth = await f.svc.authorize({ filename: name, size: declaredSize ?? bytes.length, type, draftToken: token });
  const path = new URL(auth.uploadUrl).pathname.split("/sign/b/")[1];
  f.objects.set(path, bytes);
  return auth;
}

/* ---------- signatures ---------- */
test("sniffKind recognises real signatures and rejects garbage", async () => {
  assert.equal(sniffKind(await pdfBytes(1)), "pdf");
  assert.equal(sniffKind(PNG), "png");
  assert.equal(sniffKind(JPG), "jpg");
  assert.equal(sniffKind(await docxBytes({ pages: 1 })), "zip");
  assert.equal(sniffKind(DOC), "ole");
  assert.equal(sniffKind(Buffer.from("MZ\x90\x00 this is an exe")), null);
});

test("finalize accepts valid PDF/PNG/JPG/DOCX/DOC and counts pages on the server", async () => {
  const f = fakes();
  const token = "a".repeat(64);
  const cases = [
    ["a.pdf", await pdfBytes(7), 7, false, "pdf"],
    ["b.png", PNG, 1, false, "png"],
    ["c.JPEG", JPG, 1, false, "jpg"],
    ["d.docx", await docxBytes({ pages: 4 }), 6, false, "docx"], // counted from the converted PDF, not the file's own claim of 4
    ["e.doc", DOC, 6, false, "doc"],
  ];
  for (const [name, bytes, pages, estimated, kind] of cases) {
    const a = await upload(f, name, bytes, { token });
    const r = await f.svc.finalize({ id: a.id, draftToken: token });
    assert.equal(r.pages, pages, name);
    assert.equal(r.estimated, estimated, name);
    assert.equal(r.kind, kind, name);
    assert.equal(r.size, bytes.length);
  }
});

test("spoofed content is rejected and the object is deleted", async () => {
  const token = "b".repeat(64);
  const exe = Buffer.from("MZ\x90\x00 pretend I am a document".padEnd(200, "x"));
  const spoofs = [
    ["fake.pdf", exe],
    ["fake.png", await pdfBytes(1)], // a real PDF renamed .png
    ["fake.jpg", PNG],
    ["fake.docx", await docxBytes({ pages: 1, wordEntry: false })], // zip without word/
    ["fake2.docx", exe],
    ["fake.doc", await docxBytes({ pages: 1 })], // zip renamed .doc
  ];
  for (const [name, bytes] of spoofs) {
    const f = fakes();
    const a = await upload(f, name, bytes, { token });
    await rejects(f.svc.finalize({ id: a.id, draftToken: token }), 415, /does not match/);
    assert.ok([...f.objects.keys()].length === 0, `${name}: object must be deleted`);
    assert.equal(f.rows.get(a.id).status, "rejected");
  }
});

test("an unparseable PDF is rejected with a clear message, never priced from a hint", async () => {
  const f = fakes();
  const token = "c".repeat(64);
  const a = await upload(f, "broken.pdf", Buffer.from("%PDF-1.7\n garbage with no xref"), { token });
  await rejects(f.svc.finalize({ id: a.id, draftToken: token }), 422, /couldn't read the pages/);
  assert.equal(f.objects.size, 0);
  await assert.rejects(verifyAndCount("pdf", Buffer.from("%PDF-1.4\n")), UploadError);
});

/* ---------- size and type limits ---------- */
test("authorize enforces size, extension, empty file and MIME/extension mismatch", async () => {
  const f = fakes();
  await rejects(f.svc.authorize({ filename: "big.pdf", size: LIMITS.maxBytes + 1, type: "application/pdf" }), 413);
  await rejects(f.svc.authorize({ filename: "zero.pdf", size: 0 }), 400);
  await rejects(f.svc.authorize({ filename: "x.pdf", size: 1.5 }), 400);
  await rejects(f.svc.authorize({ filename: "x.pdf", size: "10" }), 400);
  await rejects(f.svc.authorize({ filename: "virus.exe", size: 10 }), 415, /Unsupported/);
  await rejects(f.svc.authorize({ filename: "noext", size: 10 }), 415);
  await rejects(f.svc.authorize({ filename: "a.pdf", size: 10, type: "image/png" }), 415, /does not match/);
  await rejects(f.svc.authorize({ filename: "a.png", size: 10, type: "application/pdf" }), 415);
  const ok = await f.svc.authorize({ filename: "a.pdf", size: LIMITS.maxBytes, type: "application/pdf" });
  assert.equal(ok.maxBytes, LIMITS.maxBytes);
  await f.svc.authorize({ filename: "a.pdf", size: 10, type: "" });
  await f.svc.authorize({ filename: "a.pdf", size: 10, type: "application/octet-stream" });
});

test("finalize trusts the stored bytes, not the declared size", async () => {
  const token = "d".repeat(64);
  // Oversize on storage (bucket limit bypassed): rejected + deleted.
  let f = fakes();
  let a = await upload(f, "a.pdf", Buffer.alloc(LIMITS.maxBytes + 1, 0x25), { token, declaredSize: 100 });
  await rejects(f.svc.finalize({ id: a.id, draftToken: token }), 413);
  assert.equal(f.objects.size, 0);
  // Different from what was declared: rejected + deleted.
  f = fakes();
  const pdf = await pdfBytes(2);
  a = await upload(f, "a.pdf", pdf, { token, declaredSize: pdf.length + 10 });
  await rejects(f.svc.finalize({ id: a.id, draftToken: token }), 422, /size did not match/);
  assert.equal(f.objects.size, 0);
  // Never uploaded: 409, object/row kept so the client can retry.
  f = fakes();
  a = await f.svc.authorize({ filename: "a.pdf", size: 10, draftToken: token });
  await rejects(f.svc.finalize({ id: a.id, draftToken: token }), 409);
  assert.equal(f.rows.get(a.id).status, "uploading");
});

/* ---------- 5 document cap ---------- */
test("the 6th document in a draft is rejected server-side at authorize time", async () => {
  const f = fakes();
  const token = "e".repeat(64);
  for (let i = 0; i < 5; i++) await f.svc.authorize({ filename: `d${i}.pdf`, size: 100, draftToken: token });
  await rejects(f.svc.authorize({ filename: "d6.pdf", size: 100, draftToken: token }), 409, /up to 5/);
  // A different draft is unaffected.
  await f.svc.authorize({ filename: "other.pdf", size: 100, draftToken: "f".repeat(64) });
  // Parallel authorizes cannot race past the cap.
  const g = fakes();
  const t2 = "1".repeat(64);
  const res = await Promise.allSettled(Array.from({ length: 8 }, (_, i) => g.svc.authorize({ filename: `p${i}.pdf`, size: 10, draftToken: t2 })));
  assert.equal(res.filter((r) => r.status === "fulfilled").length, 5);
});

test("expired unfinalised uploads stop counting toward the cap and cannot be finalized", async () => {
  const f = fakes();
  const token = "2".repeat(64);
  const ids = [];
  for (let i = 0; i < 5; i++) ids.push((await f.svc.authorize({ filename: `d${i}.png`, size: PNG.length, draftToken: token })).id);
  f.tick(LIMITS.uploadTtlMs + 1000);
  await rejects(f.svc.finalize({ id: ids[0], draftToken: token }), 410);
  await f.svc.authorize({ filename: "new.png", size: 10, draftToken: token }); // slots freed
});

/* ---------- idempotency + concurrency ---------- */
test("finalize is idempotent: second call returns the same metadata without re-downloading", async () => {
  const f = fakes();
  const token = "3".repeat(64);
  const a = await upload(f, "a.pdf", await pdfBytes(3), { token });
  const [r1, r2] = await Promise.all([f.svc.finalize({ id: a.id, draftToken: token }), f.svc.finalize({ id: a.id, draftToken: token })]);
  assert.deepEqual(r1, r2);
  assert.equal(f.calls.download, 1, "concurrent duplicate shares one download");
  const r3 = await f.svc.finalize({ id: a.id, draftToken: token });
  assert.deepEqual(r3, r1);
  assert.equal(f.calls.download, 1, "later duplicate reads the stored record");
  assert.equal(r1.pages, 3);
});

test("finalize concurrency is capped; queued callers time out with 503 + Retry-After", async () => {
  const f = fakes({ maxConcurrentFinalizes: 1, finalizeQueueTimeoutMs: 30, downloadDelay: 120 });
  const token = "4".repeat(64);
  const a = await upload(f, "a.png", PNG, { token });
  const b = await upload(f, "b.png", PNG, { token });
  const first = f.svc.finalize({ id: a.id, draftToken: token });
  await new Promise((r) => setTimeout(r, 10));
  await assert.rejects(f.svc.finalize({ id: b.id, draftToken: token }), (e) => e instanceof UploadError && e.status === 503 && e.retryAfter > 0);
  await first;
  assert.equal(f.svc.semaphore.stats().active, 0);
  await f.svc.finalize({ id: b.id, draftToken: token }); // retry succeeds once capacity frees
});

/* ---------- isolation ---------- */
test("foreign or missing draft token cannot finalize or delete (no IDOR), owner can", async () => {
  const f = fakes();
  const owner = "5".repeat(64);
  const attacker = "6".repeat(64);
  const a = await upload(f, "a.png", PNG, { token: owner });
  await f.svc.finalize({ id: a.id, draftToken: owner });

  await rejects(f.svc.remove({ id: a.id, draftToken: attacker }), 404);
  await rejects(f.svc.remove({ id: a.id, draftToken: null }), 404);
  await rejects(f.svc.remove({ id: a.id, draftToken: "short" }), 404);
  await rejects(f.svc.finalize({ id: a.id, draftToken: attacker }), 404);
  assert.ok(f.rows.has(a.id), "row untouched");
  assert.ok(f.objects.has(`${a.id}.png`), "object untouched");

  // Unknown id looks identical to a foreign id.
  await rejects(f.svc.remove({ id: "00000000-0000-0000-0000-000000000000", draftToken: owner }), 404);
  // Malformed ids (traversal attempts) are refused before touching storage.
  for (const bad of ["../../etc/passwd", "..%2f..%2fx", `${a.id}/../x`, "", null, 42]) {
    await rejects(f.svc.remove({ id: bad, draftToken: owner }), 404);
  }
  assert.equal(f.calls.remove.length, 0);

  assert.deepEqual(await f.svc.remove({ id: a.id, draftToken: owner }), { ok: true });
  assert.equal(f.rows.has(a.id), false);
  assert.equal(f.objects.size, 0);
});

test("a document attached to an order cannot be deleted through the upload API", async () => {
  const f = fakes();
  const token = "7".repeat(64);
  const a = await upload(f, "a.png", PNG, { token });
  await f.svc.finalize({ id: a.id, draftToken: token });
  f.rows.get(a.id).orderId = "ORD-1";
  await rejects(f.svc.remove({ id: a.id, draftToken: token }), 409);
});

test("document ids and storage paths are random, never derived from the filename", async () => {
  const f = fakes();
  const ids = new Set();
  for (let i = 0; i < 20; i++) {
    const a = await f.svc.authorize({ filename: "same.pdf", size: 10 });
    assert.match(a.id, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
    assert.match(a.draftToken, /^[0-9a-f]{64}$/);
    ids.add(a.id);
  }
  assert.equal(ids.size, 20);
  assert.ok(f.calls.signed.every((p) => /^[0-9a-f-]{36}\.pdf$/.test(p)));
  // Draft token is stored only as a hash.
  const row = [...f.rows.values()][0];
  assert.match(row.draftHash, /^[0-9a-f]{64}$/);
  assert.notEqual(row.draftHash, undefined);
});

/* ---------- malicious filenames ---------- */
test("malicious filenames never reach the storage path and are neutralised for display", async () => {
  const evil = [
    "../../../etc/passwd.pdf",
    "..\\..\\windows\\system32\\x.pdf",
    "a/b/c.png",
    "name\u0000.pdf.exe.pdf",
    "<script>alert(1)</script>.pdf",
    "x".repeat(400) + ".pdf",
    "%2e%2e%2fsecret.pdf",
    "line\nbreak\r.pdf",
  ];
  const f = fakes();
  for (const name of evil) {
    const a = await f.svc.authorize({ filename: name, size: 10 });
    assert.doesNotMatch(a.name, /[\\/<>\u0000\n\r]/, name);
    assert.ok(a.name.length <= 120);
    assert.match(new URL(a.uploadUrl).pathname.split("/sign/b/")[1], /^[0-9a-f-]{36}\.(pdf|png)$/);
  }
  assert.equal(sanitizeFilename("../../x.pdf"), "x.pdf");
  assert.equal(sanitizeFilename(""), "document");
  assert.equal(extensionOf("a.pdf.exe"), null);
  assert.equal(extensionOf("archive.tar.pdf"), "pdf");
  await rejects(f.svc.authorize({ filename: "shell.php.exe", size: 10 }), 415);
  await rejects(f.svc.authorize({ filename: 123, size: 10 }), 400);
  await rejects(f.svc.authorize({ filename: "a.pdf", size: 10, draftToken: "not-hex" }), 400);
});

/* ---------- rate limit + failure paths ---------- */
test("authorize is rate limited per client", async () => {
  const f = fakes({ rateLimit: createRateLimiter(3, 60_000) });
  for (let i = 0; i < 3; i++) await f.svc.authorize({ filename: "a.pdf", size: 10, clientKey: "1.2.3.4" });
  await assert.rejects(f.svc.authorize({ filename: "a.pdf", size: 10, clientKey: "1.2.3.4" }), (e) => e.status === 429 && e.retryAfter > 0);
  await f.svc.authorize({ filename: "a.pdf", size: 10, clientKey: "5.6.7.8" });
});

test("if the signed URL cannot be created the reservation is rolled back", async () => {
  const f = fakes({ signFails: true });
  await rejects(f.svc.authorize({ filename: "a.pdf", size: 10, draftToken: "8".repeat(64) }), 502);
  assert.equal(f.rows.size, 0);
});

/* ---------- source guards ---------- */
const src = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");

test("no buffered upload path remains and the service key never reaches client code", () => {
  const old = src("src/app/api/upload/route.ts");
  assert.match(old, /status: 410/);
  assert.doesNotMatch(old, /formData\(|arrayBuffer\(/);
  for (const p of ["src/app/api/upload/authorize/route.ts", "src/app/api/upload/finalize/route.ts", "src/app/api/upload/[id]/route.ts"]) {
    assert.doesNotMatch(src(p), /formData\(|arrayBuffer\(/, p);
  }
  assert.doesNotMatch(src("src/lib/upload-client.ts"), /SERVICE_ROLE|SUPABASE_/);
  assert.doesNotMatch(src("src/components/print/Workspace.tsx"), /SERVICE_ROLE|SUPABASE_|"\/api\/upload"/);
  assert.doesNotMatch(src("src/lib/server/files.ts"), /export async function storeFile/);
});

test("hashToken is stable sha256", () => {
  assert.equal(hashToken("a"), "ca978112ca1bbdcafac231b39a23dc4da786eff8147c4e72b9807785afee48bb");
});

test("protected PDFs: counted when they can be unlocked, refused before payment when they cannot", async () => {
  const d = await PDFDocument.create();
  d.addPage(); d.addPage();
  const plain = await d.save({ useObjectStreams: false });
  // Only the /Encrypt entry matters here; decrypting itself is qpdf's job.
  const locked = Buffer.from(Buffer.from(plain).toString("latin1").replace(/trailer\s*<</, "trailer\n<< /Encrypt << /Filter /Standard >>"), "latin1");
  await assert.rejects(verifyAndCount("pdf", locked), (e) => e instanceof UploadError && e.status === 422 && /password/.test(e.message));
  await assert.rejects(verifyAndCount("pdf", locked, { unlockPdf: async () => { throw new Error("needs password"); } }), /password/);
  assert.deepEqual(await verifyAndCount("pdf", locked, { unlockPdf: async () => plain }), { pages: 2, estimated: false });
});

test("Word files: the converted PDF is stored for printing and deleted with the document", async () => {
  const f = fakes();
  const token = "d".repeat(64);
  const a = await upload(f, "letter.docx", await docxBytes({ pages: 1 }), { token });
  await f.svc.finalize({ id: a.id, draftToken: token });
  assert.ok(f.objects.has(`${a.id}.pdf`));
  await f.svc.remove({ id: a.id, draftToken: token });
  assert.equal(f.objects.size, 0);
});

test("Word files that cannot be converted are refused before payment; a busy converter can be retried", async () => {
  const token = "e".repeat(64);
  const bad = fakes({ wordToPdf: async () => { throw new Error("locked"); } });
  const a = await upload(bad, "x.docx", await docxBytes(), { token });
  await rejects(bad.svc.finalize({ id: a.id, draftToken: token }), 422, /save it as a PDF/);
  assert.equal(bad.objects.size, 0);

  let calls = 0;
  const busy = fakes({ wordToPdf: async () => { if (calls++ === 0) throw new UploadError(503, "busy"); return pdfBytes(2); } });
  const b = await upload(busy, "y.doc", DOC, { token });
  await rejects(busy.svc.finalize({ id: b.id, draftToken: token }), 503, /busy/);
  assert.equal((await busy.svc.finalize({ id: b.id, draftToken: token })).pages, 2);
});
