// Print layout: the PDF the printer receives must match what the customer chose.
import "./helpers/ts-resolve.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { PDFDocument, PDFName, PDFRawStream, decodePDFRawStream, degrees } from "pdf-lib";

registerHooks({
  resolve: (s, c, next) => (s === "server-only" ? { url: "data:text/javascript,", shortCircuit: true } : next(s, c)),
});
const { imposeFile, jpegOrientation } = await import("../src/lib/server/imposition.ts");
const { placeInSlot, sheetSize, sheetSlots, suggestOrientation } = await import("../src/lib/sheet-layout.ts");

const A4 = [595.28, 841.89];
const near = (a, b, msg) => assert.ok(Math.abs(a - b) < 0.5, `${msg}: ${a} vs ${b}`);

async function pdf(count, size = A4, edit) {
  const d = await PDFDocument.create();
  for (let i = 0; i < count; i++) {
    const p = d.addPage(size);
    p.drawRectangle({ x: 10, y: 10, width: 20 + i, height: 20 });
    edit?.(p, d);
  }
  return d.save();
}

/** For each output page: the bounding box and turn of everything placed on it, in paper coordinates. */
async function placements(bytes) {
  const d = await PDFDocument.load(bytes);
  return d.getPages().map((page) => {
    near(page.getWidth(), A4[0], "paper is upright A4");
    near(page.getHeight(), A4[1], "paper is upright A4");
    assert.equal(page.getRotation().angle, 0);
    const contents = page.node.Contents();
    if (!contents) return [];
    const streams = contents instanceof PDFRawStream ? [contents] : contents.asArray().map((r) => d.context.lookup(r));
    const text = streams.map((s) => Buffer.from(decodePDFRawStream(s).decode()).toString("latin1")).join("\n");
    return [...text.matchAll(/q\s+([-\d.e ]+) cm\s+\/(\S+) Do\s+Q/g)].map(([, nums, name]) => {
      const [a, b, c, dd, e, f] = nums.trim().split(/\s+/).map(Number);
      const x = page.node.Resources().lookup(PDFName.of("XObject")).lookup(PDFName.of(name));
      const box = x.dict.lookup(PDFName.of("BBox"));
      const [w, h] = box ? [box.lookup(2).asNumber() - box.lookup(0).asNumber(), box.lookup(3).asNumber() - box.lookup(1).asNumber()] : [1, 1];
      const xs = [0, a * w, c * h, a * w + c * h].map((v) => v + e);
      const ys = [0, b * w, dd * h, b * w + dd * h].map((v) => v + f);
      const turn = Math.round((Math.atan2(b, a) * 180) / Math.PI);
      return { left: Math.min(...xs), right: Math.max(...xs), bottom: Math.min(...ys), top: Math.max(...ys), turn, ref: name };
    });
  });
}

const inside = (p) => assert.ok(p.left >= -0.5 && p.bottom >= -0.5 && p.right <= A4[0] + 0.5 && p.top <= A4[1] + 0.5, JSON.stringify(p));

test("portrait file printed landscape is turned and fits the paper, nothing cropped", async () => {
  const pages = await placements((await imposeFile(await pdf(2), "pdf", { orientation: "landscape" })).pdfBytes);
  assert.equal(pages.length, 2);
  for (const [p] of pages) {
    inside(p);
    assert.equal(p.turn, 90);
  }
});

test("a page that already matches the sheet prints at 100%", async () => {
  const [[p]] = await placements((await imposeFile(await pdf(1), "pdf")).pdfBytes);
  near(p.right - p.left, A4[0], "width");
  const [[l]] = await placements((await imposeFile(await pdf(1, [A4[1], A4[0]]), "pdf", { orientation: "landscape" })).pdfBytes);
  near(l.top - l.bottom, A4[1], "long side");
});

test("every layout and orientation keeps all pages on the paper without overlap", async () => {
  const src = await pdf(7);
  for (const orientation of ["portrait", "landscape"]) {
    for (const pagesPerSheet of [1, 2, 4, 6]) {
      const out = await imposeFile(src, "pdf", { orientation, pagesPerSheet });
      assert.equal(out.physicalSheetCount, Math.ceil(7 / pagesPerSheet));
      const pages = await placements(out.pdfBytes);
      assert.equal(pages.flat().length, 7, `${orientation} ${pagesPerSheet}-up`);
      for (const page of pages) {
        page.forEach(inside);
        page.forEach((p, i) =>
          page.slice(i + 1).forEach((q) =>
            assert.ok(p.right <= q.left || q.right <= p.left || p.top <= q.bottom || q.top <= p.bottom, "pages overlap"),
          ),
        );
      }
    }
  }
});

test("double-sided landscape: backs are turned the other way, single-sided are not", async () => {
  const src = await pdf(4);
  const turns = async (sides) =>
    (await placements((await imposeFile(src, "pdf", { orientation: "landscape", sides })).pdfBytes)).map(([p]) => p.turn);
  assert.deepEqual(await turns("double"), [90, -90, 90, -90]);
  assert.deepEqual(await turns("single"), [90, 90, 90, 90]);
});

test("page range, rotated pages, blank pages and pages with a shifted origin", async () => {
  assert.equal((await imposeFile(await pdf(9), "pdf", { pageRange: "2, 4-6", pagesPerSheet: 2 })).logicalPageCount, 4);
  const rotated = await pdf(1, [A4[1], A4[0]], (p) => p.setRotation(degrees(90)));
  const [[r]] = await placements((await imposeFile(rotated, "pdf")).pdfBytes);
  near(r.right - r.left, A4[0], "a sideways-stored portrait page is portrait");
  const shifted = await pdf(1, A4, (p) => p.setMediaBox(100, 200, ...A4));
  inside((await placements((await imposeFile(shifted, "pdf", { pagesPerSheet: 2 })).pdfBytes))[0][0]);
  const d = await PDFDocument.create();
  d.addPage(A4);
  assert.equal((await imposeFile(await d.save(), "pdf", { pagesPerSheet: 4 })).physicalSheetCount, 1);
});

test("filled form fields survive", async () => {
  const src = await pdf(1, A4, (p, d) => {
    const f = d.getForm().createTextField("name");
    f.setText("FILLED");
    f.addToPage(p, { x: 50, y: 50, width: 200, height: 40 });
  });
  const out = await PDFDocument.load((await imposeFile(src, "pdf", { orientation: "landscape" })).pdfBytes);
  const forms = out.context.enumerateIndirectObjects().map(([, o]) => o).filter((o) => o instanceof PDFRawStream);
  const text = forms.map((s) => { try { return Buffer.from(decodePDFRawStream(s).decode()).toString("latin1"); } catch { return ""; } }).join("\n");
  assert.match(text, /PbAnnot\S* Do/);
});

test("phone photos: the EXIF orientation flag is read", () => {
  const exif = (v) => Uint8Array.from([0xff, 0xd8, 0xff, 0xe1, 0, 34, 0x45, 0x78, 0x69, 0x66, 0, 0, 0x4d, 0x4d, 0, 0x2a, 0, 0, 0, 8, 0, 1, 1, 0x12, 0, 3, 0, 0, 0, 1, 0, v, 0, 0, 0, 0, 0, 0, 0xff, 0xda]);
  assert.equal(jpegOrientation(exif(6)), 6);
  assert.equal(jpegOrientation(exif(9)), 1);
  assert.equal(jpegOrientation(Uint8Array.from([0xff, 0xd8, 0xff, 0xda])), 1);
});

test("suggested orientation prints the pages largest", () => {
  for (const landscape of [false, true]) {
    const item = landscape ? { width: A4[1], height: A4[0] } : { width: A4[0], height: A4[1] };
    for (const n of [1, 2]) {
      const best = suggestOrientation(landscape, n);
      const other = best === "portrait" ? "landscape" : "portrait";
      assert.ok(placeInSlot(item, 0, n, best).width > placeInSlot(item, 0, n, other).width);
    }
  }
  assert.equal(sheetSlots(6, "landscape").length, 6);
  assert.deepEqual(sheetSize("landscape"), { width: A4[1], height: A4[0] });
});
