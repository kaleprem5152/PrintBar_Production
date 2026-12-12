// Lane E2 migration path tests. pg-mem cannot run PL/pgSQL DO blocks or ALTER TYPE ... ADD VALUE, so the DB-level tests
// apply the statements pg-mem supports (CREATE TYPE, CREATE TABLE/INDEX IF NOT EXISTS, ADD COLUMN IF NOT EXISTS) and
// check the guarded constraints (DO blocks) statically. VERIFIED ONLY ON pg-mem: real Postgres was NOT contacted.
import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { readFileSync, readdirSync } from "node:fs";
import "./helpers/ts-resolve.mjs";

const require = createRequire(import.meta.url);
const { newDb } = require("pg-mem");
const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");
const { describeSchema } = await import("../src/db/schema-model.mjs");
const { generateConvergenceSql, generateGuardedSql, generateFkValidateSql, generateConcurrentIndexSql } = await import("../src/db/schema-sql.mjs");
const { compareSchema } = await import("../src/db/verify-schema.mjs");

const model = describeSchema();
const split = (sql) => sql.split("--> statement-breakpoint").map((s) => s.replace(/^(\s*--.*\n)+/g, "").trim()).filter(Boolean);

/** statements pg-mem understands; CREATE TYPE is lifted out of its DO block */
function memStatements(sql) {
  const out = [];
  for (const s of split(sql)) {
    if (s.startsWith("DO $$")) {
      const m = /CREATE TYPE ("public"\.)?("[^"]+") AS ENUM\(([^)]*)\);/.exec(s);
      if (m) out.push(`CREATE TYPE ${m[2]} AS ENUM(${m[3]})`);
      continue;
    }
    if (/^ALTER TYPE/.test(s)) continue;
    out.push(s.replace(/"public"\./g, ""));
  }
  return out;
}

function catalogFromMem(mem) {
  const columns = mem.public
    .many(`select table_name, column_name, data_type, udt_name, is_nullable from information_schema.columns where table_schema='public'`)
    .map((r) => ({ table: r.table_name, column: r.column_name, dataType: r.data_type, udt: r.udt_name, nullable: r.is_nullable === "YES" }));
  const tables = new Set(columns.map((c) => c.table));
  const indexes = [];
  for (const t of tables) {
    for (const i of mem.public.getTable(t).listIndices()) indexes.push({ table: t, name: i.name, unique: !!i.unique });
  }
  return { columns, tables, indexes, enums: null, fks: null };
}

test("committed migrations equal the generator output (no hand edits, schema.ts and SQL cannot drift)", () => {
  assert.equal(read("drizzle/0002_schema_convergence.sql"), generateConvergenceSql());
  assert.equal(read("drizzle/0003_constraints_guarded.sql"), generateGuardedSql());
  assert.equal(read("drizzle/manual/fk-validate-001.sql"), generateFkValidateSql());
  assert.equal(read("drizzle/manual/unique-indexes-concurrent-001.sql"), generateConcurrentIndexSql());
});

test("journal lists every migration file in order, so the stock migrator and src/db/migrate.mjs see them all", () => {
  const journal = JSON.parse(read("drizzle/meta/_journal.json"));
  const files = readdirSync(new URL("../drizzle", import.meta.url)).filter((f) => /^\d{4}_.*\.sql$/.test(f)).map((f) => f.replace(/\.sql$/, "")).sort();
  assert.deepEqual(journal.entries.map((e) => e.tag), files);
  const whens = journal.entries.map((e) => e.when);
  assert.deepEqual(whens, [...whens].sort((a, b) => a - b));
  assert.ok(new Set(whens).size === whens.length);
});

test("migrations are additive: no DROP / TRUNCATE / DELETE / type changes, and every CREATE is idempotent", () => {
  for (const f of ["drizzle/0002_schema_convergence.sql", "drizzle/0003_constraints_guarded.sql", "drizzle/0001_print_attempt_identity.sql"]) {
    const code = read(f).split("\n").filter((l) => !l.trim().startsWith("--")).join("\n");
    assert.ok(!/\bDROP\s+(TABLE|COLUMN|TYPE|INDEX|CONSTRAINT)\b/i.test(code), `${f} drops something`);
    assert.ok(!/\b(TRUNCATE|DELETE\s+FROM)\b/i.test(code), `${f} deletes data`);
    assert.ok(!/ALTER\s+COLUMN\s+"\w+"\s+(TYPE|DROP)/i.test(code), `${f} alters a column`);
    for (const m of code.matchAll(/CREATE\s+(UNIQUE\s+)?(TABLE|INDEX)\s+(?!IF NOT EXISTS)/gi)) {
      // allowed only inside the guarded DO blocks (existence checked by to_regclass first)
      const before = code.slice(Math.max(0, m.index - 900), m.index);
      assert.ok(/to_regclass\('public\.[^']+'\) IS NULL/.test(before), `${f}: non-idempotent ${m[0]}`);
    }
    for (const m of code.matchAll(/ADD COLUMN\s+(?!IF NOT EXISTS)/gi)) assert.fail(`${f}: ADD COLUMN without IF NOT EXISTS at ${m.index}`);
  }
});

test("0002 covers every table, column and non-unique index in schema.ts; 0003 every unique index and FK", () => {
  const s2 = read("drizzle/0002_schema_convergence.sql");
  const s3 = read("drizzle/0003_constraints_guarded.sql");
  for (const t of model.tables) {
    assert.match(s2, new RegExp(`CREATE TABLE IF NOT EXISTS "${t.name}" `), t.name);
    for (const c of t.columns) if (!c.primary) assert.ok(s2.includes(`ALTER TABLE "${t.name}" ADD COLUMN IF NOT EXISTS "${c.name}" `), `${t.name}.${c.name}`);
    for (const i of t.indexes) assert.ok((i.unique ? s3 : s2).includes(`"${i.name}"`), i.name);
    for (const f of t.foreignKeys) assert.ok(s3.includes(`"${f.name}"`) && /NOT VALID/.test(s3), f.name);
  }
  // the specific constraints this lane was asked to add
  assert.match(s3, /"pt_cf_payment_uidx" ON "payment_transactions" \("cashfree_payment_id"\) WHERE/);
  assert.match(s3, /"rt_one_active_per_order_uidx" ON "refund_transactions" \("order_id"\) WHERE .*REFUND_REQUESTED/);
  for (const fk of [
    ["device_print_jobs", "order_id", "orders"],
    ["refund_transactions", "order_id", "orders"],
    ["uploads", "order_id", "orders"],
    ["device_events", "order_id", "orders"],
    ["payments", "job_id", "print_jobs"],
    ["refunds", "payment_id", "payments"],
    ["refunds", "job_id", "print_jobs"],
  ]) {
    assert.ok(model.tables.find((t) => t.name === fk[0]).foreignKeys.some((f) => f.columns[0] === fk[1] && f.foreignTable === fk[2]), fk.join("."));
  }
  assert.ok(!/VALIDATE CONSTRAINT/.test(s3), "validation must be a separate manual step");
  assert.match(read("drizzle/manual/fk-validate-001.sql"), /VALIDATE CONSTRAINT/);
  // unique indexes never block the migration on dirty data
  assert.ok((s3.match(/duplicate rows exist/g) ?? []).length >= model.tables.flatMap((t) => t.indexes.filter((i) => i.unique)).length);
});

test("schema.ts carries the cleanup-worker columns that only existed in drizzle/manual", () => {
  const orders = model.tables.find((t) => t.name === "orders");
  for (const c of ["cleanup_next_at", "cleanup_claimed_until", "gateway_order_id"]) assert.ok(orders.columns.some((x) => x.name === c), c);
  assert.ok(model.tables.find((t) => t.name === "devices").columns.some((x) => x.name === "thermal"));
  assert.ok(model.tables.find((t) => t.name === "uploads").columns.some((x) => x.name === "client_hash"));
  assert.ok(model.enums.find((e) => e.name === "order_status").values.includes("requires_manual_review"));
});

test("pg-mem: 0002 builds a clean database that verify-schema accepts, and re-running it changes nothing", () => {
  const mem = newDb();
  const stmts = memStatements(read("drizzle/0002_schema_convergence.sql"));
  for (const s of stmts) mem.public.none(s);
  const first = compareSchema(model, catalogFromMem(mem));
  assert.deepEqual(first.errors.filter((e) => !/unique index/.test(e)), [], "tables/columns/plain indexes complete");
  // idempotent second run. (pg-mem limitation: it rejects "CREATE TABLE IF NOT EXISTS" on an existing table instead of
  // skipping it, so those statements are left out of the re-run; real Postgres skips them with a NOTICE.)
  for (const s of stmts.filter((x) => !/^(CREATE TYPE|CREATE TABLE)/.test(x))) mem.public.none(s);
  const second = compareSchema(model, catalogFromMem(mem));
  assert.deepEqual(second.errors, first.errors);
});

test("pg-mem: a production-like database (old 0000-style tables, missing columns) is brought up to schema.ts without touching data", () => {
  const mem = newDb();
  mem.public.none(`
    CREATE TYPE color_mode AS ENUM('bw','color');
    CREATE TABLE orders (id serial PRIMARY KEY, order_id text NOT NULL, token text NOT NULL, docs jsonb NOT NULL,
      pages_per_copy integer NOT NULL, color_mode color_mode NOT NULL, amount integer NOT NULL, rate_applied integer NOT NULL, pages_to_print integer NOT NULL);
    INSERT INTO orders (order_id, token, docs, pages_per_copy, color_mode, amount, rate_applied, pages_to_print) VALUES ('PB-1','t','[]',1,'bw',2,2,1);
    CREATE TABLE devices (id text PRIMARY KEY, name text NOT NULL, location text NOT NULL, secret_hash text NOT NULL);
    CREATE TABLE uploads (id text PRIMARY KEY, draft_hash text NOT NULL, ext text NOT NULL, name text NOT NULL, declared_size integer NOT NULL,
      status text NOT NULL DEFAULT 'uploading', expires_at timestamptz NOT NULL, created_at timestamptz NOT NULL DEFAULT now());
  `);
  const before = mem.public.many(`select * from orders`);
  const existing = new Set(["orders", "devices", "uploads"]); // pg-mem cannot skip CREATE TABLE IF NOT EXISTS on an existing table
  for (const s of memStatements(read("drizzle/0002_schema_convergence.sql"))) {
    if (/^CREATE TYPE "?color_mode/.test(s)) continue;
    const ct = /^CREATE TABLE IF NOT EXISTS "(\w+)"/.exec(s);
    if (ct && existing.has(ct[1])) continue;
    mem.public.none(s);
  }
  const cat = catalogFromMem(mem);
  assert.ok(cat.columns.some((c) => c.table === "orders" && c.column === "cleanup_next_at"));
  assert.ok(cat.columns.some((c) => c.table === "uploads" && c.column === "client_hash"));
  assert.ok(cat.columns.some((c) => c.table === "devices" && c.column === "thermal"));
  const r = compareSchema(model, cat);
  assert.deepEqual(r.errors.filter((e) => !/unique index/.test(e)), []);
  const after = mem.public.many(`select id, order_id, token, amount from orders`);
  assert.equal(after.length, before.length);
  assert.equal(after[0].order_id, "PB-1");
});

test("verify-schema reports missing tables, columns, indexes, enum values and unvalidated FKs; tolerates equivalent index names", () => {
  const t = model.tables.find((x) => x.name === "payment_transactions");
  const cat = {
    tables: new Set(["payment_transactions"]),
    columns: t.columns.filter((c) => c.name !== "signature_verified").map((c) => ({ table: t.name, column: c.name, dataType: "text", udt: "text", nullable: !c.notNull })),
    indexes: [{ table: t.name, name: "payment_transactions_cf_payment_idx", unique: true, def: "(cashfree_payment_id)" }], // pg_indexes shows unquoted names, as the real reader returns them
    enums: new Map([["order_status", new Set(["created"])]]),
    fks: [{ name: "payment_transactions_order_id_orders_order_id_fk", validated: false }],
  };
  const { errors, warnings } = compareSchema(model, cat);
  assert.ok(errors.some((e) => e.includes("column payment_transactions.signature_verified is missing")));
  assert.ok(errors.some((e) => e.includes("table orders is missing")));
  assert.ok(errors.some((e) => e.includes("enum order_status lacks value 'requires_manual_review'")));
  assert.ok(errors.some((e) => e.includes("index pt_order_idx")));
  assert.ok(warnings.some((w) => w.includes("pt_cf_payment_uidx") && w.includes("payment_transactions_cf_payment_idx")));
  assert.ok(warnings.some((w) => w.includes("NOT VALID")));
});

test("migrate.mjs baselines a pre-existing schema instead of replaying 0000, and is Dockerless / read-only in --plan", () => {
  const m = read("src/db/migrate.mjs");
  assert.match(m, /needsBaseline = !tracked && ordersExist/);
  assert.match(m, /--plan/);
  assert.ok(!/drop\s+(table|schema)/i.test(m));
});
