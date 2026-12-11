/**
 * Fixed design size of the kiosk terminal: a 10-inch landscape panel, 1280x800 CSS px.
 * Plain module (no imports) so node tests can load it.
 */
export const KW = 1280;
export const KH = 800;

/** Smallest text size (CSS px, at design scale) the kiosk UI may use. */
export const MIN_FONT_PX = 22;

/** Scale that fits the 1280x800 canvas inside a viewport without overflow. Never NaN, never <= 0. */
export function computeFitScale(viewportW: number, viewportH: number): number {
  if (!Number.isFinite(viewportW) || !Number.isFinite(viewportH) || viewportW <= 0 || viewportH <= 0) return 1;
  return Math.min(viewportW / KW, viewportH / KH);
}

/** Pixel size of the scaled stage. Integer sizes avoid sub-pixel scrollbars. */
export function stageSize(scale: number): { width: number; height: number } {
  return { width: Math.floor(KW * scale), height: Math.floor(KH * scale) };
}
