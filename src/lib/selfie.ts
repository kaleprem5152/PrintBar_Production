/** Selfies sent from the landing page for PrintBar's advertising. Shared by the browser, the server and the tests. */
export const SELFIE_CONSENT = {
  /** Saved in every selfie's file name as proof of what the person agreed to. Raise it whenever `text` changes. */
  version: 1,
  text: "I am 18 or older, and everyone in this photo agrees that PrintBar may keep it and use it in advertisements, such as posters, social media and this website.",
} as const;

export const SELFIE_MAX_BYTES = 3 * 1024 * 1024;
/** Longest side of the saved photo, in pixels. Large enough for social media and an A5 print. */
export const SELFIE_MAX_EDGE = 2048;

/** Scales a camera frame down (never up) so its longest side fits SELFIE_MAX_EDGE. */
export function fitSelfie(width: number, height: number): { width: number; height: number } {
  const k = Math.min(1, SELFIE_MAX_EDGE / Math.max(width, height));
  return { width: Math.round(width * k), height: Math.round(height * k) };
}
