// Pure, dependency-free database connection resolution (no "server-only", no pg import) so it can be unit tested.
// Production rules (fail closed, clear error; dev/test keep the old behaviour):
//   - DATABASE_URL must be set (no silent localhost fallback).
//   - A remote DB (Supabase / AWS / pooler) must have DATABASE_CA_CERT so the server certificate is verified
//     (rejectUnauthorized: true). The only escape hatch is the explicit DATABASE_ALLOW_UNVERIFIED_TLS=true.
// `next build` (NEXT_PHASE=phase-production-build) never needs a database and is never blocked by these checks.

export const LOCAL_FALLBACK_URL = "postgresql://postgres:postgres@localhost:5432/printbar";

export function formatDatabaseUrl(raw?: string): string {
  if (!raw) return LOCAL_FALLBACK_URL;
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

export type DbSsl = { ca: string; rejectUnauthorized: true } | { rejectUnauthorized: false } | undefined;

export function isRemoteDatabase(url: string): boolean {
  return url.includes("supabase.co") || url.includes("aws-") || url.includes("pooler");
}

export function resolveDbConnection(env: Record<string, string | undefined> = process.env): { url: string; ssl: DbSsl } {
  const build = env.NEXT_PHASE === "phase-production-build";
  const prod = env.NODE_ENV === "production" && !build;
  if (prod && !env.DATABASE_URL?.trim()) {
    throw new Error("DATABASE_URL is not set. Refusing to fall back to a localhost database in production.");
  }
  const url = formatDatabaseUrl(env.DATABASE_URL || LOCAL_FALLBACK_URL);
  if (!isRemoteDatabase(url)) return { url, ssl: undefined };
  // Supabase signs its server certificates with its own CA, so verification needs that CA (PEM text, "\n" escapes allowed).
  const caCert = env.DATABASE_CA_CERT?.replace(/\\n/g, "\n");
  if (caCert) return { url, ssl: { ca: caCert, rejectUnauthorized: true } };
  if (prod && env.DATABASE_ALLOW_UNVERIFIED_TLS !== "true") {
    throw new Error(
      "DATABASE_CA_CERT is not set for a remote database. Refusing an unverified TLS connection in production. " +
        "Set DATABASE_CA_CERT (PEM from the Supabase dashboard) or, knowingly, DATABASE_ALLOW_UNVERIFIED_TLS=true.",
    );
  }
  return { url, ssl: { rejectUnauthorized: false } };
}
