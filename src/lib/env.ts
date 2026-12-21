// Typed environment registry + validator. Dependency-free (no "server-only", no path aliases)
// so it can be unit-tested directly. Validation is lazy: it never runs at import time and is
// skipped during `next build` (NEXT_PHASE=phase-production-build), so builds work without env.
//
// Tiers:
//   required    - missing/invalid in production => startup fails with a clear message
//   recommended - missing in production => loud warning only (feature degrades)
//   optional    - never checked in production; documented here for completeness
// Add a variable here whenever code starts reading a new one (tests/platform_env.test.js
// greps src/ and fails if a process.env.NAME is not registered).

export type EnvTier = "required" | "recommended" | "optional";
export interface EnvSpec {
  name: string;
  tier: EnvTier;
  secret: boolean;
  purpose: string;
  example: string;
  /** Returns an error string when the (present) value is unusable. */
  check?: (value: string) => string | null;
}

const isUrl = (v: string) => {
  try {
    new URL(v);
    return null;
  } catch {
    return "must be a valid URL";
  }
};
const posInt = (v: string) => (/^\d+$/.test(v) && Number(v) > 0 ? null : "must be a positive integer");
const minLen = (n: number) => (v: string) => (v.length >= n ? null : `must be at least ${n} characters`);

export const ENV_SPECS: readonly EnvSpec[] = [
  // Core
  { name: "NODE_ENV", tier: "optional", secret: false, purpose: "development | production | test (Next.js sets it)", example: "production" },
  { name: "DATABASE_URL", tier: "required", secret: true, purpose: "Postgres connection string", example: "postgresql://user:pass@host:5432/postgres", check: isUrl },
  { name: "DATABASE_CA_CERT", tier: "optional", secret: true, purpose: "PEM CA to verify the DB server certificate (else encrypted but unverified)", example: "-----BEGIN CERTIFICATE-----\\n..." },
  { name: "DB_POOL_MAX", tier: "optional", secret: false, purpose: "Max pooled connections per app instance (default 10)", example: "10", check: posInt },
  { name: "DB_IDLE_TIMEOUT_MS", tier: "optional", secret: false, purpose: "Idle connection timeout (default 30000)", example: "30000", check: posInt },
  { name: "DB_CONNECTION_TIMEOUT_MS", tier: "optional", secret: false, purpose: "Wait for a free/new connection (default 10000)", example: "10000", check: posInt },
  { name: "DB_STATEMENT_TIMEOUT_MS", tier: "optional", secret: false, purpose: "Server-side statement timeout (default off; verify pooler support first)", example: "30000", check: posInt },
  { name: "PIN_SALT", tier: "required", secret: true, purpose: "Salt for hashing order PINs", example: "openssl rand -hex 32", check: minLen(16) },
  { name: "APP_BASE_URL", tier: "recommended", secret: false, purpose: "Public https URL; Cashfree return/webhook URLs", example: "https://printbar.example.com", check: isUrl },
  { name: "LOG_LEVEL", tier: "optional", secret: false, purpose: "debug | info | warn | error (default info)", example: "info" },
  // Storage
  { name: "SUPABASE_URL", tier: "recommended", secret: false, purpose: "Supabase project URL (document storage)", example: "https://abcd.supabase.co", check: isUrl },
  { name: "SUPABASE_SERVICE_ROLE_KEY", tier: "recommended", secret: true, purpose: "Supabase service-role key (server only)", example: "eyJ..." },
  // Document cleanup worker (docs/CLEANUP.md)
  { name: "CRON_SECRET", tier: "required", secret: true, purpose: "Bearer secret for POST /api/internal/cleanup (Railway cron + external trigger). REQUIRED in production: without it the 30-minute document-deletion guarantee has no authenticated trigger", example: "openssl rand -hex 32", check: minLen(16) },
  { name: "CLEANUP_URL", tier: "optional", secret: false, purpose: "Base URL used by scripts/cleanup-worker.mjs (the external cron job), e.g. the public app URL", example: "https://printbar.example.com" },
  { name: "CLEANUP_SCHEDULER", tier: "optional", secret: false, purpose: "in-process fallback sweep: on (default in production) | off. Single-flight, DB-leased; see docs/DEPLOYMENT_AND_ROLLBACK.md", example: "on" },
  { name: "CLEANUP_INTERVAL_SEC", tier: "optional", secret: false, purpose: "Seconds between in-process cleanup sweeps (default 300, min 60)", example: "300", check: posInt },
  { name: "RELEASE_VERSION", tier: "optional", secret: false, purpose: "Release identifier exposed by /api/health (falls back to RAILWAY_GIT_COMMIT_SHA, then 'unknown')", example: "2026-12-12.1" },
  { name: "RAILWAY_GIT_COMMIT_SHA", tier: "optional", secret: false, purpose: "Injected by Railway; used as the release id when RELEASE_VERSION is unset", example: "abc1234" },
  { name: "DATABASE_ALLOW_UNVERIFIED_TLS", tier: "optional", secret: false, purpose: "true lets production connect to a remote DB without DATABASE_CA_CERT (encrypted but identity NOT verified). Default: refuse", example: "false" },
  { name: "CLEANUP_ORPHAN_DELETE", tier: "optional", secret: false, purpose: "true lets the worker delete storage objects with no order row older than the orphan age (default: report only)", example: "false" },
  { name: "CLEANUP_UNPAID_TTL_MIN", tier: "optional", secret: false, purpose: "Minutes before an unpaid order's documents are deleted (default 20; cron every 5 min keeps this under 30)", example: "20", check: posInt },
  { name: "CLEANUP_TERMINAL_GRACE_MIN", tier: "optional", secret: false, purpose: "Minutes after failed/cancelled/refunded/payment_failed before deletion (default 15)", example: "15" },
  { name: "CLEANUP_ORPHAN_MIN_AGE_HOURS", tier: "optional", secret: false, purpose: "Min age of an unreferenced storage object before it counts as orphan (default 24, floor 1)", example: "24" },
  { name: "CLEANUP_BATCH", tier: "optional", secret: false, purpose: "Max orders processed per run (default 100)", example: "100", check: posInt },
  { name: "CLEANUP_ORPHAN_SCAN_MAX", tier: "optional", secret: false, purpose: "Max storage objects listed per orphan scan (default 5000)", example: "5000", check: posInt },
  // Migration runner (src/db/migrate.mjs; run from a workstation/CI, not by the web app)
  { name: "MIGRATE_LOCK_TIMEOUT_MS", tier: "optional", secret: false, purpose: "migrate.mjs: Postgres lock_timeout per DDL wait (default 5000)", example: "5000", check: posInt },
  { name: "MIGRATE_STATEMENT_TIMEOUT_MS", tier: "optional", secret: false, purpose: "migrate.mjs: statement_timeout (default 300000, 0 = off)", example: "300000" },
  { name: "MIGRATE_MAX_ATTEMPTS", tier: "optional", secret: false, purpose: "migrate.mjs: attempts on lock/deadlock failure, with backoff (default 4, max 10)", example: "4", check: posInt },
  { name: "MIGRATE_LOCK_WAIT_MS", tier: "optional", secret: false, purpose: "migrate.mjs: how long to wait for another migrator's advisory lock (default 60000)", example: "60000" },
  // Payments
  { name: "CASHFREE_CLIENT_ID", tier: "recommended", secret: true, purpose: "Cashfree client id (server client)", example: "TEST1234..." },
  { name: "CASHFREE_CLIENT_SECRET", tier: "recommended", secret: true, purpose: "Cashfree client secret (server client; also webhook fallback)", example: "cfsk_..." },
  { name: "CASHFREE_WEBHOOK_SECRET", tier: "recommended", secret: true, purpose: "Webhook signature secret (falls back to client secret)", example: "whsec..." },
  { name: "CASHFREE_ENV", tier: "optional", secret: false, purpose: "sandbox | production", example: "production" },
  { name: "CASHFREE_API_VERSION", tier: "optional", secret: false, purpose: "Cashfree API version (default 2023-08-01)", example: "2023-08-01" },
  { name: "CASHFREE_APP_ID", tier: "optional", secret: true, purpose: "LEGACY client in src/lib/cashfree.ts (audit: two clients read different names)", example: "TEST1234..." },
  { name: "CASHFREE_SECRET_KEY", tier: "optional", secret: true, purpose: "LEGACY secret in src/lib/cashfree.ts and webhook fallback", example: "cfsk_..." },
  { name: "ALLOW_PAYMENT_SIMULATION", tier: "optional", secret: false, purpose: "true enables fake payments outside production only", example: "true" },
  // Auth / devices
  { name: "ADMIN_BOOTSTRAP_PASSWORD", tier: "optional", secret: true, purpose: "Temporary password for admin accounts created on an empty DB", example: "(random, then remove)" },
  { name: "DEVICE_AUTH_SECRET", tier: "recommended", secret: true, purpose: "Shared secret the Pi agent uses to authenticate", example: "openssl rand -hex 32" },
  { name: "PRINTBAR_DEVICE_SECRET", tier: "optional", secret: true, purpose: "Alias of DEVICE_AUTH_SECRET", example: "openssl rand -hex 32" },
  { name: "KIOSK_AGENT_SECRET", tier: "optional", secret: true, purpose: "Legacy agent secret (only reported as configured in admin settings)", example: "(random)" },
  { name: "DEVICE_ID", tier: "optional", secret: false, purpose: "Production machine id (default PB-K01)", example: "PB-K01" },
  { name: "DEVICE_KEY_MASTER", tier: "required", secret: true, purpose: "Server-only master key from which per-kiosk secrets are derived. REQUIRED in production (kiosk pairing/auth fails without it). Never put it on a Pi", example: "openssl rand -hex 32", check: minLen(32) },
  { name: "CASHFREE_WEBHOOK_TOLERANCE_SECONDS", tier: "optional", secret: false, purpose: "Max webhook timestamp age accepted (default set in code)", example: "300", check: posInt },
  { name: "CASHFREE_ORDER_PAY_UPI", tier: "optional", secret: false, purpose: "true enables server-side UPI QR/intent via Order Pay (needs S2S enabled on the Cashfree account)", example: "false" },
  { name: "CSP_ENFORCE", tier: "optional", secret: false, purpose: "Build-time: 1 enforces the full Content-Security-Policy (default report-only)", example: "0" },
  { name: "ALLOW_LEGACY_GLOBAL_DEVICE_SECRET", tier: "optional", secret: false, purpose: "true re-enables the single shared device secret in production (default off in production)", example: "false" },
  { name: "ALLOW_PATH_ONLY_DEVICE_SIGNATURE", tier: "optional", secret: false, purpose: "Default true: still accept v2 device signatures that do not cover the query string. Set false after every Pi signs v3", example: "true" },
  { name: "ADMIN_ALLOWED_ORIGINS", tier: "optional", secret: false, purpose: "Extra allowed origins for admin requests, comma separated", example: "https://admin.example.com" },
  { name: "TRUSTED_PROXY_HOPS", tier: "optional", secret: false, purpose: "Proxy hops to trust for client IP (1-5, default 1; Railway = 1)", example: "1" },
  // Push
  { name: "VAPID_PUBLIC_KEY", tier: "optional", secret: false, purpose: "Web-push public key (admin notifications)", example: "B..." },
  { name: "VAPID_PRIVATE_KEY", tier: "optional", secret: true, purpose: "Web-push private key", example: "..." },
  // Platform-provided
  { name: "PORT", tier: "optional", secret: false, purpose: "HTTP port (Railway injects it)", example: "3000" },
  { name: "HOSTNAME", tier: "optional", secret: false, purpose: "Bind address (Dockerfile sets 0.0.0.0)", example: "0.0.0.0" },
  { name: "NEXT_PHASE", tier: "optional", secret: false, purpose: "Set by Next.js; validation is skipped during build", example: "phase-production-build" },
  { name: "NEXT_RUNTIME", tier: "optional", secret: false, purpose: "Set by Next.js (nodejs | edge)", example: "nodejs" },
  { name: "NEXT_TELEMETRY_DISABLED", tier: "optional", secret: false, purpose: "Disable Next.js telemetry", example: "1" },
];

export interface EnvResult {
  ok: boolean;
  skipped: boolean;
  /** Names only, never values. */
  missing: string[];
  invalid: { name: string; problem: string }[];
  warnings: string[];
}

export function validateEnv(env: Record<string, string | undefined> = process.env): EnvResult {
  const result: EnvResult = { ok: true, skipped: false, missing: [], invalid: [], warnings: [] };
  if (env.NEXT_PHASE === "phase-production-build") return { ...result, skipped: true };
  const prod = env.NODE_ENV === "production";
  for (const spec of ENV_SPECS) {
    const raw = env[spec.name]?.trim();
    if (!raw) {
      if (prod && spec.tier === "required") result.missing.push(spec.name);
      else if (prod && spec.tier === "recommended") result.warnings.push(`${spec.name} is not set: ${spec.purpose}`);
      continue;
    }
    const problem = spec.check?.(raw);
    if (problem && prod && spec.tier !== "optional") result.invalid.push({ name: spec.name, problem });
    else if (problem && prod) result.warnings.push(`${spec.name} ${problem}`);
  }
  // Cross-checks (production only)
  if (prod) {
    if (env.ALLOW_PAYMENT_SIMULATION === "true") result.warnings.push("ALLOW_PAYMENT_SIMULATION=true has no effect in production; remove it.");
    if (env.CASHFREE_ENV && env.CASHFREE_ENV !== "production" && env.CASHFREE_ENV !== "sandbox") result.warnings.push("CASHFREE_ENV should be sandbox or production.");
    if (env.APP_BASE_URL && !env.APP_BASE_URL.startsWith("https://")) result.warnings.push("APP_BASE_URL should be https:// in production.");
    // DB TLS is NOT checked here: src/db/connection-config.ts (hostname-based) throws in production when a remote database
    // has no DATABASE_CA_CERT, and scripts/check-env.mjs runs that same check before deploy. (A substring test on the raw
    // URL here would also match passwords/paths.)
  }
  result.ok = result.missing.length === 0 && result.invalid.length === 0;
  return result;
}

export function formatEnvProblems(r: EnvResult): string {
  // Aggregates EVERY missing/invalid variable in one message so a deploy is fixed in one pass. Names and generic
  // problems only: no value is ever echoed.
  const total = r.missing.length + r.invalid.length;
  const lines = [`PrintBar environment check failed: ${total} problem${total === 1 ? "" : "s"} (${r.missing.length} missing, ${r.invalid.length} invalid)`];
  for (const n of r.missing) {
    const s = ENV_SPECS.find((x) => x.name === n);
    lines.push(`  - ${n} is MISSING (required in production): ${s?.purpose ?? ""}`);
  }
  for (const i of r.invalid) lines.push(`  - ${i.name} is INVALID: ${i.problem}`);
  lines.push("Set the variables in Railway > Service > Variables (see docs/RAILWAY_DEPLOY.md).");
  lines.push("Check them BEFORE deploying: node --experimental-strip-types scripts/check-env.mjs --file <railway-vars.env> (docs/DEPLOYMENT_AND_ROLLBACK.md).");
  return lines.join("\n");
}

let cached: EnvResult | undefined;
/** Lazy, cached validation for runtime use (readiness probe). Never throws. */
export function assertEnvOnce(): EnvResult {
  cached ??= validateEnv();
  return cached;
}

/** Fail-fast hook for server start. Throws in production when required config is bad. */
export function enforceEnvAtStartup(env: Record<string, string | undefined> = process.env): EnvResult {
  const r = validateEnv(env);
  if (r.skipped) return r;
  if (!r.ok && env.NODE_ENV === "production") throw new Error(formatEnvProblems(r));
  return r;
}
