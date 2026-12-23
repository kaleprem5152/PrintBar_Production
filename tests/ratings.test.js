// Star ratings on the kiosk completion screen, and the staff contact on problem screens.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { MAX_STARS, parseStars } from "../src/lib/rating.ts";
import { STAFF_CONTACT } from "../src/lib/staff-contact.ts";
import { rateOrderRequest, ratingShouldRetry } from "../src/components/kiosk/api.ts";

const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");

async function withFetch(replies, run) {
  const real = globalThis.fetch;
  const sent = [];
  globalThis.fetch = async (url, init) => {
    sent.push({ url, body: JSON.parse(init.body) });
    const status = replies[Math.min(sent.length, replies.length) - 1];
    if (status === null) throw new Error("offline");
    return new Response("{}", { status });
  };
  try {
    return { result: await run(), sent };
  } finally {
    globalThis.fetch = real;
  }
}

test("only whole numbers from 1 to 5 are stars", () => {
  assert.equal(MAX_STARS, 5);
  for (const n of [1, 2, 3, 4, 5]) assert.equal(parseStars(n), n);
  for (const bad of [0, 6, -1, 2.5, NaN, Infinity, "5", null, undefined, {}, [3]]) assert.equal(parseStars(bad), null);
});

test("a rating is sent to its own order and retried only when that can help", async () => {
  const ok = await withFetch([200], () => rateOrderRequest("PB-2026-00142", 4));
  assert.equal(ok.result, true);
  assert.deepEqual(ok.sent, [{ url: "/api/kiosk/jobs/PB-2026-00142/rating", body: { stars: 4 } }]);

  const late = await withFetch([null, 200], () => rateOrderRequest("PB-1", 5));
  assert.equal(late.result, true);
  assert.equal(late.sent.length, 2);

  const refused = await withFetch([409], () => rateOrderRequest("PB-1", 5));
  assert.equal(refused.result, false);
  assert.equal(refused.sent.length, 1);

  const replaced = await withFetch([503], () => rateOrderRequest("PB-1", 2, () => false));
  assert.equal(replaced.sent.length, 1, "stars the customer has changed are not sent again");

  assert.equal(ratingShouldRetry(null), true);
  assert.equal(ratingShouldRetry(503), true);
  assert.equal(ratingShouldRetry(404), false);
});

test("rating route (source assertions): kiosk session, own device, finished orders only", () => {
  const src = read("src/app/api/kiosk/jobs/[orderId]/rating/route.ts");
  for (const needle of [/requireKioskSession\(\)/, /ownedByDevice\(o, gate\.session\.deviceId\)/, /o\.status !== "completed"/, /parseStars\(/]) assert.match(src, needle);
});

test("0004 is additive and idempotent, limits stars to 1..5 and is closed to Supabase's public keys", () => {
  const sql = read("drizzle/0004_order_ratings.sql").split("\n").filter((l) => !l.startsWith("--")).join("\n");
  assert.doesNotMatch(sql, /\b(DROP|DELETE|TRUNCATE)\b/i);
  assert.match(sql, /CREATE TABLE IF NOT EXISTS "order_ratings"/);
  assert.match(sql, /CHECK \("stars" BETWEEN 1 AND 5\)/);
  assert.match(sql, /ENABLE ROW LEVEL SECURITY/);
});

test("problem screens and the phone order page show the staff phone and email", () => {
  assert.deepEqual({ ...STAFF_CONTACT }, { phone: "7498965152", email: "kaleprem5152@gmail.com" });
  const screens = read("src/components/kiosk/screens.tsx");
  const problem = screens.slice(screens.indexOf("export function ProblemScreen("), screens.indexOf("function StaffContact("));
  assert.match(problem, /<StaffContact \/>/);
  assert.match(read("src/components/print/OrderView.tsx"), /<StaffContact \/>/);
});
