// Landing-page selfies: photo checks, file names, storage cap, and separation from the document cleanup.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fitSelfie, SELFIE_MAX_EDGE } from "../src/lib/selfie.ts";
import { cleanJpeg, newSelfieName, parseSelfieName, SELFIE_STORE_LIMIT, storeIsFull } from "../src/lib/server/selfie-core.ts";

const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");

const segment = (marker, body) => {
  const head = Buffer.from([0xff, marker, 0, 0]);
  head.writeUInt16BE(body.length + 2, 2);
  return Buffer.concat([head, body]);
};
const frame = (w, h) => {
  const b = Buffer.from([8, 0, 0, 0, 0, 1, 1, 0x11, 0]);
  b.writeUInt16BE(h, 1);
  b.writeUInt16BE(w, 3);
  return segment(0xc0, b);
};
const SOI = Buffer.from([0xff, 0xd8]);
const scan = Buffer.concat([segment(0xda, Buffer.from([1, 1, 0, 0, 63, 0])), Buffer.from([1, 2, 3, 0xff, 0xd9])]);
const jfif = segment(0xe0, Buffer.from("JFIF\0"));

test("a photo keeps its picture data and loses EXIF, IPTC and comments", () => {
  const exif = segment(0xe1, Buffer.from("Exif\0\0GPS 16.7,74.3"));
  const iptc = segment(0xed, Buffer.from("Photoshop"));
  const note = segment(0xfe, Buffer.from("comment"));
  const out = cleanJpeg(Buffer.concat([SOI, jfif, exif, iptc, note, frame(1200, 1600), scan]));
  assert.deepEqual(out, Buffer.concat([SOI, jfif, frame(1200, 1600), scan]));
});

test("anything that is not a sensible JPEG photo is refused", () => {
  assert.equal(cleanJpeg(Buffer.alloc(0)), null);
  assert.equal(cleanJpeg(Buffer.from("<svg onload=alert(1)>")), null);
  assert.equal(cleanJpeg(Buffer.concat([SOI, jfif, scan])), null, "no size");
  assert.equal(cleanJpeg(Buffer.concat([SOI, frame(50, 50), scan])), null, "tiny");
  assert.equal(cleanJpeg(Buffer.concat([SOI, frame(20000, 20000), scan])), null, "huge");
  assert.equal(cleanJpeg(Buffer.concat([SOI, frame(800, 800)])), null, "cut off");
  assert.equal(cleanJpeg(Buffer.concat([SOI, Buffer.from([0xff, 0xe1, 0xff, 0xff, 1])])), null, "bad length");
});

test("the file name carries the time, the consent version and the code", () => {
  const { name, code } = newSelfieName(1, new Date("2026-12-23T11:50:25.123Z"));
  assert.match(name, /^20261223T115025Z-c1-[A-Z2-9]{6}\.jpg$/);
  assert.deepEqual(parseSelfieName(name), { code, consentVersion: 1, takenAt: "2026-12-23T11:50:25.000Z" });
  for (const bad of ["", "../secret.jpg", `x/${name}`, `${name}.meta`, name.toLowerCase()]) assert.equal(parseSelfieName(bad), null);
});

test("selfies stop before they fill the storage shared with print files", () => {
  assert.equal(storeIsFull([], 1000), false);
  assert.equal(storeIsFull([{ size: SELFIE_STORE_LIMIT.bytes }], 1), true);
  assert.equal(storeIsFull(Array(SELFIE_STORE_LIMIT.files).fill({ size: 1 }), 1), true);
});

test("photos are scaled down but never up", () => {
  assert.deepEqual(fitSelfie(4096, 3072), { width: SELFIE_MAX_EDGE, height: 1536 });
  assert.deepEqual(fitSelfie(720, 1280), { width: 720, height: 1280 });
});

test("the document cleanup and the selfies use different buckets", () => {
  assert.match(read("src/lib/server/selfie-storage.ts"), /SELFIE_BUCKET = "printbar-selfies"/);
  assert.doesNotMatch(read("src/lib/server/cleanup.ts"), /printbar-selfies/);
});
