import "server-only";
import { drizzle } from "drizzle-orm/node-postgres";
import { Pool } from "pg";
import * as schema from "./schema";
import { resolveDbConnection } from "./connection-config";

// Connection + TLS policy lives in ./connection-config.ts (fail closed in production:
// DATABASE_URL required, remote DB needs DATABASE_CA_CERT so rejectUnauthorized: true).
const { url: databaseUrl, ssl } = resolveDbConnection();

const globalForDb = globalThis as typeof globalThis & {
  __printbarPool?: Pool;
};

// Pool tuning (all optional; defaults equal the previous hard-coded values).
// Total connections = DB_POOL_MAX x app instances; keep it under the database/pooler limit.
// DB_STATEMENT_TIMEOUT_MS is OFF by default: it is sent as a startup parameter, which some
// transaction poolers (Supavisor/pgbouncer port 6543) may not accept - verify on staging first.
function envInt(name: string, fallback: number): number {
  const n = Number(process.env[name]);
  return Number.isInteger(n) && n > 0 ? n : fallback;
}
const statementTimeout = envInt("DB_STATEMENT_TIMEOUT_MS", 0);

export const pool =
  globalForDb.__printbarPool ??
  new Pool({
    connectionString: databaseUrl,
    ssl,
    max: envInt("DB_POOL_MAX", 10),
    idleTimeoutMillis: envInt("DB_IDLE_TIMEOUT_MS", 30_000),
    connectionTimeoutMillis: envInt("DB_CONNECTION_TIMEOUT_MS", 10_000),
    ...(statementTimeout > 0 ? { statement_timeout: statementTimeout } : {}),
  });

if (process.env.NODE_ENV !== "production") {
  globalForDb.__printbarPool = pool;
}

export const db = drizzle(pool, { schema });
