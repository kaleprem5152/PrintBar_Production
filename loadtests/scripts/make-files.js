#!/usr/bin/env node
// Generates valid PDFs of 1/5/10/20/25 MB into loadtests/.files/ (git-ignored, never committed).
// Each file is a real one-page PDF; the size is reached with an incompressible, uncompressed
// stream object, so signature check and page counting behave like a real upload.
// Usage: node loadtests/scripts/make-files.js [outDir]
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");

const MB = 1024 * 1024;
const SIZES = [1, 5, 10, 20, 25];
const outDir = path.resolve(process.argv[2] || path.join(__dirname, "..", ".files"));
fs.mkdirSync(outDir, { recursive: true });

function buildPdf(targetBytes) {
  const parts = [];
  const offsets = [];
  let len = 0;
  const push = (b) => {
    const buf = Buffer.isBuffer(b) ? b : Buffer.from(b, "latin1");
    parts.push(buf);
    len += buf.length;
  };
  const obj = (n, body) => {
    offsets[n] = len;
    push(`${n} 0 obj\n${body}\nendobj\n`);
  };
  push("%PDF-1.4\n%\xE2\xE3\xCF\xD3\n");
  obj(1, "<< /Type /Catalog /Pages 2 0 R >>");
  obj(2, "<< /Type /Pages /Kids [3 0 R] /Count 1 >>");
  obj(3, "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>");
  const text = "BT /F1 24 Tf 72 760 Td (PrintBar load test file) Tj ET";
  obj(4, `<< /Length ${text.length} >>\nstream\n${text}\nendstream`);
  obj(5, "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>");
  // padding object, sized so the final file is just under targetBytes (exact tail computed below)
  const tailEstimate = 700;
  const padLen = Math.max(1, targetBytes - len - tailEstimate);
  offsets[6] = len;
  push(`6 0 obj\n<< /Length ${padLen} >>\nstream\n`);
  push(crypto.randomBytes(padLen));
  push("\nendstream\nendobj\n");
  const xrefAt = len;
  let xref = "xref\n0 7\n0000000000 65535 f \n";
  for (let i = 1; i <= 6; i++) xref += String(offsets[i]).padStart(10, "0") + " 00000 n \n";
  push(xref);
  push(`trailer\n<< /Size 7 /Root 1 0 R >>\nstartxref\n${xrefAt}\n%%EOF\n`);
  return Buffer.concat(parts);
}

for (const mb of SIZES) {
  const target = mb * MB - 1024; // stay safely under the 25 MB (25 * 1024 * 1024) app limit
  const buf = buildPdf(target);
  const file = path.join(outDir, `sample-${mb}mb.pdf`);
  fs.writeFileSync(file, buf);
  console.log(`${file}  ${(buf.length / MB).toFixed(2)} MiB`);
}
