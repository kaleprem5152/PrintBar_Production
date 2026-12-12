// Applies drizzle/*.sql through Drizzle's migrator, safely for databases that were NOT built by it.
//   DATABASE_URL=... node --experimental-strip-types src/db/migrate.mjs            # apply pending migrations
//   DATABASE_URL=... node --experimental-strip-types src/db/migrate.mjs --plan     # print what would happen, change nothing
//
// Why a wrapper: the production database was built by 0000 + src/db/apply-*.js + drizzle/manual/*.sql, so it has NO
// drizzle.__drizzle_migrations table. Running the stock migrator there would replay 0000 and fail on "type already exists".
// When the schema already exists but the tracking table does not, this baselines 0000 (records it as applied WITHOUT
// running it) and then applies 0001..0003, which are idempotent. A clean database simply runs everything from 0000.
// Additive only. Take a backup first (docs/DEPLOYMENT_AND_ROLLBACK.md).
import "dotenv/config";
import path from "node:path";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { readMigrationFiles } from "drizzle-orm/migrator";
import pg from "pg";
import { resolveDbConnection } from "./connection-config.ts";

const plan = process.argv.includes("--plan");

async function main() {
  if (!process.env.DATABASE_URL) {
    console.error("DATABASE_URL environment variable is not defined");
    process.exit(1);
  }
  const { url, ssl } = resolveDbConnection({ ...process.env, NODE_ENV: process.env.NODE_ENV ?? "development" });
  const pool = new pg.Pool({ connectionString: url, ssl, max: 1 });
  const migrationsFolder = path.resolve(process.cwd(), "drizzle");
  const files = readMigrationFiles({ migrationsFolder });
  try {
    const has = async (sql) => ((await pool.query(sql)).rows[0]?.x ?? null) !== null;
    const tracked = await has(`select to_regclass('drizzle.__drizzle_migrations') as x`);
    const ordersExist = await has(`select to_regclass('public.orders') as x`);
    let applied = 0;
    if (tracked) applied = Number((await pool.query(`select count(*)::int as n from drizzle.__drizzle_migrations`)).rows[0].n);

    console.log(`migrations on disk: ${files.length}; tracked in database: ${tracked ? applied : "no tracking table"}; existing schema: ${ordersExist}`);
    const needsBaseline = !tracked && ordersExist;
    if (needsBaseline) console.log("Existing schema without drizzle tracking: 0000 will be recorded as applied WITHOUT running it.");
    if (plan) {
      console.log("--plan: no changes made.");
      return;
    }
    if (needsBaseline) {
      await pool.query(`create schema if not exists drizzle`);
      await pool.query(`create table if not exists drizzle.__drizzle_migrations (id serial primary key, hash text not null, created_at bigint)`);
      const first = files[0];
      await pool.query(`insert into drizzle.__drizzle_migrations (hash, created_at) values ($1, $2)`, [first.hash, first.folderMillis]);
      console.log("Baselined 0000.");
    }
    await migrate(drizzle(pool), { migrationsFolder });
    console.log("Migrations applied successfully. Next: node --experimental-strip-types src/db/verify-schema.mjs");
  } finally {
    await pool.end();
  }
}

main().catch((err) => {
  console.error("Migration failed:", err.message);
  process.exit(1);
});
