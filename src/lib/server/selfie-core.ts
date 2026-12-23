/**
 * Selfie rules without framework, storage or `server-only` imports, so tests import this exact module.
 * File name: <UTC time>-c<consent version>-<code>.jpg, for example 20261223T115025Z-c1-K7M4PQ.jpg.
 * The person is shown the code and quotes it to have the photo removed.
 */
import { randomInt } from "node:crypto";

const CODE_CHARS = "ABCDEFGHJKMNPQRSTUVWXYZ23456789"; // no I, L, O, 0 or 1
const NAME = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z-c(\d{1,3})-([A-Z2-9]{6})\.jpg$/;

/** All selfies together may use this much storage, because they share the Supabase quota with customers' print files. */
export const SELFIE_STORE_LIMIT = { bytes: 400 * 1024 * 1024, files: 1000 } as const;

export function newSelfieName(consentVersion: number, now: Date): { name: string; code: string } {
  const code = Array.from({ length: 6 }, () => CODE_CHARS[randomInt(CODE_CHARS.length)]).join("");
  const stamp = now.toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");
  return { name: `${stamp}-c${consentVersion}-${code}.jpg`, code };
}

export function parseSelfieName(name: string): { code: string; consentVersion: number; takenAt: string } | null {
  const m = NAME.exec(name);
  if (!m) return null;
  const [, y, mo, d, h, mi, s, version, code] = m;
  return { code, consentVersion: Number(version), takenAt: `${y}-${mo}-${d}T${h}:${mi}:${s}.000Z` };
}

export function storeIsFull(files: { size: number }[], incomingBytes: number): boolean {
  if (files.length >= SELFIE_STORE_LIMIT.files) return true;
  return files.reduce((sum, f) => sum + f.size, 0) + incomingBytes > SELFIE_STORE_LIMIT.bytes;
}

/**
 * Checks that the bytes are a JPEG photo of a sensible size and returns them without the metadata that can identify
 * a person or place (EXIF with GPS, XMP, IPTC, comments). Returns null for anything else.
 */
export function cleanJpeg(buf: Buffer): Buffer | null {
  if (buf.length < 4 || buf[0] !== 0xff || buf[1] !== 0xd8) return null;
  const kept: Buffer[] = [buf.subarray(0, 2)];
  let sized = false;
  let at = 2;
  while (at + 4 <= buf.length) {
    if (buf[at] !== 0xff) return null;
    const marker = buf[at + 1];
    if (marker === 0xff) {
      at += 1; // padding
      continue;
    }
    const end = at + 2 + buf.readUInt16BE(at + 2);
    if (end < at + 4 || end > buf.length) return null;
    const frame = marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
    if (frame) {
      if (end < at + 9) return null;
      const height = buf.readUInt16BE(at + 5);
      const width = buf.readUInt16BE(at + 7);
      if (Math.min(width, height) < 200 || Math.max(width, height) > 6000) return null;
      sized = true;
    }
    if (marker === 0xda) {
      if (!sized) return null;
      kept.push(buf.subarray(at));
      return Buffer.concat(kept);
    }
    // Keep APP0 (JFIF), APP2 (colour profile) and APP14 (Adobe colour); drop every other APPn and comments.
    const metadata = marker === 0xfe || (marker >= 0xe0 && marker <= 0xef && ![0xe0, 0xe2, 0xee].includes(marker));
    if (!metadata) kept.push(buf.subarray(at, end));
    at = end;
  }
  return null;
}
