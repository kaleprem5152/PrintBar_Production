// Files prepared ahead of the PIN (print-cache.ts) and the instant job announcement to the kiosk (job-signal.ts).
import test from "node:test";
import assert from "node:assert/strict";
import { createPrintCache } from "../src/lib/server/print-cache.ts";
import { announceJob, waitForJobs } from "../src/lib/server/job-signal.ts";

const cache = (over = {}) => createPrintCache({ maxBytes: 100, ttlMs: 60_000, sizeOf: (v) => v.length, ...over });
const settle = () => new Promise((r) => setImmediate(r));
const never = new AbortController().signal;

test("a prepared file is built once per document and settings, also while it is still being built", async () => {
  const c = cache();
  let built = 0;
  const make = async () => {
    built++;
    await settle();
    return "x".repeat(10);
  };
  const [a, b] = await Promise.all([c.get("d1", "portrait", make), c.get("d1", "portrait", make)]);
  assert.equal(a, b);
  await c.get("d1", "portrait", make);
  assert.equal(built, 1);
  await c.get("d1", "landscape", make);
  assert.equal(built, 2, "other settings are another file");
});

test("a failure is reported but not remembered", async () => {
  const c = cache();
  await assert.rejects(c.get("d1", "", async () => { throw new Error("storage down"); }));
  await settle();
  assert.equal(await c.get("d1", "", async () => "ok"), "ok");
});

test("memory stays bounded: the oldest files go first", async () => {
  const c = cache();
  for (const id of ["a", "b", "c"]) await c.get(id, "", async () => "x".repeat(40));
  await settle();
  assert.deepEqual(c.stats(), { files: 2, bytes: 80 });
  await c.get("huge", "", async () => "x".repeat(500));
  await settle();
  assert.deepEqual(c.stats(), { files: 0, bytes: 0 });
});

test("a deleted document leaves memory, even if it was still being prepared", async () => {
  const c = cache();
  await c.get("a", "1", async () => "x".repeat(10));
  await c.get("a", "2", async () => "x".repeat(10));
  const slow = c.get("a", "3", async () => { await settle(); return "x".repeat(10); });
  c.dropDocument("a");
  await slow;
  await settle();
  assert.deepEqual(c.stats(), { files: 0, bytes: 0 });
});

test("prepared files expire", async () => {
  const c = cache({ ttlMs: 20 });
  await c.get("a", "", async () => "xx");
  await new Promise((r) => setTimeout(r, 50));
  assert.deepEqual(c.stats(), { files: 0, bytes: 0 });
});

test("a waiting kiosk hears of a job at once", async () => {
  let jobs = [];
  const t = performance.now();
  const answer = waitForJobs(async () => jobs, 5_000, never);
  setTimeout(() => { jobs = ["PB-1"]; announceJob(); }, 30);
  assert.deepEqual(await answer, ["PB-1"]);
  assert.ok(performance.now() - t < 1_000);
});

test("a job announced while the database is being read is not missed", async () => {
  let reads = 0;
  const list = async () => {
    if (++reads === 1) { announceJob(); return []; }
    return ["PB-1"];
  };
  const t = performance.now();
  assert.deepEqual(await waitForJobs(list, 5_000, never), ["PB-1"]);
  assert.ok(performance.now() - t < 1_000);
});

test("without an announcement (another app instance took the PIN) the database is read again", async () => {
  let reads = 0;
  assert.deepEqual(await waitForJobs(async () => (++reads >= 3 ? ["PB-1"] : []), 5_000, never, 10), ["PB-1"]);
});

test("the wait ends empty after its time, at once with no wait, and when the kiosk hangs up", async () => {
  assert.deepEqual(await waitForJobs(async () => [], 40, never, 10), []);
  let reads = 0;
  await waitForJobs(async () => { reads++; return []; }, 0, never);
  assert.equal(reads, 1);
  const ctl = new AbortController();
  setTimeout(() => ctl.abort(), 20);
  const t = performance.now();
  await waitForJobs(async () => [], 5_000, ctl.signal);
  assert.ok(performance.now() - t < 1_000);
});
