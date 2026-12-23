// Regression: Drizzle expands a bare JS array in sql`` to a list, `ANY(($1, $2))`, which Postgres rejects. That made every
// cleanup sweep fail at countHeld(). Arrays inside raw SQL must be bound as ONE parameter with sql.param().
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { sql } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";

const render = (q) => new PgDialect().sqlToQuery(q);

test("sql.param binds an array as a single parameter, whatever its length", () => {
  for (const ids of [[], ["a"], ["a", "b"]]) {
    const q = render(sql`SELECT 1 WHERE id = ANY(${sql.param(ids)}::text[])`);
    assert.equal(q.sql, "SELECT 1 WHERE id = ANY($1::text[])");
    assert.deepEqual(q.params, [ids]);
  }
});

test("no raw SQL in src passes an unwrapped value to ANY()/ALL()", () => {
  const root = new URL("../src/", import.meta.url);
  const bad = []; // `table.column` references are real Postgres arrays and are fine
  for (const f of readdirSync(root, { recursive: true })) {
    if (!/\.tsx?$/.test(f)) continue;
    const text = readFileSync(new URL(f.replaceAll("\\", "/"), root), "utf8");
    for (const m of text.matchAll(/\b(?:ANY|ALL)\s*\(\s*\$\{(?!\s*sql\.param\()(?!\w+\.\w+\})[^}]*\}/gi)) bad.push(`${f}: ${m[0]}`);
  }
  assert.deepEqual(bad, []);
});
