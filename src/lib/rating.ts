/** Star ratings on the kiosk completion screen. Pure: shared by the screen, the API route and the tests. */
export const RATING_LABELS = ["Poor", "Fair", "Good", "Very good", "Excellent"] as const;
export const MAX_STARS = RATING_LABELS.length;

/** A whole number of stars from 1 to 5, or null for anything else. */
export function parseStars(v: unknown): number | null {
  return typeof v === "number" && Number.isInteger(v) && v >= 1 && v <= MAX_STARS ? v : null;
}
