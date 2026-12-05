import "server-only";
import { drizzle } from "drizzle-orm/node-postgres";
import { Pool } from "pg";
import * as schema from "./schema";

function formatDatabaseUrl(raw?: string): string {
  if (!raw) return "postgresql://postgres:postgres@localhost:5432/printbar";
  try {
    new URL(raw);
    return raw;
  } catch {
    const match = raw.match(/^(postgres(?:ql)?:\/\/[^:]+:)(.*)(@[^@]+)$/);
    if (match) {
      const encodedPass = encodeURIComponent(decodeURIComponent(match[2]));
      return `${match[1]}${encodedPass}${match[3]}`;
    }
    return raw;
  }
}

const rawUrl = process.env.DATABASE_URL || "postgresql://postgres:postgres@localhost:5432/printbar";
const databaseUrl = formatDatabaseUrl(rawUrl);

const globalForDb = globalThis as typeof globalThis & {
  __printbarPool?: Pool;
};

const isRemote = databaseUrl.includes("supabase.co") || databaseUrl.includes("aws-") || databaseUrl.includes("pooler");

// Supabase signs its server certificates with its own CA, so verification needs that CA.
// Set DATABASE_CA_CERT (PEM text, "\n" escapes allowed) to verify the server; without it
// the connection is encrypted but the server identity is NOT checked.
const caCert = process.env.DATABASE_CA_CERT?.replace(/\\n/g, "\n");
const remoteSsl = caCert ? { ca: caCert, rejectUnauthorized: true } : { rejectUnauthorized: false };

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
    ssl: isRemote ? remoteSsl : undefined,
    max: envInt("DB_POOL_MAX", 10),
    idleTimeoutMillis: envInt("DB_IDLE_TIMEOUT_MS", 30_000),
    connectionTimeoutMillis: envInt("DB_CONNECTION_TIMEOUT_MS", 10_000),
    ...(statementTimeout > 0 ? { statement_timeout: statementTimeout } : {}),
  });

if (process.env.NODE_ENV !== "production") {
  globalForDb.__printbarPool = pool;
}

export const db = drizzle(pool, { schema });
