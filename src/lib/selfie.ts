/** Selfies sent from the landing page for PrintBar's advertising. Shared by the browser, the server and the tests. */
export const SELFIE_CONSENT = {
  /** Saved in every selfie's file name as proof of what the person agreed to. Raise it whenever `text` changes. */
  version: 1,
  text: "I agree, and so does everyone in this photo, that PrintBar may keep it and use it in advertisements, such as posters, social media and this website.",
} as const;

/** Longest side of the saved picture, in pixels. Large enough for social media and an A5 print. */
export const SELFIE_MAX_EDGE = 2048;
export const SELFIE_MAX_BYTES = 3 * 1024 * 1024;

/**
 * The SnapShot frame: black, with a rounded 3:4 portrait photo and dot-matrix lettering along the bottom.
 * Measured in its own units; the live view (SVG) and the saved picture (canvas) both scale it.
 */
export const FRAME = {
  width: 1296,
  height: 1804,
  photo: { x: 48, y: 48, width: 1200, height: 1600, radius: 52 },
  left: "PRINTBAR",
  right: "SNAPSHOT",
  dotRadius: 2.9,
} as const;

const DOT_PITCH = 7;
/** 5 x 7 dot letters, one string per row. Only the letters the frame uses. */
const LETTERS: Record<string, string[]> = {
  A: ["01110", "10001", "10001", "11111", "10001", "10001", "10001"],
  B: ["11110", "10001", "10001", "11110", "10001", "10001", "11110"],
  H: ["10001", "10001", "10001", "11111", "10001", "10001", "10001"],
  I: ["01110", "00100", "00100", "00100", "00100", "00100", "01110"],
  N: ["10001", "11001", "10101", "10101", "10011", "10001", "10001"],
  O: ["01110", "10001", "10001", "10001", "10001", "10001", "01110"],
  P: ["11110", "10001", "10001", "11110", "10000", "10000", "10000"],
  R: ["11110", "10001", "10001", "11110", "10100", "10010", "10001"],
  S: ["01111", "10000", "10000", "01110", "00001", "00001", "11110"],
  T: ["11111", "00100", "00100", "00100", "00100", "00100", "00100"],
};

/** Centres of every white dot in the frame's lettering. */
export function frameDots(): { x: number; y: number }[] {
  const { photo, left, right } = FRAME;
  const middle = (photo.y + photo.height + FRAME.height) / 2;
  const word = (text: string, startX: number) =>
    [...text].flatMap((letter, i) =>
      (LETTERS[letter] ?? []).flatMap((row, y) =>
        [...row].flatMap((dot, x) => (dot === "1" ? [{ x: startX + (i * 6 + x) * DOT_PITCH, y: middle + (y - 3) * DOT_PITCH }] : [])),
      ),
    );
  const inset = 12;
  const rightWidth = (right.length * 6 - 2) * DOT_PITCH;
  return [...word(left, photo.x + inset), ...word(right, photo.x + photo.width - inset - rightWidth)];
}

/**
 * Where to cut a 3:4 portrait from the middle of a picture, and how much to scale the frame so that the photo is
 * never enlarged and the saved picture's longest side stays within SELFIE_MAX_EDGE.
 */
export function frameFit(width: number, height: number): { crop: { x: number; y: number; width: number; height: number }; scale: number } {
  const ratio = FRAME.photo.width / FRAME.photo.height;
  const w = Math.min(width, height * ratio);
  const h = w / ratio;
  return { crop: { x: (width - w) / 2, y: (height - h) / 2, width: w, height: h }, scale: Math.min(w / FRAME.photo.width, SELFIE_MAX_EDGE / FRAME.height) };
}
