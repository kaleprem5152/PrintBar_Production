// Read-only description of src/db/schema.ts derived from Drizzle's own metadata.
// Used by (a) scripts/gen-schema-sql.mjs to generate the additive migrations and (b) src/db/verify-schema.mjs to
// compare the schema with a live database. Pure: no database access, no side effects.
// Run with: node --experimental-strip-types <script> (schema.ts imports only drizzle-orm).
import * as schema from "./schema.ts";
import { getTableConfig, isPgEnum, PgDialect, PgTable } from "drizzle-orm/pg-core";
import { is, SQL } from "drizzle-orm";

const dialect = new PgDialect();
const q = (s) => `"${String(s).replace(/"/g, '""')}"`;
const lit = (s) => `'${String(s).replace(/'/g, "''")}'`;

function renderDefault(col) {
  if (!col.hasDefault || col.default === undefined) return null;
  const d = col.default;
  if (is(d, SQL)) return dialect.sqlToQuery(d).sql;
  if (typeof d === "string") return lit(d);
  if (typeof d === "number" || typeof d === "boolean") return String(d);
  if (d === null) return "NULL";
  return `${lit(JSON.stringify(d))}::jsonb`;
}

/** @returns {{enums: {name:string, values:string[]}[], tables: object[]}} */
export function describeSchema() {
  const enums = [];
  const tables = [];
  for (const value of Object.values(schema)) {
    if (isPgEnum(value)) enums.push({ name: value.enumName, values: [...value.enumValues] });
    else if (is(value, PgTable)) {
      const c = getTableConfig(value);
      const columns = c.columns.map((col) => {
        const sqlType = col.getSQLType();
        const serial = /^(big)?serial$/.test(sqlType);
        return {
          name: col.name,
          sqlType,
          serial,
          notNull: col.notNull,
          primary: col.primary,
          unique: col.isUnique ? (col.uniqueName ?? `${c.name}_${col.name}_unique`) : null,
          defaultSql: serial ? null : renderDefault(col),
        };
      });
      const indexes = c.indexes.map((i) => ({
        name: i.config.name,
        unique: !!i.config.unique,
        columns: i.config.columns.map((x) => (x.name ? q(x.name) : dialect.sqlToQuery(x).sql)),
        columnNames: i.config.columns.map((x) => x.name ?? null),
        where: i.config.where ? dialect.sqlToQuery(i.config.where).sql : null,
      }));
      const foreignKeys = c.foreignKeys.map((f) => {
        const r = f.reference();
        return {
          name: f.getName(),
          columns: r.columns.map((x) => x.name),
          foreignTable: getTableConfig(r.foreignTable).name,
          foreignColumns: r.foreignColumns.map((x) => x.name),
          onDelete: f.onDelete ?? null,
        };
      });
      const uniqueConstraints = c.uniqueConstraints.map((u) => ({
        name: u.name ?? `${c.name}_${u.columns.map((x) => x.name).join("_")}_unique`,
        columns: u.columns.map((x) => x.name),
      }));
      tables.push({ name: c.name, columns, indexes, foreignKeys, uniqueConstraints });
    }
  }
  return { enums, tables };
}

export { q, lit };
