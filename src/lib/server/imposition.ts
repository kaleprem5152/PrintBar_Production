import "server-only";
import {
  PDFArray,
  PDFDict,
  PDFDocument,
  PDFName,
  PDFNumber,
  PDFRef,
  PDFStream,
  concatTransformationMatrix,
  drawObject,
  popGraphicsState,
  pushGraphicsState,
  type PDFPage,
} from "pdf-lib";
import type { Orientation, Sides } from "../config";
import { expandRange, type PagesPerSheet } from "../pricing";
import { unlockPdf } from "./pdf-unlock";
import { A4_LONG, A4_SHORT, placeInSlot, type Size } from "../sheet-layout";

export type ImpositionOptions = {
  pagesPerSheet?: PagesPerSheet; // 1, 2, 4, 6
  pageRange?: string | null;     // e.g. "1-5, 8, 11-13"
  orientation?: Orientation;     // direction of the sheet
  sides?: Sides;
};

export type ImposedPdf = { pdfBytes: Uint8Array; physicalSheetCount: number; logicalPageCount: number };

/** [a b c d e f]: x' = ax + cy + e, y' = bx + dy + f */
type Matrix = [number, number, number, number, number, number];

/** Apply `first`, then `second`. */
function multiply(first: Matrix, second: Matrix): Matrix {
  const [a, b, c, d, e, f] = first;
  const [A, B, C, D, E, F] = second;
  return [a * A + b * C, a * B + b * D, c * A + d * C, c * B + d * D, e * A + f * C + E, e * B + f * D + F];
}

/** Something that can be put in a cell: `matrix` maps the XObject's own space onto an upright (0,0)-(width,height) box. */
type Item = Size & { ref: PDFRef | null; matrix: Matrix; enlarge: boolean };

/* ───────────────────────── pictures ───────────────────────── */

/** EXIF orientation (1-8) of a JPEG. Phones store photos sideways plus this flag; pdf-lib ignores it. */
export function jpegOrientation(b: Uint8Array): number {
  const view = new DataView(b.buffer, b.byteOffset, b.byteLength);
  let o = 2;
  while (o + 4 <= b.length && b[o] === 0xff) {
    const marker = b[o + 1];
    if (marker === 0xda || marker === 0xd9) break; // image data: no EXIF before it
    const len = view.getUint16(o + 2);
    const isExif = marker === 0xe1 && o + 18 <= b.length && view.getUint32(o + 4) === 0x45786966;
    if (isExif) {
      const tiff = o + 10;
      const end = Math.min(b.length, o + 2 + len);
      const little = view.getUint16(tiff) === 0x4949;
      const ifd = tiff + view.getUint32(tiff + 4, little);
      if (ifd + 2 > end) return 1;
      const count = view.getUint16(ifd, little);
      for (let i = 0; i < count; i++) {
        const entry = ifd + 2 + i * 12;
        if (entry + 12 > end) return 1;
        if (view.getUint16(entry, little) === 0x0112) {
          const v = view.getUint16(entry + 8, little);
          return v >= 1 && v <= 8 ? v : 1;
        }
      }
      return 1;
    }
    o += 2 + len;
  }
  return 1;
}

/** Unit square (how PDF draws an image) -> upright unit square, per EXIF orientation. */
const EXIF_MATRIX: Record<number, Matrix> = {
  1: [1, 0, 0, 1, 0, 0],
  2: [-1, 0, 0, 1, 1, 0],
  3: [-1, 0, 0, -1, 1, 1],
  4: [1, 0, 0, -1, 0, 1],
  5: [0, -1, -1, 0, 1, 1],
  6: [0, -1, 1, 0, 0, 1],
  7: [0, 1, 1, 0, 0, 0],
  8: [0, 1, -1, 0, 1, 0],
};

async function imageItem(out: PDFDocument, bytes: Uint8Array, png: boolean): Promise<Item> {
  const image = png ? await out.embedPng(bytes) : await out.embedJpg(bytes);
  const exif = png ? 1 : jpegOrientation(bytes);
  const [width, height] = exif >= 5 ? [image.height, image.width] : [image.width, image.height];
  return { ref: image.ref, width, height, matrix: multiply(EXIF_MATRIX[exif], [width, 0, 0, height, 0, 0]), enlarge: false };
}

/* ───────────────────────── PDF pages ───────────────────────── */

const numbers = (a: PDFArray | undefined, n: number): number[] | null => {
  if (!a || a.size() < n) return null;
  const v = Array.from({ length: n }, (_, i) => a.lookupMaybe(i, PDFNumber)?.asNumber());
  return v.every((x) => x !== undefined) ? (v as number[]) : null;
};

/**
 * Draws visible annotations (filled form fields, signatures, stamps, highlights) into the page itself.
 * Placing a page on a sheet keeps only its content, so without this a filled form would print empty.
 */
function flattenAnnotations(page: PDFPage) {
  const annots = page.node.Annots();
  for (let i = 0; annots && i < annots.size(); i++) {
    const annot = annots.lookupMaybe(i, PDFDict);
    if (!annot) continue;
    const flags = annot.lookupMaybe(PDFName.of("F"), PDFNumber)?.asNumber() ?? 0;
    if (flags & 2 || !(flags & 4)) continue; // hidden, or not marked for printing
    if (annot.lookupMaybe(PDFName.of("Subtype"), PDFName) === PDFName.of("Popup")) continue;
    const states = annot.lookupMaybe(PDFName.of("AP"), PDFDict);
    if (!states) continue;

    let holder = states;
    let key = PDFName.of("N");
    const normal = holder.lookup(key);
    if (normal instanceof PDFDict) {
      const state = annot.lookupMaybe(PDFName.of("AS"), PDFName);
      if (!state) continue;
      holder = normal;
      key = state;
    }
    const ref = holder.get(key);
    const form = holder.lookup(key);
    if (!(ref instanceof PDFRef) || !(form instanceof PDFStream)) continue;

    const rect = numbers(annot.lookupMaybe(PDFName.of("Rect"), PDFArray), 4);
    const bbox = numbers(form.dict.lookupMaybe(PDFName.of("BBox"), PDFArray), 4);
    if (!rect || !bbox) continue;
    const m = (numbers(form.dict.lookupMaybe(PDFName.of("Matrix"), PDFArray), 6) ?? [1, 0, 0, 1, 0, 0]) as Matrix;
    // PDF spec 12.5.5: the transformed appearance box is stretched onto the annotation rectangle.
    const corners = [[0, 1], [2, 1], [0, 3], [2, 3]].map(([x, y]) => multiply([1, 0, 0, 1, bbox[x], bbox[y]], m).slice(4));
    const xs = corners.map((c) => c[0]);
    const ys = corners.map((c) => c[1]);
    const [x0, y0, w, h] = [Math.min(...xs), Math.min(...ys), Math.max(...xs) - Math.min(...xs), Math.max(...ys) - Math.min(...ys)];
    if (!(w > 0 && h > 0)) continue;
    const sx = Math.abs(rect[2] - rect[0]) / w;
    const sy = Math.abs(rect[3] - rect[1]) / h;
    if (!(sx > 0 && sy > 0)) continue;

    form.dict.set(PDFName.of("Type"), PDFName.of("XObject"));
    form.dict.set(PDFName.of("Subtype"), PDFName.of("Form"));
    const name = page.node.newXObject("PbAnnot", ref);
    page.pushOperators(
      pushGraphicsState(),
      concatTransformationMatrix(sx, 0, 0, sy, Math.min(rect[0], rect[2]) - x0 * sx, Math.min(rect[1], rect[3]) - y0 * sy),
      drawObject(name),
      popGraphicsState(),
    );
  }
}

async function pageItems(out: PDFDocument, src: PDFDocument, indices: number[]): Promise<Item[]> {
  const pages = indices.map((i) => src.getPage(i));
  const boxes = pages.map((page) => {
    // The visible part of the page: the crop box, limited to the media box.
    const media = page.getMediaBox();
    const crop = page.getCropBox();
    const left = Math.max(media.x, crop.x);
    const bottom = Math.max(media.y, crop.y);
    const right = Math.min(media.x + media.width, crop.x + crop.width);
    const top = Math.min(media.y + media.height, crop.y + crop.height);
    return right > left && top > bottom
      ? { left, bottom, right, top }
      : { left: media.x, bottom: media.y, right: media.x + media.width, top: media.y + media.height };
  });
  pages.forEach(flattenAnnotations);

  // A page without a content stream is simply blank; pdf-lib refuses to embed it.
  const drawable = pages.map((_, i) => i).filter((i) => pages[i].node.Contents());
  // One call for all pages, so fonts and pictures shared between pages are copied once.
  const embedded = await out.embedPages(drawable.map((i) => pages[i]), drawable.map((i) => boxes[i]));
  const refs = new Map(drawable.map((i, k) => [i, embedded[k].ref]));

  return pages.map((page, i) => {
    const w = boxes[i].right - boxes[i].left;
    const h = boxes[i].top - boxes[i].bottom;
    const turn = (((page.getRotation().angle % 360) + 360) % 360) as number;
    const matrix: Matrix =
      turn === 90 ? [0, -1, 1, 0, 0, w]
      : turn === 180 ? [-1, 0, 0, -1, w, h]
      : turn === 270 ? [0, 1, -1, 0, h, 0]
      : [1, 0, 0, 1, 0, 0];
    const sideways = turn === 90 || turn === 270;
    return { ref: refs.get(i) ?? null, width: sideways ? h : w, height: sideways ? w : h, matrix, enlarge: true };
  });
}

function selectPages(range: string | null | undefined, total: number): number[] {
  const set = expandRange(range, total);
  return Array.from({ length: total }, (_, i) => i).filter((i) => set.has(i + 1));
}

/* ───────────────────────── sheets ───────────────────────── */

/** Landscape sheet -> upright A4, top of the page towards the left edge of the paper. */
const LANDSCAPE_FRONT: Matrix = [0, 1, -1, 0, A4_SHORT, 0];
/** The same turned by 180 degrees, for the back of a double-sided sheet. */
const LANDSCAPE_BACK: Matrix = [0, -1, 1, 0, 0, A4_LONG];

/**
 * Builds the exact PDF the printer receives: page range, pages per sheet and orientation all applied.
 *
 * Every output page is an UPRIGHT A4 page; a landscape sheet has its content turned by 90 degrees. The paper that
 * comes out is the same, but nothing is left for the printer driver to rotate: CUPS crops a page whose direction
 * differs from the paper instead of fitting it. The kiosk must therefore print this file as "portrait"
 * (the claim route sends that).
 *
 * Double-sided jobs are flipped on the long edge of the paper. For landscape sheets the backs are turned the other
 * way round, so they read upright when the sheet is turned like a book page.
 *
 * Copies are made by the printer, not here.
 */
export async function imposeFile(bytes: Uint8Array, ext: string, options: ImpositionOptions = {}): Promise<ImposedPdf> {
  const out = await PDFDocument.create();
  let items: Item[];
  if (ext === "pdf") {
    const load = (b: Uint8Array) => PDFDocument.load(b, { ignoreEncryption: true, updateMetadata: false });
    let src = await load(bytes);
    // pdf-lib cannot decrypt: it would silently produce blank or garbled pages.
    if (src.isEncrypted) src = await load(await unlockPdf(bytes));
    const indices = selectPages(options.pageRange, src.getPageCount());
    if (!indices.length) throw new Error("Document contains 0 pages.");
    items = await pageItems(out, src, indices);
  } else {
    items = [await imageItem(out, bytes, ext === "png")];
  }

  const orientation = options.orientation ?? "portrait";
  const perSheet = options.pagesPerSheet ?? 1;
  const doubleSided = options.sides === "double";

  for (let i = 0; i < items.length; i += perSheet) {
    const page = out.addPage([A4_SHORT, A4_LONG]);
    const isBack = doubleSided && out.getPageCount() % 2 === 0;
    items.slice(i, i + perSheet).forEach((item, slot) => {
      if (!item.ref) return;
      const at = placeInSlot(item, slot, perSheet, orientation, { enlarge: item.enlarge });
      let m = multiply(item.matrix, [at.width / item.width, 0, 0, at.height / item.height, at.x, at.y]);
      if (orientation === "landscape") m = multiply(m, isBack ? LANDSCAPE_BACK : LANDSCAPE_FRONT);
      page.pushOperators(
        pushGraphicsState(),
        concatTransformationMatrix(...m),
        drawObject(page.node.newXObject("PbPage", item.ref)),
        popGraphicsState(),
      );
    });
  }

  return { pdfBytes: await out.save(), physicalSheetCount: out.getPageCount(), logicalPageCount: items.length };
}
