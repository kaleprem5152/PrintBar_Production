// Applies drizzle/*.sql through Drizzle's migrator, safely for databases that were NOT built by it.
//   DATABASE_URL=... node --experimental-strip-types src/db/migrate.mjs            # apply pending migrations
//   DATABASE_URL=... node --experimental-strip-types src/db/migrate.mjs --plan     # print what would happen, change nothing
//
// Why a wrapper: the production database was built by 0000 + src/db/apply-*.js + drizzle/manual/*.sql, so it has NO
// drizzle.__drizzle_migrations table. Running the stock migrator there would replay 0000 and fail on "type already exists".
// When the schema already exists but the tracking table does not, this baselines 0000 (records it as applied WITHOUT
// running it) and then applies the later files, which are idempotent. A clean database simply runs everything from 0000.
// Additive only. Take a backup first (docs/DEPLOYMENT_AND_ROLLBACK.md).
//
// Safety on a LIVE database (drizzle runs all pending migrations in ONE transaction):
//  - one migrator at a time: a session advisory lock wraps the whole run (baseline + migrate). Needs a direct or
//    session-mode connection, not a transaction pooler;
//  - lock_timeout (default 5 s) so DDL never queues behind a long transaction and, in turn, queues every write behind itself;
//  - statement_timeout (default 300 s) so one runaway statement cannot hold locks forever;
//  - on lock_not_available / deadlock / serialization failure the transaction has rolled back cleanly, so it is retried a
//    bounded number of times with backoff. Any other error stops immediately.
//  Env knobs: MIGRATE_LOCK_TIMEOUT_MS (default 5000), MIGRATE_STATEMENT_TIMEOUT_MS (300000, 0 = off),
//             MIGRATE_MAX_ATTEMPTS (4, max 10), MIGRATE_LOCK_WAIT_MS (60000).
//  Still: run it in a maintenance window (docs/DEPLOYMENT_AND_ROLLBACK.md section 4) and, for big tables, pre-build the
//  unique indexes with drizzle/manual/unique-indexes-concurrent-001.sql first.
import "dotenv/config";
import path from "node:path";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { readMigrationFiles } from "drizzle-orm/migrator";
import pg from "pg";
import { resolveDbConnection } from "./connection-config.ts";
import { intFromEnv, runWithRetry, withAdvisoryLock } from "./migrate-helpers.mjs";

const plan = process.argv.includes("--plan");

async function main() {
  if (!process.env.DATABASE_URL) {
    console.error("DATABASE_URL environment variable is not defined");
    process.exit(1);
  }
  const lockTimeoutMs = intFromEnv(process.env.MIGRATE_LOCK_TIMEOUT_MS, 5_000, { min: 100, max: 600_000 });
  const statementTimeoutMs = intFromEnv(process.env.MIGRATE_STATEMENT_TIMEOUT_MS, 300_000, { min: 0, max: 3_600_000 });
  const attempts = intFromEnv(process.env.MIGRATE_MAX_ATTEMPTS, 4, { min: 1, max: 10 });
  const lockWaitMs = intFromEnv(process.env.MIGRATE_LOCK_WAIT_MS, 60_000, { min: 0, max: 600_000 });
  const log = (m) => console.log(`migrate: ${m}`);

  const { url, ssl } = resolveDbConnection({ ...process.env, NODE_ENV: process.env.NODE_ENV ?? "development" });
  const pool = new pg.Pool({ connectionString: url, ssl, max: 1 });
  const migrationsFolder = path.resolve(process.cwd(), "drizzle");
  const files = readMigrationFiles({ migrationsFolder });
  // ONE dedicated connection for everything: the advisory lock and the SET parameters are per session.
  const client = await pool.connect();
  try {
    // Integers only (validated above), so interpolation cannot inject anything.
    await client.query(`set lock_timeout = ${lockTimeoutMs}`);
    await client.query(`set statement_timeout = ${statementTimeoutMs}`);

    const run = async () => {
      const has = async (sql) => ((await client.query(sql)).rows[0]?.x ?? null) !== null;
      const tracked = await has(`select to_regclass('drizzle.__drizzle_migrations') as x`);
      const ordersExist = await has(`select to_regclass('public.orders') as x`);
      let applied = 0;
      if (tracked) applied = Number((await client.query(`select count(*)::int as n from drizzle.__drizzle_migrations`)).rows[0].n);

      console.log(`migrations on disk: ${files.length}; tracked in database: ${tracked ? applied : "no tracking table"}; existing schema: ${ordersExist}`);
      const needsBaseline = !tracked && ordersExist;
      if (needsBaseline) console.log("Existing schema without drizzle tracking: 0000 will be recorded as applied WITHOUT running it.");
      if (plan) {
        console.log(`--plan: no changes made. Would use lock_timeout=${lockTimeoutMs} ms, statement_timeout=${statementTimeoutMs} ms, up to ${attempts} attempt(s).`);
        return;
      }
      if (needsBaseline) {
        const first = files[0];
        await client.query("begin");
        try {
          await client.query(`create schema if not exists drizzle`);
          await client.query(`create table if not exists drizzle.__drizzle_migrations (id serial primary key, hash text not null, created_at bigint)`);
          // Guarded: never records 0000 twice even if the table already holds it.
          await client.query(
            `insert into drizzle.__drizzle_migrations (hash, created_at)
             select $1::text, $2::bigint where not exists (select 1 from drizzle.__drizzle_migrations where hash = $1::text)`,
            [first.hash, first.folderMillis],
          );
          await client.query("commit");
        } catch (err) {
          await client.query("rollback").catch(() => {});
          throw err;
        }
        console.log("Baselined 0000.");
      }
      await runWithRetry(() => migrate(drizzle(client), { migrationsFolder }), { attempts, log });
      console.log("Migrations applied successfully. Next: node --experimental-strip-types src/db/verify-schema.mjs");
    };

    // --plan only reads, so it does not need (or wait for) the exclusive migrator lock.
    if (plan) await run();
    else await withAdvisoryLock(client, run, { waitMs: lockWaitMs, log });
  } finally {
    client.release();
    await pool.end();
  }
}

main().catch((err) => {
  console.error("Migration failed:", err.message);
  process.exit(1);
});
