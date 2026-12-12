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

// Managed-database domains whose hosts are always reached over the public internet. Matched on the PARSED hostname
// (exact domain or a subdomain of it), never as a substring of the URL: a password, database name or path containing
// "pooler" or "aws-" must not change the answer, and "notsupabase.co.evil.test" must not match "supabase.co".
const REMOTE_DOMAINS = ["supabase.co", "supabase.com", "amazonaws.com", "amazonaws.com.cn", "rds.amazonaws.com"] as const;

function hostnameOf(url: string): string | null {
  try {
    const h = new URL(url).hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
    return h;
  } catch {
    return null;
  }
}

function isPrivateOrLoopbackHost(h: string): boolean {
  if (h === "" || h === "localhost" || h.endsWith(".localhost")) return true;
  if (h === "::1" || h === "::") return true;
  // IPv6 unique-local (fc00::/7) and link-local (fe80::/10)
  if (h.includes(":")) return /^f[cd][0-9a-f]{2}:/.test(h) || /^fe[89ab][0-9a-f]:/.test(h);
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h);
  if (m) {
    const [a, b] = [Number(m[1]), Number(m[2])];
    return a === 127 || a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 169 && b === 254);
  }
  // Private DNS: *.internal (incl. *.railway.internal) and single-label names (docker/compose service names)
  return h.endsWith(".internal") || !h.includes(".");
}

/** True for managed databases on a public network (needs verified TLS). Loopback/private/.internal hosts are never remote. */
export function isRemoteDatabase(url: string): boolean {
  const host = hostnameOf(url);
  if (host === null) return true; // unparseable: fail closed, demand the TLS configuration
  if (isPrivateOrLoopbackHost(host)) return false;
  return REMOTE_DOMAINS.some((d) => host === d || host.endsWith(`.${d}`));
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
