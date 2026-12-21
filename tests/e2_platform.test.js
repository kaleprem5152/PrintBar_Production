// Lane E2 platform hardening: DB TLS fail-closed, required prod env, scheduler config, demo gating, stats SQL, health.
import test from "node:test";
import assert from "node:assert/strict";
import * as fsSync from "node:fs";
import { readFileSync, existsSync } from "node:fs";
import "./helpers/ts-resolve.mjs";

const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");
const { resolveDbConnection, LOCAL_FALLBACK_URL } = await import("../src/db/connection-config.ts");
const { validateEnv, ENV_SPECS } = await import("../src/lib/env.ts");
const { schedulerConfig } = await import("../src/lib/server/cleanup-scheduler.ts");

test("db: production without DATABASE_URL fails closed (no localhost fallback); dev keeps the fallback", () => {
  assert.throws(() => resolveDbConnection({ NODE_ENV: "production" }), /DATABASE_URL is not set/);
  assert.equal(resolveDbConnection({ NODE_ENV: "development" }).url, LOCAL_FALLBACK_URL);
  assert.equal(resolveDbConnection({}).url, LOCAL_FALLBACK_URL);
});

test("db: remote database in production needs DATABASE_CA_CERT; explicit opt-out is the only bypass", () => {
  const remote = { NODE_ENV: "production", DATABASE_URL: "postgresql://u:p@db.abc.supabase.co:5432/postgres" };
  assert.throws(() => resolveDbConnection(remote), /DATABASE_CA_CERT/);
  const ok = resolveDbConnection({ ...remote, DATABASE_CA_CERT: "-----BEGIN CERTIFICATE-----\\nAAA\\n-----END CERTIFICATE-----" });
  assert.equal(ok.ssl.rejectUnauthorized, true);
  assert.match(ok.ssl.ca, /\nAAA\n/);
  assert.equal(resolveDbConnection({ ...remote, DATABASE_ALLOW_UNVERIFIED_TLS: "true" }).ssl.rejectUnauthorized, false);
  // dev/test unaffected
  assert.equal(resolveDbConnection({ ...remote, NODE_ENV: "development" }).ssl.rejectUnauthorized, false);
  // private/internal host (Railway) is not "remote" and needs no CA
  assert.equal(resolveDbConnection({ NODE_ENV: "production", DATABASE_URL: "postgresql://u:p@postgres.railway.internal:5432/r" }).ssl, undefined);
});

test("db: `next build` never needs a database or a CA (CI builds with no secrets)", () => {
  assert.doesNotThrow(() => resolveDbConnection({ NODE_ENV: "production", NEXT_PHASE: "phase-production-build" }));
  assert.doesNotThrow(() => resolveDbConnection({ NODE_ENV: "production", NEXT_PHASE: "phase-production-build", DATABASE_URL: "postgresql://u:p@x.supabase.co/db" }));
});

test("env: CRON_SECRET and DEVICE_KEY_MASTER are required in production, others stay optional", () => {
  const tier = (n) => ENV_SPECS.find((s) => s.name === n)?.tier;
  assert.equal(tier("CRON_SECRET"), "required");
  assert.equal(tier("DEVICE_KEY_MASTER"), "required");
  const r = validateEnv({ NODE_ENV: "production", DATABASE_URL: "postgresql://u:p@h/d", PIN_SALT: "x".repeat(32) });
  assert.deepEqual(r.missing.sort(), ["CRON_SECRET", "DEVICE_KEY_MASTER"]);
  assert.equal(validateEnv({ NODE_ENV: "development" }).ok, true);
  assert.equal(validateEnv({ NODE_ENV: "production", NEXT_PHASE: "phase-production-build" }).skipped, true);
  const weak = validateEnv({ NODE_ENV: "production", DATABASE_URL: "postgresql://u:p@h/d", PIN_SALT: "x".repeat(32), CRON_SECRET: "short", DEVICE_KEY_MASTER: "short" });
  assert.deepEqual(weak.invalid.map((i) => i.name).sort(), ["CRON_SECRET", "DEVICE_KEY_MASTER"]);
});

test(".env.example documents every variable in ENV_SPECS plus the load-test knobs, with placeholder values only", () => {
  const ex = read(".env.example");
  const keys = new Set([...ex.matchAll(/^#?\s*([A-Z][A-Z0-9_]+)=/gm)].map((m) => m[1]));
  const skip = new Set(["NEXT_PHASE", "NEXT_RUNTIME", "HOSTNAME", "PORT", "NEXT_TELEMETRY_DISABLED"]); // platform-injected
  const missing = ENV_SPECS.map((s) => s.name).filter((n) => !skip.has(n) && !keys.has(n));
  assert.deepEqual(missing, [], "add these to .env.example");
  for (const must of ["ALLOW_PAYMENT_SIMULATION", "ALLOW_LEGACY_GLOBAL_DEVICE_SECRET", "TRUSTED_PROXY_HOPS", "ADMIN_ALLOWED_ORIGINS", "VAPID_PUBLIC_KEY", "VAPID_PRIVATE_KEY", "LOG_LEVEL", "CLEANUP_ORPHAN_DELETE", "CLEANUP_URL", "DB_POOL_MAX", "CASHFREE_WEBHOOK_TOLERANCE_SECONDS", "CASHFREE_ORDER_PAY_UPI", "PRINTBAR_DEVICE_SECRET", "KIOSK_AGENT_SECRET", "CSP_ENFORCE", "ADMIN_BOOTSTRAP_PASSWORD", "DEVICE_ID", "DEVICE_KEY_MASTER"]) {
    assert.ok(keys.has(must), must);
  }
  assert.ok(!/eyJ[A-Za-z0-9_-]{20,}|cfsk_[A-Za-z0-9]{10,}|BEGIN (RSA )?PRIVATE KEY/.test(ex), "no real-looking secrets");
  assert.match(ex, /^ALLOW_PAYMENT_SIMULATION=false/m);
});

test("every process.env / env.NAME read in src, scripts and loadtests is documented in .env.example", () => {
  const { readdirSync, statSync } = fsSync;
  const ex = read(".env.example");
  const names = new Set();
  const walk = (d) => {
    for (const n of readdirSync(d)) {
      const p = `${d}/${n}`;
      if (statSync(p).isDirectory()) { if (n !== "node_modules" && n !== ".files") walk(p); continue; }
      if (!/\.(ts|tsx|js|mjs)$/.test(n)) continue;
      const t = readFileSync(p, "utf8");
      for (const m of t.matchAll(/process\.env\.([A-Z][A-Z0-9_]*)/g)) names.add(m[1]);
      for (const m of t.matchAll(/__ENV\.([A-Z][A-Z0-9_]*)/g)) names.add(m[1]);
    }
  };
  for (const d of ["src", "scripts", "loadtests"]) walk(new URL(`../${d}`, import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1"));
  // NAME is the placeholder used in a comment in src/lib/env.ts ("process.env.NAME")
  const platform = new Set(["NAME", "NODE_ENV", "NEXT_PHASE", "NEXT_RUNTIME", "HOSTNAME", "PORT", "NEXT_TELEMETRY_DISABLED", "NEXT_MANUAL_SIG_HANDLE"]);
  const missing = [...names].filter((n) => !platform.has(n) && !new RegExp(`^#?\\s*${n}=`, "m").test(ex));
  assert.deepEqual(missing.sort(), []);
});

test("cleanup scheduler: on by default only in production, interval floor 60s, switchable off", () => {
  assert.equal(schedulerConfig({ NODE_ENV: "production" }).enabled, true);
  assert.equal(schedulerConfig({ NODE_ENV: "development" }).enabled, false);
  assert.equal(schedulerConfig({ NODE_ENV: "production", CLEANUP_SCHEDULER: "off" }).enabled, false);
  assert.equal(schedulerConfig({ NODE_ENV: "development", CLEANUP_SCHEDULER: "on" }).enabled, true);
  assert.equal(schedulerConfig({ NODE_ENV: "production" }).intervalMs, 300_000);
  assert.equal(schedulerConfig({ NODE_ENV: "production", CLEANUP_INTERVAL_SEC: "10" }).intervalMs, 300_000);
  assert.equal(schedulerConfig({ NODE_ENV: "production", CLEANUP_INTERVAL_SEC: "120" }).intervalMs, 120_000);
});

test("cleanup scheduler is single-flight, DB-leased (no session advisory locks), unref'd, and started from instrumentation", () => {
  const s = read("src/lib/server/cleanup-scheduler.ts");
  assert.match(s, /state\.running/);
  assert.match(s, /ON CONFLICT \(key\) DO UPDATE/);
  assert.ok(!/pg_try_advisory_lock|pg_advisory_lock\(/.test(s.replace(/\/\*[\s\S]*?\*\//g, "")), "session advisory locks break behind transaction poolers");
  assert.match(s, /unref/);
  assert.match(s, /SIGTERM/);
  assert.match(read("src/instrumentation.ts"), /startCleanupScheduler/);
});

test("/demo is a 404 in production; /api/health exposes the release without touching the DB; /api/ready never 503s on stale cleanup", () => {
  const demo = read("src/app/demo/page.tsx");
  assert.match(demo, /NODE_ENV === "production"\) notFound\(\)/);
  const health = read("src/app/api/health/route.ts");
  assert.match(health, /RELEASE_VERSION/);
  assert.match(health, /version:/);
  assert.ok(!/@\/db|@\/lib\/server/.test(health));
  const ready = read("src/app/api/ready/route.ts");
  assert.match(ready, /readLastCleanupRun/);
  assert.ok(!/cleanup[^\n]*503/i.test(ready));
});

test("admin stats aggregates in SQL and no longer loads every order", () => {
  const s = read("src/app/api/admin/stats/route.ts");
  assert.match(s, /FILTER \(WHERE/);
  assert.ok(!/from\(orders\)|select\(\)\.from\(orders|listRecentOrders/.test(s));
  assert.ok(existsSync(new URL("../src/app/api/admin/stats/route.ts", import.meta.url)));
});
