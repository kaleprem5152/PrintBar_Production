// Kiosk device identity tests. They import the REAL module
// (src/lib/server/kiosk-identity-core.ts) and run its SQL store on pg-mem.
// Route handlers use "@/" aliases and "server-only", which plain node cannot load, so route
// wiring is covered by source assertions at the bottom (marked as such) -- not by HTTP calls.
import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import {
  EMPTY_BODY_SHA256,
  PAIR_MAX_FAILURES,
  authenticateDeviceCore,
  buildCanonicalMessage,
  buildCanonicalMessageV2,
  buildCanonicalMessageV3,
  canonicalQuery,
  signRequestV3,
  createPairingCode,
  createSqlStore,
  deriveDeviceSecret,
  hashPairingCode,
  hmacHex,
  mintEnterToken,
  redeemEnterToken,
  redeemPairingCode,
  revokeDevice,
  rotateDevice,
  signRequestV2,
  validateKioskSessionValue,
  KIOSK_SESSION_TTL_MS,
} from "../src/lib/server/kiosk-identity-core.ts";

const require = createRequire(import.meta.url);
const { newDb } = require("pg-mem");
const root = new URL("../", import.meta.url);
const read = (p) => readFileSync(new URL(p, root), "utf8");

const MASTER = "test-master-key-at-least-32-bytes-long-xyz";
const LEGACY = "legacy-global-secret-for-tests-0123456789";

async function freshDb() {
  const mem = newDb();
  mem.public.none(`
    CREATE TABLE devices (id text PRIMARY KEY, name text NOT NULL, location text NOT NULL,
      secret_hash text NOT NULL, is_active boolean NOT NULL DEFAULT true);
    CREATE TABLE device_nonces (nonce text PRIMARY KEY, device_id text NOT NULL, created_at timestamp NOT NULL DEFAULT now());
    CREATE TABLE audit_logs (id serial PRIMARY KEY, user_name text, action text NOT NULL, entity text, entity_id text,
      details jsonb, ip text, created_at timestamptz NOT NULL DEFAULT now());
  `);
  // The real additive migration, statement by statement (pg-mem has no multi-statement + IF NOT EXISTS guarantees).
  const sqlText = read("drizzle/manual/kiosk-001-device-identity.sql")
    .split("\n").filter((l) => !l.trim().startsWith("--")).join("\n");
  for (const stmt of sqlText.split(";").map((s) => s.trim()).filter(Boolean)) mem.public.none(stmt);
  const { Pool } = mem.adapters.createPg();
  const pool = new Pool();
  const q = (t, p) => pool.query(t, p);
  return { store: createSqlStore(q), q };
}

const auditActions = async (q) => (await q("SELECT action, details FROM audit_logs ORDER BY id")).rows;

async function pairedDevice(store, deviceId = "PB-K01") {
  const { code } = await createPairingCode(store, { deviceId, name: "Kiosk 1", location: "SGU", createdBy: "admin@x" });
  const r = await redeemPairingCode(store, { code, ip: "10.0.0.5", master: MASTER });
  assert.equal(r.ok, true);
  return r;
}

function req(secret, deviceId, { method = "POST", path = "/api/device/session", body = "{}", nonce, ts, version = "2", sigDeviceId } = {}) {
  const n = nonce ?? `n${Math.random().toString(36).slice(2)}${Date.now()}abcdefgh`;
  const t = ts ?? String(Math.floor(Date.now() / 1000));
  const bodyBuf = Buffer.from(body);
  const sig = version === "2"
    ? signRequestV2(secret, method, path, t, n, bodyBuf, sigDeviceId ?? deviceId)
    : hmacHex(secret, buildCanonicalMessage(method, path, t, n, bodyBuf.length ? (await_sha(bodyBuf)) : EMPTY_BODY_SHA256));
  return { method, pathname: path, deviceId, signature: sig, timestamp: t, nonce: n, authVersion: version, bodySha256: bodyBuf.length ? await_sha(bodyBuf) : EMPTY_BODY_SHA256 };
}
function await_sha(buf) {
  return require("node:crypto").createHash("sha256").update(buf).digest("hex");
}
const OPTS = { master: MASTER, legacySecret: LEGACY, allowLegacy: false, production: true };

/* ───────────── cross-language signature vectors ───────────── */

const VEC = {
  secret: "vector-secret-xyz", deviceId: "PB-K01", ts: "1762700000", nonce: "nonce1234567890abcdef", body: '{"a":1}',
  // Produced by raspberry-pi-agent/auth.py (sign_headers), asserted here against the TypeScript implementation.
  v2Query: ["POST", "/api/device/session?x=1/", "5a7850014f82c79c8fe3f16c965badd6d1f922293cfedd9d8cd3fd371a752bc5"],
  v2Root: ["GET", "/", "c679537d0bd5dcec36404f4cce343fd10ec1ed33f0511d53fd18a61e33f66101"],
  v1Slashes: ["post", "//api//device//jobs/", "f26cbc7550200e79ec7225693d161621bc962af878bd44f0db703596e68cdd5a"],
};

test("fixed vectors from auth.py match the TypeScript signer (v2 with query, v2 root path, v1 slashes)", () => {
  const sha = await_sha(Buffer.from(VEC.body));
  assert.equal(signRequestV2(VEC.secret, VEC.v2Query[0], VEC.v2Query[1], VEC.ts, VEC.nonce, Buffer.from(VEC.body), VEC.deviceId), VEC.v2Query[2]);
  assert.equal(signRequestV2(VEC.secret, VEC.v2Root[0], VEC.v2Root[1], VEC.ts, VEC.nonce, Buffer.alloc(0), VEC.deviceId), VEC.v2Root[2]);
  assert.equal(hmacHex(VEC.secret, buildCanonicalMessage(VEC.v1Slashes[0], VEC.v1Slashes[1], VEC.ts, VEC.nonce, sha)), VEC.v1Slashes[2]);
  assert.equal(buildCanonicalMessageV2("GET", "/", "1", "n", "AB", "D1"), "GET:/:1:n:ab:D1");
});

// v3 fixed vectors. Produced by raspberry-pi-agent/auth.py (build_canonical_message_v3 / sign_headers);
// raspberry-pi-agent/tests/test_auth.py asserts the SAME table. [method, path-or-url, canonical query, HMAC signature]
const SHA_A1 = "015abd7f5cc57a2dd94b7590f04ad8084273905ee33ec5cebeae62276a97f862"; // sha256('{"a":1}')
const V3_VECTORS = [
  ["POST", "/api/device/jobs/PB-2026-00042?action=complete", "action=complete", "b6f2046dbd3ca6f068d81b5257289a311eda1d413d5c3646e238421d8dfa9b38"],
  ["POST", "/api/device/jobs/PB-2026-00042?action=fail", "action=fail", "c9d864c827db7021b2803bf2e31c24fc1a5ee9fab76dbf03c670ac1309464f59"],
  ["POST", "/api/device/jobs/PB-2026-00042", "", "e467319c57591917e557c67e15af47b6c5b6f2c38a8d76bcd115bfc727005362"],
  ["POST", "/api/device/jobs/PB-2026-00042?", "", "e467319c57591917e557c67e15af47b6c5b6f2c38a8d76bcd115bfc727005362"],
  ["GET", "/api/agent/commands?kioskId=PB-K01&b=2&a=1", "a=1&b=2&kioskId=PB-K01", "b82a55abefebb2f6c2b912a8bb213291c3000ac32d67d5e290dd99796d997c2a"],
  ["GET", "/api/agent/commands?a=1&kioskId=PB-K01&b=2", "a=1&b=2&kioskId=PB-K01", "b82a55abefebb2f6c2b912a8bb213291c3000ac32d67d5e290dd99796d997c2a"],
  ["GET", "/api/agent/commands?q=a%20b+c%2Fd%7e%C3%A9&z&=x&&a=%zz&a=%41", "a=%25zz&a=A&q=a%20b%20c%2Fd~%C3%A9&z=", "0bec119bcde4518bc5d7320eda569940df63acf7d05f652da6956ba024d1e7d8"],
  ["POST", "https://pb.example.com/api/device/jobs/X/?action=reconcile#frag", "action=reconcile", "bfa96aa28a1cd2312770b3a07e2a30db86bd9abaad5b83764759ff9657506483"],
];

test("v3 fixed vectors from auth.py: canonical query, message and signature equal byte for byte", () => {
  for (const [m, p, cq, sig] of V3_VECTORS) {
    const q = p.split("#")[0].includes("?") ? p.split("#")[0].slice(p.indexOf("?") + 1) : "";
    assert.equal(canonicalQuery(q), cq, `query of ${p}`);
    assert.equal(buildCanonicalMessageV3(m, p, VEC.ts, VEC.nonce, SHA_A1, VEC.deviceId).endsWith(`:${cq}`), true);
    assert.equal(signRequestV3(VEC.secret, m, p, VEC.ts, VEC.nonce, Buffer.from(VEC.body), VEC.deviceId), sig, `${m} ${p}`);
  }
  assert.equal(
    buildCanonicalMessageV3("post", "/a//b/?b=2&a=1", "1", "n", "AB", "D1"),
    "v3:POST:/a/b:1:n:ab:D1:a=1&b=2",
  );
  assert.equal(canonicalQuery(""), "");
  assert.equal(canonicalQuery("?&&=x&"), "");
});

test("v3: the signature for ?action=complete is different from ?action=fail and a v2 signature never equals a v3 one", () => {
  const sigs = V3_VECTORS.slice(0, 3).map((v) => v[3]);
  assert.equal(new Set(sigs).size, 3);
  const v2 = signRequestV2(VEC.secret, "POST", "/api/device/jobs/PB-2026-00042?action=complete", VEC.ts, VEC.nonce, Buffer.from(VEC.body), VEC.deviceId);
  assert.notEqual(v2, V3_VECTORS[0][3]);
});

test("live cross-language: Python auth.sign_headers == TypeScript for random inputs (skips if python missing)", (t) => {
  const py = ["python", "python3"].find((c) => spawnSync(c, ["--version"]).status === 0);
  if (!py) return t.skip("python not available");
  const agentDir = new URL("raspberry-pi-agent", root).pathname.replace(/^\/([A-Za-z]:)/, "$1");
  const cases = [
    ["s3cret/with+chars=", "PB-K02", "POST", "/api/device/jobs/PB-2026-00042/?action=complete", "1762700001", "abcdefghijklmnop12345", '{"pages":10}'],
    ["another", "dev_3", "GET", "/api/device/jobs", "1762700002", "ZZZZZZZZZZZZZZZZ", ""],
    ["k", "PB-K01", "post", "/", "1762700003", "n-n-n-n-n-n-n-n-n", "x"],
  ];
  const script = `
import sys, json
sys.path.insert(0, ${JSON.stringify(agentDir)})
import auth
out = []
for secret, dev, m, p, ts, nonce, body in json.loads(sys.argv[1]):
    out.append([auth.sign_headers(secret, dev, body.encode(), m, p, version="2", ts=ts, nonce=nonce)["X-Signature"],
                auth.sign_headers(secret, dev, body.encode(), m, p, version="1", ts=ts, nonce=nonce)["X-Signature"]])
print(json.dumps(out))`;
  const r = spawnSync(py, ["-c", script, JSON.stringify(cases)], { encoding: "utf8", env: { ...process.env, LOCAL_DATA_DIR: require("node:os").tmpdir() } });
  assert.equal(r.status, 0, r.stderr);
  const got = JSON.parse(r.stdout);
  cases.forEach(([secret, dev, m, p, ts, nonce, body], i) => {
    const buf = Buffer.from(body);
    const sha = buf.length ? await_sha(buf) : EMPTY_BODY_SHA256;
    assert.equal(got[i][0], signRequestV2(secret, m, p, ts, nonce, buf, dev), `v2 case ${i}`);
    assert.equal(got[i][1], hmacHex(secret, buildCanonicalMessage(m, p, ts, nonce, sha)), `v1 case ${i}`);
  });
});

/* ───────────── pairing ───────────── */

test("pairing: code is stored hashed, single use, secret returned once and verifies", async () => {
  const { store, q } = await freshDb();
  const { code } = await createPairingCode(store, { deviceId: "PB-K01", name: "K1", location: "SGU", createdBy: "admin" });
  const rows = (await q("SELECT code_hash FROM device_pairing_codes")).rows;
  assert.equal(rows.length, 1);
  assert.notEqual(rows[0].code_hash, code);
  assert.equal(rows[0].code_hash, hashPairingCode(code));
  const lower = code.toLowerCase().replace(/-/g, " "); // tolerant input
  const r = await redeemPairingCode(store, { code: lower, ip: "1.1.1.1", master: MASTER });
  assert.equal(r.ok, true);
  assert.equal(r.deviceId, "PB-K01");
  const dev = (await q("SELECT secret_hash, secret_salt, is_active FROM devices WHERE id='PB-K01'")).rows[0];
  assert.equal(dev.is_active, true);
  assert.notEqual(dev.secret_hash, r.secret, "DB must not hold the secret itself");
  assert.equal(dev.secret_hash, require("node:crypto").createHash("sha256").update(r.secret).digest("hex"));
  assert.equal(r.secret, deriveDeviceSecret(MASTER, "PB-K01", dev.secret_salt));
  const acts = (await auditActions(q)).map((a) => a.action);
  assert.deepEqual(acts, ["kiosk.pairing.created", "kiosk.pairing.used"]);
});

test("pairing: wrong code, reused code and expired code are all rejected generically and audited with the real reason", async () => {
  const { store, q } = await freshDb();
  const { code } = await createPairingCode(store, { deviceId: "PB-K01", name: "K1", location: "L", createdBy: "a" });
  const wrong = await redeemPairingCode(store, { code: "AAAA-BBBB-CCCC", ip: "9.9.9.9", master: MASTER });
  assert.deepEqual([wrong.ok, wrong.status], [false, 403]);
  assert.equal((await redeemPairingCode(store, { code, ip: "1.1.1.1", master: MASTER })).ok, true);
  const reused = await redeemPairingCode(store, { code, ip: "1.1.1.1", master: MASTER });
  assert.deepEqual([reused.ok, reused.status, reused.error], [false, 403, wrong.error], "same generic message");
  const old = new Date(Date.now() - 3600_000);
  const { code: c2 } = await createPairingCode(store, { deviceId: "PB-K02", name: "K2", location: "L", createdBy: "a", now: old });
  const expired = await redeemPairingCode(store, { code: c2, ip: "1.1.1.1", master: MASTER });
  assert.deepEqual([expired.ok, expired.status], [false, 403]);
  const reasons = (await auditActions(q)).filter((a) => a.action === "kiosk.pair.failed").map((a) => a.details.reason);
  assert.deepEqual(reasons, ["unknown", "used", "expired"]);
});

test("pairing: concurrent redemption of one code succeeds exactly once (atomic UPDATE ... RETURNING)", async () => {
  const { store } = await freshDb();
  const { code } = await createPairingCode(store, { deviceId: "PB-K01", name: "K1", location: "L", createdBy: "a" });
  const results = await Promise.all(Array.from({ length: 6 }, () => redeemPairingCode(store, { code, ip: "2.2.2.2", master: MASTER })));
  assert.equal(results.filter((r) => r.ok).length, 1);
});

test("pairing: a newly issued code supersedes the previous open one; global failure cap returns 429 even for a valid code", async () => {
  const { store } = await freshDb();
  const { code: first } = await createPairingCode(store, { deviceId: "PB-K01", name: "K1", location: "L", createdBy: "a" });
  const { code: second } = await createPairingCode(store, { deviceId: "PB-K01", name: "K1", location: "L", createdBy: "a" });
  assert.equal((await redeemPairingCode(store, { code: first, ip: "1.1.1.1", master: MASTER })).ok, false);
  for (let i = 0; i < PAIR_MAX_FAILURES; i++) await redeemPairingCode(store, { code: "ZZZZ-ZZZZ-ZZZ" + (i % 9 + 2), ip: `3.3.3.${i}`, master: MASTER });
  const blocked = await redeemPairingCode(store, { code: second, ip: "4.4.4.4", master: MASTER });
  assert.deepEqual([blocked.ok, blocked.status], [false, 429]);
});

test("pairing refuses when DEVICE_KEY_MASTER is not configured", async () => {
  const { store } = await freshDb();
  const { code } = await createPairingCode(store, { deviceId: "PB-K01", name: "K1", location: "L", createdBy: "a" });
  const r = await redeemPairingCode(store, { code, ip: null, master: "" });
  assert.equal(r.ok, false);
  assert.equal(r.status, 503);
});

/* ───────────── per-device request auth ───────────── */

test("auth v2: valid signature accepted; replay of the same nonce rejected", async () => {
  const { store } = await freshDb();
  const { secret } = await pairedDevice(store);
  const a = req(secret, "PB-K01");
  assert.deepEqual((await authenticateDeviceCore(a, store, OPTS)).ok, true);
  const replay = await authenticateDeviceCore(a, store, OPTS);
  assert.equal(replay.ok, false);
  assert.equal(replay.reason, "replay");
});

// v3 request as the server sees it: pathname and search are separate (new URL(req.url)); signed over path+query.
function req3(secret, deviceId, { method = "POST", path = "/api/device/jobs/PB-1", signQuery = "?action=complete", sendQuery, body = "{}", nonce, version = "3" } = {}) {
  const n = nonce ?? `n${Math.random().toString(36).slice(2)}${Date.now()}abcdefgh`;
  const t = String(Math.floor(Date.now() / 1000));
  const buf = Buffer.from(body);
  const sig = version === "3"
    ? signRequestV3(secret, method, path + signQuery, t, n, buf, deviceId)
    : signRequestV2(secret, method, path, t, n, buf, deviceId);
  return { method, pathname: path, search: sendQuery ?? signQuery, deviceId, signature: sig, timestamp: t, nonce: n, authVersion: version, bodySha256: buf.length ? await_sha(buf) : EMPTY_BODY_SHA256 };
}

test("auth v3: valid signature (query covered, param order irrelevant) accepted; replay of the nonce rejected", async () => {
  const { store } = await freshDb();
  const { secret } = await pairedDevice(store);
  const a = req3(secret, "PB-K01", { signQuery: "?b=2&action=complete", sendQuery: "?action=complete&b=2" });
  const ok = await authenticateDeviceCore(a, store, OPTS);
  assert.equal(ok.ok, true);
  assert.equal(ok.mode, "v3");
  const replay = await authenticateDeviceCore(a, store, OPTS);
  assert.equal(replay.ok, false);
  assert.equal(replay.reason, "replay");
  // no query at all, signed without query
  assert.equal((await authenticateDeviceCore(req3(secret, "PB-K01", { signQuery: "" }), store, OPTS)).ok, true);
});

test("auth v3: a signature made for ?action=complete does not verify for ?action=fail (or a stripped/added query)", async () => {
  const { store } = await freshDb();
  const { secret } = await pairedDevice(store);
  for (const sent of ["?action=fail", "", "?action=complete&x=1", "?action=Complete", "?action=complete&action=fail"]) {
    const r = await authenticateDeviceCore(req3(secret, "PB-K01", { signQuery: "?action=complete", sendQuery: sent }), store, OPTS);
    assert.equal(r.ok, false, `sent ${JSON.stringify(sent)}`);
    assert.equal(r.reason, "bad_signature");
  }
  // control, and the failed attempts above did not burn the nonce of a good request
  assert.equal((await authenticateDeviceCore(req3(secret, "PB-K01"), store, OPTS)).ok, true);
});

test("auth v2 vs flag: v2 accepted while allowPathOnly is true/default; with false it is refused 401-style for query-dependent requests only", async () => {
  const { store } = await freshDb();
  const { secret } = await pairedDevice(store);
  const v2q = () => req3(secret, "PB-K01", { version: "2", signQuery: "?action=complete" });
  // default (undefined) and explicit true: still accepted (rollout), mode v2
  assert.equal((await authenticateDeviceCore(v2q(), store, OPTS)).mode, "v2");
  assert.equal((await authenticateDeviceCore(v2q(), store, { ...OPTS, allowPathOnly: true })).ok, true);
  const off = { ...OPTS, allowPathOnly: false };
  // carries a query -> refused with the generic message
  const r1 = await authenticateDeviceCore(v2q(), store, off);
  assert.equal(r1.ok, false);
  assert.equal(r1.reason, "path_only_disabled");
  assert.equal(r1.error, "HMAC signature verification failed.");
  // route declares itself query-dependent even if the query was stripped (attacker removes ?action=)
  const stripped = req3(secret, "PB-K01", { version: "2", signQuery: "", sendQuery: "" });
  assert.equal((await authenticateDeviceCore({ ...stripped, queryDependent: true }, store, off)).reason, "path_only_disabled");
  // route without query dependence and without a query keeps working on v2 (heartbeat, session, ...)
  assert.equal((await authenticateDeviceCore(req3(secret, "PB-K01", { version: "2", path: "/api/device/heartbeat", signQuery: "", sendQuery: "" }), store, off)).ok, true);
  // v3 is unaffected by the flag
  assert.equal((await authenticateDeviceCore({ ...req3(secret, "PB-K01"), queryDependent: true }, store, off)).mode, "v3");
  // the refused v2 request did not consume its nonce (rejected before replay bookkeeping)
  const again = v2q();
  assert.equal((await authenticateDeviceCore(again, store, off)).ok, false);
  assert.equal((await authenticateDeviceCore(again, store, OPTS)).ok, true);
});

test("auth v3: other device's key, tampered body hash and legacy-version fallthrough are rejected", async () => {
  const { store } = await freshDb();
  const k1 = await pairedDevice(store, "PB-K01");
  const k2 = await pairedDevice(store, "PB-K02");
  assert.equal((await authenticateDeviceCore(req3(k2.secret, "PB-K01"), store, OPTS)).reason, "bad_signature");
  const tampered = { ...req3(k1.secret, "PB-K01"), bodySha256: await_sha(Buffer.from("other")) };
  assert.equal((await authenticateDeviceCore(tampered, store, OPTS)).reason, "bad_signature");
  assert.equal((await authenticateDeviceCore({ ...req3(k1.secret, "PB-K01"), authVersion: "4" }, store, OPTS)).reason, "legacy_disabled");
});

test("[source] query-dependent routes declare queryDependent; flag is wired from env, documented and default-on", () => {
  assert.match(read("src/app/api/device/jobs/[orderId]/route.ts"), /export async function POST[\s\S]{0,200}authenticateDevice\(req, \{ queryDependent: true \}\)/);
  assert.match(read("src/app/api/agent/commands/route.ts"), /authenticateAgent\(req, \{ queryDependent: true \}\)/);
  assert.match(read("src/lib/server/kiosk-identity.ts"), /ALLOW_PATH_ONLY_DEVICE_SIGNATURE \?\? ""\)\.trim\(\)\.toLowerCase\(\) !== "false"/);
  assert.match(read("src/lib/server/device-auth.ts"), /allowPathOnly: pathOnlyDeviceSignatureAllowed\(\)/);
  assert.match(read(".env.example"), /^ALLOW_PATH_ONLY_DEVICE_SIGNATURE=true$/m);
});

test("auth v2: wrong secret, other device's secret, tampered deviceId and stale timestamp are rejected", async () => {
  const { store } = await freshDb();
  const k1 = await pairedDevice(store, "PB-K01");
  const k2 = await pairedDevice(store, "PB-K02");
  assert.equal((await authenticateDeviceCore(req("wrong-secret", "PB-K01"), store, OPTS)).reason, "bad_signature");
  assert.equal((await authenticateDeviceCore(req(k2.secret, "PB-K01"), store, OPTS)).reason, "bad_signature");
  // signed for K02 but header claims K01: deviceId is part of the signed message
  assert.equal((await authenticateDeviceCore(req(k1.secret, "PB-K01", { sigDeviceId: "PB-K02" }), store, OPTS)).reason, "bad_signature");
  const stale = String(Math.floor(Date.now() / 1000) - 600);
  assert.equal((await authenticateDeviceCore(req(k1.secret, "PB-K01", { ts: stale }), store, OPTS)).reason, "clock_skew");
  assert.equal((await authenticateDeviceCore(req(k1.secret, "PB-K01"), store, OPTS)).ok, true, "control: valid still passes");
});

test("auth: revoked device is rejected immediately, re-pairing restores it", async () => {
  const { store, q } = await freshDb();
  const { secret } = await pairedDevice(store);
  assert.equal((await authenticateDeviceCore(req(secret, "PB-K01"), store, OPTS)).ok, true);
  assert.equal(await revokeDevice(store, "PB-K01", "admin", "1.1.1.1"), true);
  const after = await authenticateDeviceCore(req(secret, "PB-K01"), store, OPTS);
  assert.equal(after.ok, false);
  assert.equal(after.reason, "revoked");
  assert.ok((await auditActions(q)).some((a) => a.action === "kiosk.device.revoked"));
  assert.equal(await revokeDevice(store, "NOPE-1", "admin", null), false);
  const again = await pairedDevice(store);
  assert.equal((await authenticateDeviceCore(req(again.secret, "PB-K01"), store, OPTS)).ok, true);
});

test("auth: unpaired device (seeded secret_hash 'demo', no salt) cannot use v2; unknown device rejected", async () => {
  const { store, q } = await freshDb();
  await q("INSERT INTO devices (id,name,location,secret_hash,is_active) VALUES ('PB-K09','n','l','demo',true)");
  assert.equal((await authenticateDeviceCore(req(deriveDeviceSecret(MASTER, "PB-K09", "x"), "PB-K09"), store, OPTS)).reason, "no_credential");
  assert.equal((await authenticateDeviceCore(req("s", "PB-K77"), store, OPTS)).reason, "no_credential");
});

test("auth legacy: global secret refused by default; with the flag only for devices that are not yet paired", async () => {
  const { store, q } = await freshDb();
  await q("INSERT INTO devices (id,name,location,secret_hash,is_active) VALUES ('PB-K01','n','l','demo',true)");
  const legacyReq = () => req(LEGACY, "PB-K01", { version: "1" });
  assert.equal((await authenticateDeviceCore(legacyReq(), store, OPTS)).reason, "legacy_disabled");
  const on = { ...OPTS, allowLegacy: true };
  const ok = await authenticateDeviceCore(legacyReq(), store, on);
  assert.deepEqual([ok.ok, ok.mode], [true, "legacy"]);
  assert.equal((await authenticateDeviceCore(req("bad", "PB-K01", { version: "1" }), store, on)).reason, "bad_signature");
  // production: unknown device cannot ride the legacy secret
  assert.equal((await authenticateDeviceCore(req(LEGACY, "PB-K55", { version: "1" }), store, on)).reason, "unknown_device");
  // once paired, the leaked global secret no longer impersonates it
  await q("DELETE FROM devices WHERE id='PB-K01'");
  await pairedDevice(store, "PB-K01");
  assert.equal((await authenticateDeviceCore(legacyReq(), store, on)).reason, "legacy_not_allowed");
});

test("rotate: old credential works until new code is redeemed (zero downtime); invalidateNow cuts it immediately", async () => {
  const { store } = await freshDb();
  const old = await pairedDevice(store);
  const { code } = await rotateDevice(store, { deviceId: "PB-K01", name: "K1", location: "L", actor: "admin", ip: null });
  assert.equal((await authenticateDeviceCore(req(old.secret, "PB-K01"), store, OPTS)).ok, true);
  const fresh = await redeemPairingCode(store, { code, ip: null, master: MASTER });
  assert.equal(fresh.ok, true);
  assert.notEqual(fresh.secret, old.secret);
  assert.equal((await authenticateDeviceCore(req(old.secret, "PB-K01"), store, OPTS)).ok, false);
  assert.equal((await authenticateDeviceCore(req(fresh.secret, "PB-K01"), store, OPTS)).ok, true);
  await rotateDevice(store, { deviceId: "PB-K01", name: "K1", location: "L", actor: "admin", ip: null, invalidateNow: true });
  assert.equal((await authenticateDeviceCore(req(fresh.secret, "PB-K01"), store, OPTS)).ok, false);
});

/* ───────────── kiosk browser session ───────────── */

test("kiosk session: enter token is single-use; cookie validates; garbage and missing cookies do not", async () => {
  const { store } = await freshDb();
  await pairedDevice(store);
  const { token } = await mintEnterToken(store, "PB-K01");
  const first = await redeemEnterToken(store, token, "1.1.1.1");
  assert.equal(first.ok, true);
  assert.equal((await redeemEnterToken(store, token, "1.1.1.1")).ok, false, "token reuse");
  assert.equal((await validateKioskSessionValue(store, first.cookie)).ok, true);
  for (const bad of [undefined, null, "", "x".repeat(40), first.cookie + "a"]) {
    assert.equal((await validateKioskSessionValue(store, bad)).ok, false);
  }
});

test("kiosk session: expired enter token and expired session are rejected; sliding refresh is throttled", async () => {
  const { store, q } = await freshDb();
  await pairedDevice(store);
  const past = new Date(Date.now() - 5 * 60_000);
  const { token } = await mintEnterToken(store, "PB-K01", past);
  assert.equal((await redeemEnterToken(store, token, null)).ok, false);

  const { token: t2 } = await mintEnterToken(store, "PB-K01");
  const s = await redeemEnterToken(store, t2, null);
  const row0 = (await q("SELECT expires_at, last_seen_at FROM kiosk_sessions")).rows[0];
  await validateKioskSessionValue(store, s.cookie, new Date(Date.now() + 60_000));
  const row1 = (await q("SELECT expires_at FROM kiosk_sessions")).rows[0];
  assert.equal(new Date(row1.expires_at).getTime(), new Date(row0.expires_at).getTime(), "no write within 5 min");
  await validateKioskSessionValue(store, s.cookie, new Date(Date.now() + 6 * 3600_000));
  const row2 = (await q("SELECT expires_at FROM kiosk_sessions")).rows[0];
  assert.ok(new Date(row2.expires_at).getTime() > new Date(row0.expires_at).getTime() + 5 * 3600_000, "slid forward");
  assert.equal((await validateKioskSessionValue(store, s.cookie, new Date(Date.now() + KIOSK_SESSION_TTL_MS * 3))).ok, false);
});

test("kiosk session: revoking the device kills its live sessions and unused enter tokens", async () => {
  const { store } = await freshDb();
  await pairedDevice(store);
  const { token } = await mintEnterToken(store, "PB-K01");
  const { token: unused } = await mintEnterToken(store, "PB-K01");
  const s = await redeemEnterToken(store, token, null);
  assert.equal((await validateKioskSessionValue(store, s.cookie)).ok, true);
  await revokeDevice(store, "PB-K01", "admin", null);
  assert.equal((await validateKioskSessionValue(store, s.cookie)).ok, false);
  assert.equal((await redeemEnterToken(store, unused, null)).ok, false);
});

test("kiosk session: enter token for a device revoked after minting cannot start a session", async () => {
  const { store, q } = await freshDb();
  await pairedDevice(store);
  const { token } = await mintEnterToken(store, "PB-K01");
  await q("UPDATE devices SET is_active=false WHERE id='PB-K01'");
  assert.equal((await redeemEnterToken(store, token, null)).ok, false);
});

/* ───────────── route wiring (SOURCE assertions; not executed over HTTP) ───────────── */

function walk(dir) {
  return readdirSync(dir).flatMap((f) => {
    const p = join(dir, f);
    return statSync(p).isDirectory() ? walk(p) : [p];
  });
}

test("[source] every /api/kiosk/* handler requires the kiosk session; proxy gates /kiosk and /api/kiosk", () => {
  const dir = new URL("src/app/api/kiosk", root).pathname.replace(/^\/([A-Za-z]:)/, "$1");
  const routes = walk(dir).filter((f) => /route\.ts$/.test(f));
  assert.ok(routes.length >= 3);
  for (const f of routes) {
    const txt = readFileSync(f, "utf8");
    const handlers = (txt.match(/export async function (GET|POST|PUT|PATCH|DELETE)/g) || []).length;
    const gates = (txt.match(/await requireKioskSession\(\)/g) || []).length;
    assert.ok(handlers > 0 && gates >= handlers, `${f}: ${gates} gates for ${handlers} handlers`);
  }
  const proxy = read("src/proxy.ts");
  assert.match(proxy, /\/api\/kiosk\/:path\*/);
  assert.match(proxy, /"\/kiosk\/:path\*"/);
  assert.match(proxy, /kiosk-unavailable/);
  assert.match(read("src/app/kiosk/page.tsx"), /getKioskSession\(\)[\s\S]*redirect\("\/kiosk-unavailable"\)/);
  assert.match(read("src/app/kiosk/gallery/page.tsx"), /getKioskSession\(\)[\s\S]*redirect\("\/kiosk-unavailable"\)/);
  assert.match(read("src/app/kiosk-unavailable/page.tsx"), /only available on a PrintBar kiosk/);
});

test("[source] cookie is HttpOnly, SameSite=Strict, Secure; verify-pin keeps global cap, wires per-order lockout, records device", () => {
  const enter = read("src/app/kiosk/enter/route.ts");
  assert.match(enter, /HttpOnly/);
  assert.match(enter, /SameSite=Strict/);
  assert.match(enter, /Secure/);
  assert.match(enter, /status: 303/);
  const v = read("src/app/api/kiosk/verify-pin/route.ts");
  assert.match(v, /countRecentPinFailures\(GLOBAL_WINDOW_MS\)/);
  assert.match(v, /MAX_GLOBAL_FAILURES/);
  assert.doesNotMatch(v, /recordWrongPinAtomic/, "wrong PINs must not lock an order (guessable order ids): per-device counting only");
  assert.match(v, /pinMatchesOrder/);
  assert.match(v, /deviceId,/);
  assert.match(v, /outcome: "failed_not_found"/);
  const o = read("src/lib/server/kiosk-orders.ts");
  assert.match(o, /pinAttempts\} \+ 1/);
  assert.match(o, /safeEqual/);
  const sess = read("src/app/api/device/session/route.ts");
  assert.match(sess, /mode !== "v2"/);
});
