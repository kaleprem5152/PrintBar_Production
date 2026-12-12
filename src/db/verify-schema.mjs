#!/usr/bin/env node
// Read-only comparison of src/db/schema.ts with a live PostgreSQL catalogue.
//   DATABASE_URL=... node --experimental-strip-types src/db/verify-schema.mjs
// Exit code 0 = no errors (warnings are drift that cannot be fixed additively), 1 = errors, 2 = could not run.
// It only runs SELECTs against information_schema / pg_catalog. Run it from CI or a workstation (it needs the TypeScript
// schema, which is not shipped in the Docker standalone image). See docs/DEPLOYMENT_AND_ROLLBACK.md.
import { describeSchema } from "./schema-model.mjs";

const norm = (s) => String(s).replace(/\s+/g, " ").trim().toLowerCase();

function expectedDataType(col, enumNames) {
  const t = col.sqlType.toLowerCase();
  if (col.serial) return { data: "integer" };
  if (enumNames.has(col.sqlType)) return { data: "user-defined", udt: col.sqlType.toLowerCase() };
  if (t.endsWith("[]")) return { data: "array" };
  if (t === "timestamp with time zone") return { data: "timestamp with time zone" };
  if (t === "timestamp") return { data: "timestamp without time zone" };
  return { data: t };
}

/**
 * @param model   result of describeSchema()
 * @param catalog {columns:[{table,column,dataType,udt,nullable}], indexes:[{table,name,unique,def?}],
 *                 enums?:Map<string,Set<string>>|null, fks?:[{name,validated}]|null, tables:Set<string>}
 */
export function compareSchema(model, catalog) {
  const errors = [];
  const warnings = [];
  const enumNames = new Set(model.enums.map((e) => e.name));
  const colKey = (t, c) => `${t}.${c}`;
  const cols = new Map(catalog.columns.map((c) => [colKey(c.table, c.column), c]));

  if (catalog.enums) {
    for (const e of model.enums) {
      const have = catalog.enums.get(e.name);
      if (!have) errors.push(`enum ${e.name} is missing`);
      else for (const v of e.values) if (!have.has(v)) errors.push(`enum ${e.name} lacks value '${v}'`);
    }
  }

  for (const t of model.tables) {
    if (!catalog.tables.has(t.name)) {
      errors.push(`table ${t.name} is missing`);
      continue;
    }
    for (const c of t.columns) {
      const have = cols.get(colKey(t.name, c.name));
      if (!have) {
        errors.push(`column ${t.name}.${c.name} is missing`);
        continue;
      }
      const exp = expectedDataType(c, enumNames);
      const gotData = norm(have.dataType);
      const typeOk = gotData === exp.data || (exp.udt && norm(have.udt ?? "") === exp.udt) || (exp.data === "user-defined" && gotData === exp.udt);
      if (!typeOk) warnings.push(`type drift ${t.name}.${c.name}: schema ${c.sqlType}, database ${have.dataType}${have.udt && have.udt !== have.dataType ? ` (${have.udt})` : ""}`);
      if (c.notNull && have.nullable) warnings.push(`nullability drift ${t.name}.${c.name}: schema NOT NULL, database allows NULL`);
      if (!c.notNull && !have.nullable && !c.primary) warnings.push(`nullability drift ${t.name}.${c.name}: schema nullable, database NOT NULL`);
    }
    const idx = catalog.indexes.filter((i) => i.table === t.name);
    const byName = new Map(idx.map((i) => [i.name, i]));
    const wanted = [
      ...t.indexes.map((i) => ({ name: i.name, unique: i.unique, columns: i.columnNames })),
      ...t.columns.filter((c) => c.unique && !c.primary).map((c) => ({ name: c.unique, unique: true, columns: [c.name] })),
      ...t.uniqueConstraints.map((u) => ({ name: u.name, unique: true, columns: u.columns })),
    ];
    for (const w of wanted) {
      const have = byName.get(w.name);
      if (!have) {
        const same = idx.find((i) => i.def && (!w.unique || i.unique) && norm(i.def).includes(`(${w.columns.map((x) => (x ? `${x}` : "")).join(", ")})`));
        if (same) warnings.push(`index ${w.name} on ${t.name} not present by name, equivalent index ${same.name} exists`);
        else errors.push(`${w.unique ? "unique " : ""}index ${w.name} on ${t.name} is missing${w.unique ? " (likely skipped by 0003: duplicate rows - see docs)" : ""}`);
      } else if (w.unique && !have.unique) errors.push(`index ${w.name} on ${t.name} exists but is not UNIQUE`);
    }
  }

  if (catalog.fks) {
    const fk = new Map(catalog.fks.map((f) => [f.name, f]));
    for (const t of model.tables) {
      for (const f of t.foreignKeys) {
        const have = fk.get(f.name);
        if (!have) errors.push(`foreign key ${f.name} on ${t.name} is missing (0003 warns and skips on type mismatch)`);
        else if (have.validated === false) warnings.push(`foreign key ${f.name} is NOT VALID (existing rows unchecked): run drizzle/manual/fk-validate-001.sql`);
      }
    }
  }
  return { errors, warnings };
}

/** Catalog reader for a node-postgres client/pool (SELECT only). */
export async function readCatalog(query) {
  const rows = async (sql) => (await query(sql)).rows;
  const columns = (
    await rows(`select table_name, column_name, data_type, udt_name, is_nullable from information_schema.columns where table_schema = 'public'`)
  ).map((r) => ({ table: r.table_name, column: r.column_name, dataType: r.data_type, udt: r.udt_name, nullable: r.is_nullable === "YES" }));
  const tables = new Set(
    (await rows(`select table_name from information_schema.tables where table_schema = 'public' and table_type = 'BASE TABLE'`)).map((r) => r.table_name),
  );
  const indexes = (
    await rows(`select tablename, indexname, indexdef from pg_indexes where schemaname = 'public'`)
  ).map((r) => ({ table: r.tablename, name: r.indexname, unique: /create unique index/i.test(r.indexdef), def: r.indexdef.replace(/^.*?\(/, "(") }));
  const enums = new Map();
  for (const r of await rows(`select t.typname, e.enumlabel from pg_type t join pg_enum e on e.enumtypid = t.oid join pg_namespace n on n.oid = t.typnamespace where n.nspname = 'public'`)) {
    if (!enums.has(r.typname)) enums.set(r.typname, new Set());
    enums.get(r.typname).add(r.enumlabel);
  }
  const fks = (await rows(`select conname, convalidated from pg_constraint where contype = 'f'`)).map((r) => ({ name: r.conname, validated: r.convalidated }));
  return { columns, tables, indexes, enums, fks };
}

async function main() {
  const url = process.env.DATABASE_URL;
  if (!url) {
    console.error("DATABASE_URL is not set");
    process.exit(2);
  }
  const { default: pg } = await import("pg");
  const { resolveDbConnection } = await import("./connection-config.ts");
  const { url: connectionString, ssl } = resolveDbConnection({ ...process.env, NODE_ENV: process.env.NODE_ENV ?? "development" });
  const client = new pg.Client({ connectionString, ssl });
  await client.connect();
  try {
    await client.query("set default_transaction_read_only = on");
    const { errors, warnings } = compareSchema(describeSchema(), await readCatalog((s) => client.query(s)));
    for (const w of warnings) console.log(`WARN  ${w}`);
    for (const e of errors) console.log(`ERROR ${e}`);
    console.log(`verify-schema: ${errors.length} error(s), ${warnings.length} warning(s)`);
    process.exit(errors.length ? 1 : 0);
  } finally {
    await client.end();
  }
}

import { fileURLToPath } from "node:url";
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().catch((e) => {
    console.error("verify-schema failed to run:", e.message);
    process.exit(2);
  });
}
