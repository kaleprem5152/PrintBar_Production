// Admin security stream tests (2026-12-05). Unit tests import the real module (src/lib/server/security.ts);
// source checks guard wiring that needs a database/Next runtime to execute.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  isJsonContentType,
  isMutatingMethod,
  checkCrossSite,
  clientIpFromHeaders,
  sessionExpired,
  checkPasswordPolicy,
  generateTempPassword,
  SESSION_IDLE_MINUTES,
  SESSION_ABSOLUTE_HOURS,
} from "../src/lib/server/security.ts";

const src = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");
const H = (o) => ({ get: (k) => o[k.toLowerCase()] ?? null });

test("content type must be exactly application/json (text/plain smuggling rejected)", () => {
  assert.equal(isJsonContentType("application/json"), true);
  assert.equal(isJsonContentType("application/json; charset=utf-8"), true);
  assert.equal(isJsonContentType("APPLICATION/JSON"), true);
  assert.equal(isJsonContentType("text/plain"), false);
  assert.equal(isJsonContentType("text/plain; x=application/json"), false);
  assert.equal(isJsonContentType("application/x-www-form-urlencoded"), false);
  assert.equal(isJsonContentType("multipart/form-data; boundary=application/json"), false);
  assert.equal(isJsonContentType(null), false);
  assert.equal(isJsonContentType(""), false);
});

test("checkCrossSite: same-origin passes, cross-site / mismatched / missing origin is blocked", () => {
  const host = "admin.printbar.example";
  assert.equal(checkCrossSite(H({ origin: `https://${host}`, host }), "POST"), null);
  assert.equal(checkCrossSite(H({ origin: `https://${host}`, "x-forwarded-host": host, host: "internal:3000" }), "POST"), null);
  assert.equal(checkCrossSite(H({ "sec-fetch-site": "same-origin" }), "POST"), null);
  assert.ok(checkCrossSite(H({ origin: "https://evil.example", host }), "POST"));
  assert.ok(checkCrossSite(H({ origin: "null", host }), "POST"));
  assert.ok(checkCrossSite(H({ origin: "not a url", host }), "POST"));
  assert.ok(checkCrossSite(H({ "sec-fetch-site": "cross-site", origin: `https://${host}`, host }), "POST"));
  assert.ok(checkCrossSite(H({ "sec-fetch-site": "same-site", host }), "DELETE"));
  assert.ok(checkCrossSite(H({ host }), "POST"), "no Origin and no Sec-Fetch-Site on a mutating request is rejected");
  // safe methods are not checked
  assert.equal(checkCrossSite(H({ origin: "https://evil.example", host }), "GET"), null);
  // explicit allow-list
  assert.equal(checkCrossSite(H({ origin: "https://ops.example", host }), "POST", ["https://ops.example"]), null);
  assert.equal(isMutatingMethod("PATCH"), true);
  assert.equal(isMutatingMethod("get"), false);
});

test("client IP is taken from the trusted end of X-Forwarded-For, not the spoofable start", () => {
  const h = H({ "x-forwarded-for": "6.6.6.6, 203.0.113.9" }); // attacker prepended 6.6.6.6
  assert.equal(clientIpFromHeaders(h, 1), "203.0.113.9");
  assert.equal(clientIpFromHeaders(h, 2), "6.6.6.6");
  assert.equal(clientIpFromHeaders(h, 9), "6.6.6.6", "hops larger than the chain clamps to the first entry");
  assert.equal(clientIpFromHeaders(H({ "x-forwarded-for": "198.51.100.1" }), 1), "198.51.100.1");
  assert.equal(clientIpFromHeaders(H({ "x-real-ip": "192.0.2.5" }), 1), "192.0.2.5");
  assert.equal(clientIpFromHeaders(H({}), 1), null);
});

test("sessions expire on 7 days idle and on 30 days absolute lifetime", () => {
  assert.equal(SESSION_IDLE_MINUTES, 7 * 24 * 60);
  assert.equal(SESSION_ABSOLUTE_HOURS, 30 * 24);
  const now = Date.now();
  const min = 60_000;
  const live = { lastSeenAt: new Date(now - 5 * min), expiresAt: new Date(now + 60 * min) };
  assert.equal(sessionExpired(live, now), false);
  assert.equal(sessionExpired({ ...live, lastSeenAt: new Date(now - 6 * 24 * 60 * min) }, now), false, "a few days away");
  assert.equal(sessionExpired({ ...live, lastSeenAt: new Date(now - (7 * 24 * 60 + 1) * min) }, now), true, "idle");
  assert.equal(sessionExpired({ lastSeenAt: new Date(now), expiresAt: new Date(now - 1) }, now), true, "absolute");
});

test("password policy rejects weak passwords and accepts strong ones", () => {
  assert.ok(checkPasswordPolicy("Short1!a"));
  assert.ok(checkPasswordPolicy("alllowercase1234!"));
  assert.ok(checkPasswordPolicy("NoDigitsHere!!ab"));
  assert.ok(checkPasswordPolicy("NoSymbols12345Ab"));
  assert.ok(checkPasswordPolicy("PrintBar@2026xyz1"), "published legacy password family");
  assert.ok(checkPasswordPolicy("Passw0rd!Passw0rd"));
  assert.ok(checkPasswordPolicy("Aaaaaa1!bcdefgh"), "4+ repeats");
  assert.ok(checkPasswordPolicy("Zq7#maintenanceZq", { username: "maintenance" }), "contains username");
  assert.ok(checkPasswordPolicy("Xk9!river-opslead", { email: "opslead@printbar.in" }), "contains email name");
  assert.ok(checkPasswordPolicy("A1!" + "a".repeat(200)));
  assert.equal(checkPasswordPolicy("tR7!vWq2#kLm9x"), null);
});

test("generated temporary passwords are unique and always satisfy the policy", () => {
  const seen = new Set();
  for (let i = 0; i < 200; i++) {
    const pw = generateTempPassword();
    assert.equal(checkPasswordPolicy(pw), null, pw);
    assert.ok(pw.length >= 16);
    seen.add(pw);
  }
  assert.equal(seen.size, 200);
});

test("login route: CSRF + JSON-only + DB per-IP limit + uniform errors + rotation, no default password", () => {
  const login = src("src/app/api/auth/login/route.ts");
  assert.match(login, /checkCrossSite\(/);
  assert.match(login, /isJsonContentType\(/);
  assert.match(login, /status: 415/);
  assert.match(login, /auth\.login_failed/);
  assert.match(login, /LOGIN_IP_MAX_FAILURES/);
  assert.match(login, /fail\(GENERIC_FAIL, 429/);
  assert.match(login, /revokeSessionByToken\(/, "session rotation");
  // one message for every failure; no separate 'locked' text that reveals the account exists
  assert.doesNotMatch(login, /temporarily locked/i);
  assert.doesNotMatch(login, /fail\("Invalid email or password"\)/);
  // the password is never trimmed (it must match what change-password stored) and never logged
  assert.doesNotMatch(login, /password[^;\n]*\.trim\(\)/);
  assert.doesNotMatch(login, /details:[^\n]*\bpassword\b/i);
  // rehash uses the password the user just proved, never a literal
  assert.match(login, /hashPassword\(password\)/);
});

test("all three logout routes share one handler that revokes the DB session and audits it", () => {
  for (const f of ["src/app/api/auth/logout/route.ts", "src/app/api/admin/logout/route.ts", "src/app/api/admin/me/route.ts"]) {
    assert.match(src(f), /logoutResponse\(/, f);
  }
  const helper = src("src/lib/server/admin-auth.ts");
  assert.match(helper, /revokeSessionByToken\(/);
  assert.match(helper, /auth\.logout/);
  assert.match(helper, /checkCrossSite\(/);
});

test("getAuth enforces idle + absolute expiry and does not count polling as activity", () => {
  const auth = src("src/lib/auth.ts");
  assert.match(auth, /sessionExpired\(row\.s\)/);
  assert.match(auth, /x-pb-poll/);
  assert.match(src("src/lib/client.tsx"), /x-pb-poll/);
  assert.doesNotMatch(auth, /localStorage|sessionStorage/);
});

test("route() wrapper: CSRF, strict JSON, forced password change, redacted audit details", () => {
  const api = src("src/lib/api.ts");
  assert.match(api, /checkCrossSite\(req\.headers/);
  assert.match(api, /isJsonContentType\(/);
  assert.match(api, /password_change_required/);
  assert.match(api, /redactSecrets\(details\)/);
  assert.doesNotMatch(api, /includes\("application\/json"\)/);
  assert.match(src("src/lib/server/admin-auth.ts"), /password_change_required/);
});

test("password reset is Super Admin only, server-generated and never audited in clear", () => {
  const users = src("src/app/api/admin/users/route.ts");
  assert.match(users, /generateTempPassword\(\)/);
  assert.match(users, /requireSuperAdmin\(user, "Changing admin accounts"\)/);
  assert.match(users, /requireSuperAdmin\(user, "Creating admins"\)/);
  assert.match(users, /requireSuperAdmin\(user, "Editing role permissions"\)/);
  assert.match(users, /mustChangePassword = true/);
  assert.ok(users.includes("passwordHash: hashPassword(password), mustChangePassword: true"), "new admins are forced to change the temp password");
  assert.ok(src("src/app/api/auth/login/route.ts").includes("sql`${adminUsers.failedLogins} + 1`"), "atomic lockout counter");
  assert.doesNotMatch(users, /audit\([^)]*temporaryPassword/);
  assert.match(src("src/app/api/admin/profile/route.ts"), /checkPasswordPolicy\(/);
});

test("revoke-all-sessions action exists and is Super Admin only", () => {
  const s = src("src/app/api/admin/sessions/route.ts");
  assert.match(s, /scope === "all"/);
  assert.match(s, /requireSuperAdmin\(/);
  assert.match(s, /session\.revoke_all/);
});

test("demo load/clear are blocked in production", () => {
  const demo = src("src/app/api/admin/demo/route.ts");
  assert.match(demo, /if \(isProduction\(\)\)/);
  assert.match(demo, /throw new ApiError\(403/);
  assert.match(demo, /requireSuperAdmin\(/);
});

test("no code path in the admin/auth stream writes a default or literal password hash", () => {
  for (const f of ["src/lib/seed.ts", "src/app/api/auth/login/route.ts", "src/app/api/admin/users/route.ts", "src/app/api/admin/profile/route.ts"]) {
    const t = src(f);
    assert.doesNotMatch(t, /passwordHash:\s*hashPassword\(\s*["'`]/, `${f}: a literal is hashed into passwordHash`);
    assert.doesNotMatch(t, /passwordHash\s*=\s*hashPassword\(\s*["'`]/, f);
  }
  assert.doesNotMatch(src("src/lib/seed.ts"), /set\(\{[^}]*passwordHash/, "seed never overwrites an existing password");
});

test("admin refill and printer refill write the device row the agent adopts, and are audited", () => {
  const refill = src("src/app/api/admin/refill-paper/route.ts");
  assert.match(refill, /\.update\(devices\)/);
  assert.match(refill, /inventory\.paper_refill/);
  const pr = src("src/app/api/admin/printers/[id]/route.ts");
  assert.match(pr, /setDevicePaperLevel\(p\.kioskId/);
  assert.doesNotMatch(pr, /from\(devices\)\.limit\(1\)/);
});

test("admin job retry is disabled until the agent can run it", () => {
  const r = src("src/app/api/admin/jobs/[id]/route.ts");
  assert.match(r, /RETRY_ENABLED = false/);
  assert.match(r, /if \(!RETRY_ENABLED\) throw new ApiError\(409/);
  const agent = src("raspberry-pi-agent/agent.py");
  assert.doesNotMatch(agent, /action == "print_job"/, "if the agent gains print_job, revisit RETRY_ENABLED");
});

test("security headers are configured", () => {
  const c = src("next.config.ts");
  for (const k of [
    "Content-Security-Policy",
    "Content-Security-Policy-Report-Only",
    "Strict-Transport-Security",
    "Permissions-Policy",
    "X-Content-Type-Options",
    "Referrer-Policy",
    "X-Frame-Options",
  ]) {
    assert.ok(c.includes(k), k);
  }
  assert.match(c, /frame-ancestors/);
  assert.match(c, /object-src 'none'/);
});
