// RBAC enumeration (2026-12-05): every route file under src/app/api/admin must enforce a server-side check.
// Fails when someone adds a route (or a new HTTP method) without route(perm, ...) or authorizeAdmin("perm").
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { PERMISSIONS, DEFAULT_ROLE_PERMISSIONS } from "../src/lib/rbac.ts";

const root = fileURLToPath(new URL("..", import.meta.url));
const adminDir = join(root, "src/app/api/admin");

function walk(dir) {
  return readdirSync(dir).flatMap((n) => {
    const p = join(dir, n);
    return statSync(p).isDirectory() ? walk(p) : n === "route.ts" ? [p] : [];
  });
}

/**
 * Explicit exceptions, each with the reason it is safe.
 * `null` permission = any signed-in admin (route() still requires a valid DB session, CSRF and JSON).
 */
const AUTH_ONLY = {
  "session/route.ts:GET": "own dashboard bootstrap data",
  "sessions/route.ts:GET": "own sessions; ?all=1 additionally requires users.manage in the handler",
  "sessions/route.ts:DELETE": "own sessions; user/all scopes require Super Admin in the handler",
  "notifications/route.ts:GET": "per-user inbox",
  "notifications/route.ts:POST": "per-user read state",
  "profile/route.ts:PATCH": "own profile",
  "profile/route.ts:POST": "own password change (requires current password)",
  "push/route.ts:GET": "own push subscription",
  "push/route.ts:POST": "own push subscription",
  "push/route.ts:DELETE": "own push subscription",
  "quick/route.ts:POST": "permission is checked per action inside the handler",
};
/** Plain handlers intentionally reachable without a permission (they only act on / report the caller's own cookie). */
const PLAIN_ALLOW = {
  "logout/route.ts:POST": "ends the caller's own session; CSRF-checked",
  "me/route.ts:GET": "reports whether the caller is signed in",
  "me/route.ts:POST": "legacy logout alias; CSRF-checked",
};

const files = walk(adminDir);

test("route files exist (sanity)", () => {
  assert.ok(files.length >= 25, `found ${files.length}`);
});

for (const file of files) {
  const rel = relative(adminDir, file).split("\\").join("/");
  test(`admin route ${rel} enforces server-side authorization on every method`, () => {
    const text = readFileSync(file, "utf8");
    const handlers = [];
    const constRe = /export const (GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)\s*=\s*route(?:<[^>]*>)?\(\s*(null|"[^"]+"|\[[^\]]*\])/g;
    for (const m of text.matchAll(constRe)) handlers.push({ method: m[1], kind: "route", arg: m[2] });
    const fnRe = /export async function (GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)\b/g;
    for (const m of text.matchAll(fnRe)) {
      const start = m.index;
      const next = text.indexOf("\nexport ", start + 10);
      const body = text.slice(start, next === -1 ? undefined : next);
      const az = body.match(/authorizeAdmin\(\s*("[^"]+"|null)/);
      handlers.push({ method: m[1], kind: "fn", arg: az ? az[1] : undefined });
    }
    // any exported method we failed to recognise is a failure (e.g. `export const POST = somethingElse(...)`)
    const exported = [...text.matchAll(/export (?:const|async function|function) (GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)\b/g)].map((m) => m[1]);
    assert.deepEqual([...new Set(handlers.map((h) => h.method))].sort(), [...new Set(exported)].sort(), `${rel}: unrecognised handler shape`);
    assert.ok(exported.length > 0, `${rel}: no HTTP handler exported`);

    for (const h of handlers) {
      const key = `${rel}:${h.method}`;
      if (h.kind === "fn" && h.arg === undefined) {
        assert.ok(PLAIN_ALLOW[key], `${key}: plain handler without authorizeAdmin("<permission>") - add one or allow-list it with a reason`);
        continue;
      }
      if (h.arg === "null") {
        assert.ok(AUTH_ONLY[key] || PLAIN_ALLOW[key], `${key}: no permission required - add a permission or allow-list it with a reason`);
        continue;
      }
      const perms = [...h.arg.matchAll(/"([^"]+)"/g)].map((m) => m[1]);
      assert.ok(perms.length > 0, key);
      for (const p of perms) assert.ok(p in PERMISSIONS, `${key}: unknown permission "${p}"`);
    }
  });
}

test("allow-list entries still exist (no stale exceptions)", () => {
  const rels = new Set(files.map((f) => relative(adminDir, f).split("\\").join("/")));
  for (const k of [...Object.keys(AUTH_ONLY), ...Object.keys(PLAIN_ALLOW)]) {
    assert.ok(rels.has(k.split(":")[0]), `stale allow-list entry ${k}`);
  }
});

test("default roles: Finance cannot control hardware; Maintenance cannot touch money or users; Ops cannot refund or manage users", () => {
  const has = (r, p) => DEFAULT_ROLE_PERMISSIONS[r].includes(p);
  assert.equal(has("finance_admin", "printers.control"), false);
  assert.equal(has("finance_admin", "kiosks.control"), false);
  for (const p of ["refunds.manage", "pricing.manage", "payments.view", "users.manage", "settings.manage", "reports.export"]) {
    assert.equal(has("maintenance", p), false, `maintenance must not have ${p}`);
  }
  for (const p of ["refunds.manage", "pricing.manage", "users.manage", "settings.manage"]) {
    assert.equal(has("ops_admin", p), false, `ops must not have ${p}`);
  }
  assert.equal(has("super_admin", "users.manage"), true);
  for (const r of ["ops_admin", "finance_admin", "maintenance"]) assert.equal(has(r, "users.manage"), false);
});

test("admin/demo is gated and unavailable in production (both actions)", () => {
  const t = readFileSync(join(adminDir, "demo/route.ts"), "utf8");
  assert.match(t, /route\("users\.manage"/);
  assert.match(t, /if \(isProduction\(\)\)/);
});
