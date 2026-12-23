/**
 * Where each page sits on an A4 sheet. Pure and client-safe: the print server (imposition.ts) and the
 * on-screen preview use the same numbers, so what the customer sees is what the printer gets.
 *
 * `orientation` is the direction of the SHEET as the reader holds it.
 */
import type { Orientation } from "./config";
import type { PagesPerSheet } from "./pricing";

export type Size = { width: number; height: number };
/** Points, origin at the bottom-left of the sheet (PDF convention). */
export type Rect = Size & { x: number; y: number };

export const A4_SHORT = 595.28;
export const A4_LONG = 841.89;
/** 0.25 inch: outside this the printers cannot reach the paper. */
export const SHEET_MARGIN = 18;
/** Pages this close to A4 are printed at 100%, not shrunk into the margins. */
const A4_TOLERANCE = 3;

export function sheetSize(orientation: Orientation): Size {
  return orientation === "landscape" ? { width: A4_LONG, height: A4_SHORT } : { width: A4_SHORT, height: A4_LONG };
}

function grid(pagesPerSheet: PagesPerSheet, orientation: Orientation): { cols: number; rows: number } {
  const landscape = orientation === "landscape";
  switch (pagesPerSheet) {
    case 2: return landscape ? { cols: 2, rows: 1 } : { cols: 1, rows: 2 };
    case 4: return { cols: 2, rows: 2 };
    case 6: return landscape ? { cols: 3, rows: 2 } : { cols: 2, rows: 3 };
    default: return { cols: 1, rows: 1 };
  }
}

/** The cells of one sheet in reading order: left to right, then down. */
export function sheetSlots(pagesPerSheet: PagesPerSheet, orientation: Orientation): Rect[] {
  const sheet = sheetSize(orientation);
  const { cols, rows } = grid(pagesPerSheet, orientation);
  const width = (sheet.width - SHEET_MARGIN * (cols + 1)) / cols;
  const height = (sheet.height - SHEET_MARGIN * (rows + 1)) / rows;
  const slots: Rect[] = [];
  for (let row = 0; row < rows; row++) {
    for (let col = 0; col < cols; col++) {
      slots.push({
        x: SHEET_MARGIN + col * (width + SHEET_MARGIN),
        y: sheet.height - (row + 1) * (height + SHEET_MARGIN),
        width,
        height,
      });
    }
  }
  return slots;
}

/** Final position of a page (or picture) of size `item` in cell `slot`: whole page visible, centred, never cropped. */
export function placeInSlot(
  item: Size,
  slot: number,
  pagesPerSheet: PagesPerSheet,
  orientation: Orientation,
  opts: { enlarge?: boolean } = {},
): Rect {
  const sheet = sheetSize(orientation);
  if (
    pagesPerSheet === 1 &&
    Math.abs(item.width - sheet.width) <= A4_TOLERANCE &&
    Math.abs(item.height - sheet.height) <= A4_TOLERANCE
  ) {
    return { x: 0, y: 0, ...sheet };
  }
  const cell = sheetSlots(pagesPerSheet, orientation)[slot];
  const fit = Math.min(cell.width / item.width, cell.height / item.height);
  const scale = opts.enlarge === false ? Math.min(fit, 1) : fit;
  const width = item.width * scale;
  const height = item.height * scale;
  return { x: cell.x + (cell.width - width) / 2, y: cell.y + (cell.height - height) / 2, width, height };
}

/**
 * The sheet direction that prints these pages largest. Pre-selected until the customer picks one:
 * two portrait pages fit best side by side on a landscape sheet, and the other way round.
 */
export function suggestOrientation(pageIsLandscape: boolean, pagesPerSheet: PagesPerSheet): Orientation {
  const landscape = pagesPerSheet === 2 ? !pageIsLandscape : pageIsLandscape;
  return landscape ? "landscape" : "portrait";
}
