const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");

const SECRET = "x".repeat(32);
const read = (p) => fs.readFileSync(path.join(__dirname, "..", p), "utf8");

test("isCronAuthorized fails closed and compares bearer secret", async () => {
  const { isCronAuthorized } = await import("../src/lib/server/cleanup.ts");
  assert.equal(isCronAuthorized(`Bearer ${SECRET}`, SECRET), true);
  assert.equal(isCronAuthorized(`Bearer ${SECRET}x`, SECRET), false);
  assert.equal(isCronAuthorized("Bearer wrong", SECRET), false);
  assert.equal(isCronAuthorized(SECRET, SECRET), false);
  assert.equal(isCronAuthorized(null, SECRET), false);
  assert.equal(isCronAuthorized("Bearer ", SECRET), false);
  assert.equal(isCronAuthorized("Bearer undefined", undefined), false);
  assert.equal(isCronAuthorized("Bearer ", ""), false);
  assert.equal(isCronAuthorized("Bearer short", "short"), false);
});

test("internal route checks auth before doing any work (source check)", () => {
  const src = read("src/app/api/internal/cleanup/route.ts");
  assert.ok(src.indexOf("isCronAuthorized(") < src.indexOf("createDefaultDeps()"));
  assert.match(src, /status: 401/);
  assert.match(src, /export async function POST/);
  assert.doesNotMatch(src, /export async function GET/);
});

test("admin route requires settings.manage on GET and POST (source check)", () => {
  const src = read("src/app/api/admin/cleanup/route.ts");
  assert.equal((src.match(/authorizeAdmin\("settings\.manage"\)/g) || []).length, 2);
});

test("cleanup SQL is additive and idempotent", () => {
  const sql = read("drizzle/manual/cleanup-001-worker-columns.sql");
  assert.doesNotMatch(sql, /\bDROP\b|\bDELETE\b|\bTRUNCATE\b/i);
  const stmts = sql.split("\n").filter((l) => /^(ALTER|CREATE)/.test(l));
  assert.ok(stmts.length >= 3);
  for (const line of stmts) assert.match(line, /IF NOT EXISTS/);
});

test("cleanup module never references financial/audit tables", () => {
  const src = read("src/lib/server/cleanup.ts");
  assert.doesNotMatch(src, /paymentTransactions|payment_transactions|refunds|audit_logs|auditLogs/);
});
