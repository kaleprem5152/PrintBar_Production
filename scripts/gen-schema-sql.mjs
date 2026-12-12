#!/usr/bin/env node
// Regenerates the schema-convergence migrations from src/db/schema.ts. Offline: needs no database.
//   node --experimental-strip-types scripts/gen-schema-sql.mjs          # write the files
//   node --experimental-strip-types scripts/gen-schema-sql.mjs --check  # exit 1 if committed files are stale
import { readFileSync, writeFileSync } from "node:fs";
import { generateConvergenceSql, generateGuardedSql, generateFkValidateSql, generateConcurrentIndexSql } from "../src/db/schema-sql.mjs";

const files = [
  ["drizzle/0002_schema_convergence.sql", generateConvergenceSql()],
  ["drizzle/0003_constraints_guarded.sql", generateGuardedSql()],
  ["drizzle/manual/fk-validate-001.sql", generateFkValidateSql()],
  ["drizzle/manual/unique-indexes-concurrent-001.sql", generateConcurrentIndexSql()],
];
const check = process.argv.includes("--check");
let stale = false;
for (const [rel, text] of files) {
  const url = new URL(`../${rel}`, import.meta.url);
  if (check) {
    let cur = "";
    try {
      cur = readFileSync(url, "utf8");
    } catch {}
    if (cur !== text) {
      console.error(`STALE: ${rel}`);
      stale = true;
    }
  } else {
    writeFileSync(url, text);
    console.log(`wrote ${rel} (${text.split("\n").length} lines)`);
  }
}
process.exit(stale ? 1 : 0);
