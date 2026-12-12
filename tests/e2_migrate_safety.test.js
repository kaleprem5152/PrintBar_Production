// Hotfix lane H3: migration safety (R15/R16), env pre-check (R18), DB host matching (R19), shutdown hooks (R20).
// VERIFIED ONLY with fakes/static checks: no real PostgreSQL was contacted.
import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { readFileSync, writeFileSync, mkdtempSync, rmSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import "./helpers/ts-resolve.mjs";

const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");
const { isRemoteDatabase, resolveDbConnection } = await import("../src/db/connection-config.ts");
const { installShutdownHooks } = await import("../src/lib/server/cleanup-scheduler.ts");
const { MIGRATE_LOCK_KEY, isRetryableMigrationError, backoffMs, runWithRetry, withAdvisoryLock, intFromEnv } = await import("../src/db/migrate-helpers.mjs");
const { checkEnv } = await import("../scripts/check-env.mjs");

// ---------- R19 ----------
test("isRemoteDatabase: managed public hosts are remote (parsed hostname, exact domain or subdomain)", () => {
  for (const u of [
    "postgresql://u:p@db.abcd.supabase.co:5432/postgres",
    "postgresql://u:p@aws-0-ap-south-1.pooler.supabase.com:6543/postgres",
    "postgresql://u:p@pooler.supabase.com/postgres",
    "postgresql://u:p@mydb.abc123.ap-south-1.rds.amazonaws.com:5432/app",
    "postgresql://u:p@x.cluster-1.us-east-1.rds.amazonaws.com/app",
    "postgresql://u:p@SUPABASE.CO/db",
    "postgresql://u:p@db.abcd.supabase.co./postgres",
  ]) assert.equal(isRemoteDatabase(u), true, u);
});

test("isRemoteDatabase: loopback, RFC1918, link-local, .internal and single-label hosts are NOT remote", () => {
  for (const u of [
    "postgresql://u:p@localhost:5432/db",
    "postgresql://u:p@db.localhost/db",
    "postgresql://u:p@127.0.0.1:5432/db",
    "postgresql://u:p@127.5.5.5/db",
    "postgresql://u:p@[::1]:5432/db",
    "postgresql://u:p@10.1.2.3/db",
    "postgresql://u:p@172.16.0.5/db",
    "postgresql://u:p@172.31.255.255/db",
    "postgresql://u:p@192.168.1.10/db",
    "postgresql://u:p@169.254.1.1/db",
    "postgresql://u:p@[fd12:3456::1]/db",
    "postgresql://u:p@postgres.railway.internal:5432/railway",
    "postgresql://u:p@db.internal/db",
    "postgresql://u:p@postgres:5432/db",
  ]) assert.equal(isRemoteDatabase(u), false, u);
});

test("isRemoteDatabase: lookalikes and substrings in password/path/database do not change the answer", () => {
  assert.equal(isRemoteDatabase("postgresql://u:p@notsupabase.co/db"), false);
  assert.equal(isRemoteDatabase("postgresql://u:p@supabase.co.evil.example/db"), false);
  assert.equal(isRemoteDatabase("postgresql://u:aws-pooler-supabase.co@localhost/db"), false);
  assert.equal(isRemoteDatabase("postgresql://u:p@localhost/pooler"), false);
  assert.equal(isRemoteDatabase("postgresql://u:p@172.32.0.1/db"), false, "172.32/16 is public but not a known managed domain: unchanged behaviour (no TLS config)");
  assert.equal(isRemoteDatabase("postgresql://u:p@db.internal.supabase.co/db"), true);
  assert.equal(isRemoteDatabase("postgresql://u:p@10.0.0.1.supabase.co/db"), true);
});

test("resolveDbConnection: a private .internal host in production needs no CA; a Supabase pooler host still does", () => {
  const prod = { NODE_ENV: "production" };
  assert.equal(resolveDbConnection({ ...prod, DATABASE_URL: "postgresql://u:p@postgres.railway.internal:5432/r" }).ssl, undefined);
  assert.throws(() => resolveDbConnection({ ...prod, DATABASE_URL: "postgresql://u:p@aws-0-x.pooler.supabase.com:6543/postgres" }), /DATABASE_CA_CERT/);
  assert.equal(resolveDbConnection({ ...prod, DATABASE_URL: "postgresql://u:p@localhost/pooler" }).ssl, undefined);
});

// ---------- R20 ----------
function fakeProc(pid = 4242) {
  const em = new EventEmitter();
  const kills = [];
  return Object.assign(em, { pid, kill: (p, s) => kills.push([p, s]), kills });
}

test("shutdown hooks: stops the timer and re-raises the signal when nothing else handles it", () => {
  const proc = fakeProc();
  let stopped = 0;
  installShutdownHooks(proc, () => stopped++);
  proc.emit("SIGTERM");
  assert.equal(stopped, 1);
  assert.deepEqual(proc.kills, [[4242, "SIGTERM"]]);
  proc.emit("SIGINT");
  assert.deepEqual(proc.kills[1], [4242, "SIGINT"]);
});

test("shutdown hooks: leaves the exit to another existing handler (no re-raise)", () => {
  const proc = fakeProc();
  let other = 0;
  proc.on("SIGTERM", () => other++); // e.g. Next.js's own graceful shutdown
  let stopped = 0;
  installShutdownHooks(proc, () => stopped++);
  proc.emit("SIGTERM");
  assert.equal(stopped, 1);
  assert.equal(other, 1);
  assert.deepEqual(proc.kills, []);
});

test("shutdown hooks: scheduler wires them through installShutdownHooks(process, ...)", () => {
  assert.match(read("src/lib/server/cleanup-scheduler.ts"), /installShutdownHooks\(process, stop\)/);
});

// ---------- R15 / R16 ----------
test("retry: only lock/deadlock/serialization errors are retried, bounded, with growing backoff", async () => {
  assert.equal(isRetryableMigrationError({ code: "55P03" }), true);
  assert.equal(isRetryableMigrationError({ code: "40P01" }), true);
  assert.equal(isRetryableMigrationError({ code: "40001" }), true);
  assert.equal(isRetryableMigrationError({ code: "57014" }), false, "statement_timeout is not retried");
  assert.equal(isRetryableMigrationError({ code: "42P01" }), false);
  assert.equal(isRetryableMigrationError(new Error("x")), false);
  assert.ok(backoffMs(1, () => 0) === 2000 && backoffMs(2, () => 0) === 4000 && backoffMs(10, () => 0) === 30000);

  const waits = [];
  let calls = 0;
  const out = await runWithRetry(
    async () => {
      if (++calls < 3) throw Object.assign(new Error("lock timeout"), { code: "55P03" });
      return "done";
    },
    { attempts: 4, sleep: async (ms) => waits.push(ms), random: () => 0 },
  );
  assert.equal(out, "done");
  assert.deepEqual(waits, [2000, 4000]);

  calls = 0;
  await assert.rejects(
    runWithRetry(async () => { calls++; throw Object.assign(new Error("locked"), { code: "55P03" }); }, { attempts: 3, sleep: async () => {} }),
    /locked/,
  );
  assert.equal(calls, 3, "bounded by attempts");

  calls = 0;
  await assert.rejects(runWithRetry(async () => { calls++; throw Object.assign(new Error("boom"), { code: "42601" }); }, { attempts: 5, sleep: async () => {} }), /boom/);
  assert.equal(calls, 1, "non-retryable error stops immediately");
});

test("advisory lock: acquired then released; waits and gives up when another migrator holds it", async () => {
  const q = [];
  const free = { query: async (sql, p) => (q.push([sql, p]), { rows: [{ locked: true, unlocked: true }] }) };
  assert.equal(await withAdvisoryLock(free, async () => "ran"), "ran");
  assert.match(q[0][0], /pg_try_advisory_lock/);
  assert.equal(q[0][1][0], MIGRATE_LOCK_KEY);
  assert.match(q[1][0], /pg_advisory_unlock/);

  let t = 0;
  const held = { query: async () => ({ rows: [{ locked: false }] }) };
  let ran = false;
  await assert.rejects(withAdvisoryLock(held, async () => { ran = true; }, { waitMs: 3000, pollMs: 1000, now: () => t, sleep: async (ms) => { t += ms; } }), /another migration is running/);
  assert.equal(ran, false);

  const msgs = [];
  const pooled = { query: async (sql) => ({ rows: [/try_advisory/.test(sql) ? { locked: true } : { unlocked: false }] }) };
  await withAdvisoryLock(pooled, async () => {}, { log: (m) => msgs.push(m) });
  assert.ok(msgs.some((m) => /transaction pooler/.test(m)));
});

test("advisory lock is released even when the migration throws", async () => {
  const sqls = [];
  const c = { query: async (sql) => (sqls.push(sql), { rows: [{ locked: true, unlocked: true }] }) };
  await assert.rejects(withAdvisoryLock(c, async () => { throw new Error("fail"); }), /fail/);
  assert.ok(sqls.some((s) => /pg_advisory_unlock/.test(s)));
});

test("intFromEnv bounds", () => {
  assert.equal(intFromEnv("7000", 5000, { min: 100 }), 7000);
  assert.equal(intFromEnv("abc", 5000), 5000);
  assert.equal(intFromEnv("5", 5000, { min: 100 }), 5000);
  assert.equal(intFromEnv(undefined, 4), 4);
});

test("migrate.mjs: whole run under the advisory lock, session timeouts, guarded baseline insert, bounded retry", () => {
  const m = read("src/db/migrate.mjs");
  assert.match(m, /withAdvisoryLock\(client, run/);
  assert.match(m, /set lock_timeout = \$\{lockTimeoutMs\}/);
  assert.match(m, /set statement_timeout = \$\{statementTimeoutMs\}/);
  assert.match(m, /where not exists \(select 1 from drizzle\.__drizzle_migrations where hash = \$1::text\)/);
  assert.match(m, /runWithRetry\(\(\) => migrate\(/);
  assert.match(m, /await client\.query\("begin"\)/);
  assert.ok(!/drop\s+(table|schema)/i.test(m));
});

test("0003: SET LOCAL lock_timeout first; lock/deadlock/timeouts re-raised in FK blocks; unique-index pre-build file is CONCURRENTLY and transaction-free", () => {
  const s3 = read("drizzle/0003_constraints_guarded.sql");
  const stmts = s3.split("--> statement-breakpoint").map((s) => s.replace(/^(\s*--.*\n)+/g, "").trim()).filter(Boolean);
  assert.equal(stmts[0], "SET LOCAL lock_timeout = '5s';");
  const fkBlocks = stmts.filter((s) => /ADD CONSTRAINT/.test(s));
  assert.ok(fkBlocks.length >= 7);
  for (const b of fkBlocks) assert.match(b, /WHEN lock_not_available OR deadlock_detected OR query_canceled THEN RAISE;/);
  const man = read("drizzle/manual/unique-indexes-concurrent-001.sql");
  const creates = man.split("\n").filter((l) => /^CREATE UNIQUE INDEX/.test(l));
  assert.ok(creates.length >= 15);
  for (const l of creates) assert.match(l, /^CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS /);
  assert.ok(!/\bBEGIN\b|\bDO \$\$/i.test(man.split("\n").filter((l) => !l.startsWith("--")).join("\n")));
  // every unique index named in 0003 is pre-buildable
  for (const m of s3.matchAll(/CREATE UNIQUE INDEX "([^"]+)"/g)) assert.ok(man.includes(`"${m[1]}"`), m[1]);
});

// ---------- R18 ----------
const GOOD = { DATABASE_URL: "postgresql://u:p@postgres.railway.internal:5432/r", PIN_SALT: "x".repeat(32), CRON_SECRET: "c".repeat(32), DEVICE_KEY_MASTER: "k".repeat(32) };

test("checkEnv: valid production env passes; aggregates ALL problems with names only", () => {
  assert.equal(checkEnv(GOOD).ok, true);
  const secret = "SuperSecretValue-1234567890";
  const bad = checkEnv({ DATABASE_URL: "postgresql://u:" + secret + "@db.abcd.supabase.co/postgres", CRON_SECRET: "short", NEXT_PHASE: "phase-production-build" });
  assert.equal(bad.ok, false);
  const text = bad.lines.join("\n");
  for (const n of ["PIN_SALT", "DEVICE_KEY_MASTER", "CRON_SECRET", "DATABASE_CA_CERT"]) assert.ok(text.includes(n), n);
  assert.match(text, /3 problems \(2 missing, 1 invalid\)/);
  assert.ok(!text.includes(secret) && !text.includes("short\n"), "never prints values");
  assert.equal(bad.result.skipped, false, "NEXT_PHASE build flag cannot skip the check");
});

test("scripts/check-env.mjs CLI: exit 1 with names on a bad file, 0 on a good one, no values echoed", () => {
  const dir = mkdtempSync(join(tmpdir(), "pb-env-"));
  try {
    const run = (content) => {
      const f = join(dir, "vars.env");
      writeFileSync(f, content);
      return spawnSync(process.execPath, ["--experimental-strip-types", "--no-warnings", new URL("../scripts/check-env.mjs", import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1"), "--file", f], { encoding: "utf8" });
    };
    const bad = run("DATABASE_URL=postgresql://u:TopSecretPw99@postgres.railway.internal/r\nPIN_SALT=tiny\n");
    assert.equal(bad.status, 1, bad.stderr);
    assert.match(bad.stdout, /PIN_SALT is INVALID/);
    assert.match(bad.stdout, /CRON_SECRET is MISSING/);
    assert.match(bad.stdout, /DEVICE_KEY_MASTER is MISSING/);
    assert.ok(!bad.stdout.includes("TopSecretPw99") && !bad.stdout.includes("tiny"));
    const good = run(Object.entries(GOOD).map(([k, v]) => `${k}=${v}`).join("\n"));
    assert.equal(good.status, 0, good.stdout + good.stderr);
    assert.match(good.stdout, /^OK: /m);
    const missing = spawnSync(process.execPath, ["--experimental-strip-types", "--no-warnings", new URL("../scripts/check-env.mjs", import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1"), "--file", join(dir, "nope.env")], { encoding: "utf8" });
    assert.equal(missing.status, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("docs and .env.example state the owner-action list", () => {
  const d = read("docs/DEPLOYMENT_AND_ROLLBACK.md");
  for (const needle of ["check-env.mjs", "migrate.mjs --plan", "maintenance window", "unique-indexes-concurrent-001", "CRON_SECRET", "DEVICE_KEY_MASTER", "MIGRATE_LOCK_TIMEOUT_MS"]) assert.ok(d.includes(needle), needle);
  const e = read(".env.example");
  for (const needle of ["check-env.mjs", "MIGRATE_LOCK_TIMEOUT_MS"]) assert.ok(e.includes(needle), needle);
});
