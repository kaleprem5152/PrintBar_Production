// Platform tests: env validation, logging redaction, health routes, pool config, landing page claims.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { ENV_SPECS, validateEnv, enforceEnvAtStartup, formatEnvProblems } from "../src/lib/env.ts";
import { redact, redactString, REDACTED } from "../src/lib/log.ts";

const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");

function walk(dir, out = []) {
  for (const n of readdirSync(dir)) {
    const p = join(dir, n);
    if (statSync(p).isDirectory()) walk(p, out);
    else if (/\.(ts|tsx)$/.test(n)) out.push(p);
  }
  return out;
}

// CRON_SECRET (30-minute deletion trigger) and DEVICE_KEY_MASTER (kiosk keys) became REQUIRED in production (lane E2).
const GOOD = {
  NODE_ENV: "production",
  DATABASE_URL: "postgresql://u:p@h:5432/db",
  PIN_SALT: "x".repeat(32),
  CRON_SECRET: "c".repeat(32),
  DEVICE_KEY_MASTER: "k".repeat(32),
};

test("env: production with required vars is ok", () => {
  const r = validateEnv(GOOD);
  assert.equal(r.ok, true);
  assert.equal(enforceEnvAtStartup(GOOD).ok, true);
});

test("env: production missing PIN_SALT and DATABASE_URL fails fast with names only", () => {
  const bad = { NODE_ENV: "production", SUPABASE_SERVICE_ROLE_KEY: "super-secret-value" };
  const r = validateEnv(bad);
  assert.deepEqual(r.missing.sort(), ["CRON_SECRET", "DATABASE_URL", "DEVICE_KEY_MASTER", "PIN_SALT"]);
  assert.throws(() => enforceEnvAtStartup(bad), /PIN_SALT/);
  assert.ok(!formatEnvProblems(r).includes("super-secret-value"));
});

test("env: weak PIN_SALT and bad DATABASE_URL are rejected in production", () => {
  const r = validateEnv({ ...GOOD, PIN_SALT: "short", DATABASE_URL: "not a url" });
  assert.deepEqual(r.invalid.map((i) => i.name).sort(), ["DATABASE_URL", "PIN_SALT"]);
});

test("env: never throws outside production and skips during next build", () => {
  assert.equal(enforceEnvAtStartup({ NODE_ENV: "development" }).ok, true);
  const build = validateEnv({ NODE_ENV: "production", NEXT_PHASE: "phase-production-build" });
  assert.equal(build.skipped, true);
  assert.equal(enforceEnvAtStartup({ NODE_ENV: "production", NEXT_PHASE: "phase-production-build" }).skipped, true);
});

test("env: recommended vars only warn", () => {
  const r = validateEnv(GOOD);
  assert.ok(r.warnings.some((w) => w.startsWith("SUPABASE_URL")));
  assert.equal(r.ok, true);
});

test("env: every process.env.NAME read in src/ is registered in ENV_SPECS", () => {
  const known = new Set(ENV_SPECS.map((s) => s.name));
  const missing = new Set();
  for (const f of walk("src").filter((p) => p.replaceAll("\\", "/") !== "src/lib/env.ts")) {
    const text = readFileSync(f, "utf8");
    for (const m of text.matchAll(/process\.env\.([A-Z][A-Z0-9_]*)/g)) if (!known.has(m[1])) missing.add(`${m[1]} (${f})`);
    for (const m of text.matchAll(/process\.env\[\s*["']([A-Z][A-Z0-9_]*)["']\s*\]/g)) if (!known.has(m[1])) missing.add(`${m[1]} (${f})`);
  }
  assert.deepEqual([...missing], [], "register new env vars in src/lib/env.ts");
});

test("env: PIN_SALT remains required (matches orders.ts behaviour)", () => {
  assert.equal(ENV_SPECS.find((s) => s.name === "PIN_SALT")?.tier, "required");
});

test("log: redacts secrets, PINs, tokens and URL credentials", () => {
  const out = redact({
    pin: "1234",
    token: "abc",
    password: "p",
    nested: { authorization: "Bearer xyz", cookie: "pb=1", ok: "visible" },
    url: "postgresql://user:hunter2@host/db",
    header: "Bearer abcdefghijklmnop",
    orderId: "PB-1",
  });
  assert.equal(out.pin, REDACTED);
  assert.equal(out.token, REDACTED);
  assert.equal(out.password, REDACTED);
  assert.equal(out.nested.authorization, REDACTED);
  assert.equal(out.nested.cookie, REDACTED);
  assert.equal(out.nested.ok, "visible");
  assert.ok(!out.url.includes("hunter2"));
  assert.ok(!out.header.includes("abcdefghijklmnop"));
  assert.equal(out.orderId, "PB-1");
  assert.ok(!redactString("postgres://a:secretpw@h/d").includes("secretpw"));
});

test("log: handles circular refs and errors", () => {
  const a = { n: 1 };
  a.self = a;
  assert.equal(redact(a).self, "[Circular]");
  const e = redact({ err: new Error("boom postgres://u:pw@h/d") });
  assert.ok(!JSON.stringify(e).includes(":pw@"));
});

test("health: /api/health has no DB import; /api/ready pings DB with 2s timeout and 503", () => {
  const health = read("src/app/api/health/route.ts");
  assert.ok(!/from\s+["']@\/db/.test(health), "liveness must not touch the DB");
  const ready = read("src/app/api/ready/route.ts");
  assert.match(ready, /DB_PING_TIMEOUT_MS\s*=\s*2000/);
  assert.match(ready, /status:\s*503/);
  assert.ok(!/err\.message|String\(err\)|DATABASE_URL/.test(ready.replace(/log\.error[^\n]*/g, "")), "no error detail in response body");
});

test("railway.json wires the healthcheck", () => {
  const cfg = JSON.parse(read("railway.json"));
  assert.equal(cfg.deploy.healthcheckPath, "/api/health");
  assert.ok(cfg.deploy.healthcheckTimeout >= 30);
});

test("Dockerfile: non-root, no secrets baked in", () => {
  const d = read("Dockerfile");
  assert.match(d, /^USER\s+nextjs/m);
  assert.ok(!/^\s*(ENV|ARG)\s+\w*(SECRET|PASSWORD|TOKEN|SERVICE_ROLE|DATABASE_URL|PIN_SALT)/im.test(d));
  const ign = read(".dockerignore");
  assert.match(ign, /^\.env$/m);
});

test("db pool: tunables come from env, ssl logic intact", () => {
  const s = read("src/db/index.ts");
  for (const k of ["DB_POOL_MAX", "DB_IDLE_TIMEOUT_MS", "DB_CONNECTION_TIMEOUT_MS", "DB_STATEMENT_TIMEOUT_MS"]) assert.ok(s.includes(k), k);
  // TLS policy moved to src/db/connection-config.ts (tested in tests/e2_platform.test.js)
  const c = read("src/db/connection-config.ts");
  assert.ok(s.includes("DATABASE_CA_CERT") && s.includes("rejectUnauthorized: true") && c.includes("rejectUnauthorized: true"));
});

test("landing page: prices only from the live price card, contact only from site-config, no fake stats", () => {
  // The owner restored the original landing design (with prices and a contact section) on 2026-12-21.
  // Prices must never be hard-coded there: they come from the active pricing_versions row.
  const files = ["src/app/page.tsx", "src/components/site/Sections.tsx", "src/components/site/SiteHeader.tsx", "src/components/site/site-config.ts"];
  for (const f of files) {
    const t = read(f);
    assert.ok(!/₹\s?\d|&#8377;\s?\d|\bRs\.?\s?\d/.test(t), `${f} must not hard-code a price`);
    assert.ok(!/\b\d{2,}[,\d]*\+?\s*(students|users|prints|pages|orders)\b/i.test(t), `${f} must not carry made-up statistics`);
  }
  const page = read("src/app/page.tsx");
  assert.match(page, /readChargePricing\(\)/, "landing page must read the active price card");
  for (const f of ["src/app/page.tsx", "src/components/site/Sections.tsx", "src/components/site/SiteHeader.tsx"]) {
    assert.ok(!/\b\d{10}\b|@[a-z0-9-]+\.[a-z]{2,}/i.test(read(f)), `${f}: contact details belong in site-config.ts`);
  }
});

test("landing page: deletion claim is conditional on the cleanup worker flag", () => {
  const cfg = read("src/components/site/site-config.ts");
  const sec = read("src/components/site/Sections.tsx");
  assert.match(cfg, /CLEANUP_WORKER_DEPLOYED\s*=\s*false/);
  assert.match(sec, /designed to delete/);
  assert.match(sec, /CLEANUP_WORKER_DEPLOYED\s*\?/);
});

test("loadtests: refuse production by default", () => {
  const g = read("loadtests/lib/guard.js");
  assert.match(g, /LOADTEST_ALLOW_PROD/);
  assert.match(g, /throw new Error/);
});

test("loadtests guard: behaviour", async () => {
  const { checkTarget } = await import("../loadtests/lib/guard.js");
  assert.throws(() => checkTarget({}), /BASE_URL is required/);
  assert.throws(() => checkTarget({ BASE_URL: "https://printbar.up.railway.app" }), /Refusing/);
  assert.throws(() => checkTarget({ BASE_URL: "https://www.example.com" }), /Refusing/);
  assert.throws(() => checkTarget({ BASE_URL: "https://staging.example.com", LOADTEST_PROD_HOSTS: "staging.example.com" }), /LOADTEST_PROD_HOSTS/);
  assert.equal(checkTarget({ BASE_URL: "https://printbar-staging.up.railway.app/" }), "https://printbar-staging.up.railway.app");
  assert.equal(checkTarget({ BASE_URL: "http://localhost:3000" }), "http://localhost:3000");
  assert.equal(checkTarget({ BASE_URL: "https://www.example.com", LOADTEST_ALLOW_PROD: "true" }), "https://www.example.com");
});
