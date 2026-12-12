/**
 * Kiosk / device identity core: per-device HMAC auth, pairing codes, one-time
 * enter tokens and kiosk browser sessions.
 *
 * Deliberately dependency-free (node:crypto only, no relative imports, no
 * framework/DB imports) so tests import this exact module (tests/kiosk_*.test.js)
 * with an injected store (pg-mem in tests, `pg` pool in production, see
 * kiosk-identity.ts). No enums / parameter properties: Node strip-types must run it.
 *
 * KEY DESIGN (read this): an HMAC can only be verified with the key itself, so a
 * one-way hash of the secret cannot be the verifier. Per-device secrets are therefore
 * DERIVED:  secret = base64url(HMAC-SHA256(DEVICE_KEY_MASTER, "pbdev1:" + deviceId + ":" + salt))
 * The DB stores only the random per-issuance `salt` and `secret_hash = sha256(secret)`
 * (fingerprint). A database dump alone cannot forge a signature. A leak of
 * DEVICE_KEY_MASTER exposes every device (single server-side secret, never on a Pi).
 * Rotate = new salt. Revoke = is_active=false / revoked_at.
 */
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";

export const EMPTY_BODY_SHA256 = createHash("sha256").update("").digest("hex");
export const MAX_CLOCK_SKEW_SECONDS = 120;
export const PAIRING_CODE_TTL_MS = 15 * 60_000;
export const ENTER_TOKEN_TTL_MS = 60_000;
export const KIOSK_SESSION_TTL_MS = 12 * 3600_000;
export const KIOSK_SESSION_ABSOLUTE_MS = 7 * 24 * 3600_000;
export const KIOSK_SESSION_REFRESH_AFTER_MS = 5 * 60_000;
export const PAIR_FAILURE_WINDOW_MS = 15 * 60_000;
export const PAIR_MAX_FAILURES = 10;
export const KIOSK_COOKIE = "pb_kiosk";

/* ── hashing / encoding helpers ─────────────────────────────────────────── */

export function sha256Hex(v: string | Buffer): string {
  return createHash("sha256").update(v).digest("hex");
}

export function hmacHex(key: string, msg: string): string {
  return createHmac("sha256", key).update(msg).digest("hex");
}

/** Constant-time string comparison (length difference is not secret here). */
export function safeEqual(a: string, b: string): boolean {
  const x = Buffer.from(a, "utf8");
  const y = Buffer.from(b, "utf8");
  return x.length === y.length && timingSafeEqual(x, y);
}

export function newToken(bytes = 32): string {
  return randomBytes(bytes).toString("base64url");
}

/** Token / cookie values are stored hashed with a domain prefix. */
export function hashToken(kind: string, token: string): string {
  return sha256Hex(`pb:${kind}:${token}`);
}

/* ── canonical request (v1 = legacy, v2 = includes deviceId) ────────────── */

export function normalizeCanonicalPath(urlOrPath: string): string {
  try {
    let pathname = urlOrPath;
    if (urlOrPath.startsWith("http://") || urlOrPath.startsWith("https://")) {
      pathname = new URL(urlOrPath).pathname;
    } else {
      pathname = urlOrPath.split("?")[0].split("#")[0];
    }
    pathname = pathname.replace(/\/+/g, "/").replace(/\/$/, "");
    return pathname.startsWith("/") ? pathname : "/" + pathname;
  } catch {
    return urlOrPath;
  }
}

/** v1: METHOD:PATH:TIMESTAMP:NONCE:BODY_SHA256 (unchanged, legacy global secret only). */
export function buildCanonicalMessage(method: string, pathname: string, timestamp: string, nonce: string, bodySha256: string): string {
  return `${method.trim().toUpperCase()}:${normalizeCanonicalPath(pathname)}:${timestamp}:${nonce}:${bodySha256.trim().toLowerCase()}`;
}

/** v2: METHOD:PATH:TIMESTAMP:NONCE:BODY_SHA256:DEVICE_ID (deviceId is signed). */
export function buildCanonicalMessageV2(method: string, pathname: string, timestamp: string, nonce: string, bodySha256: string, deviceId: string): string {
  return `${buildCanonicalMessage(method, pathname, timestamp, nonce, bodySha256)}:${deviceId}`;
}

export function signRequestV2(secret: string, method: string, pathname: string, timestamp: string, nonce: string, bodyBytes: Buffer | string, deviceId: string): string {
  const body = typeof bodyBytes === "string" ? Buffer.from(bodyBytes) : bodyBytes;
  const bodySha = body.length ? sha256Hex(body) : EMPTY_BODY_SHA256;
  return hmacHex(secret, buildCanonicalMessageV2(method, pathname, timestamp, nonce, bodySha, deviceId));
}

/* ── v3: v2 + the canonical query string (header `X-Auth-Version: 3`) ───────
 * Why: POST /api/device/jobs/<id>?action=complete|fail|... selects the operation by the query, and
 * v1/v2 never signed it. Spec (must match raspberry-pi-agent/auth.py byte for byte):
 *   message = "v3:" + METHOD + ":" + PATH + ":" + TS + ":" + NONCE + ":" + BODY_SHA256 + ":" + DEVICE_ID + ":" + CANONICAL_QUERY
 *   PATH, METHOD, BODY_SHA256 normalised exactly as in v1/v2.
 *   CANONICAL_QUERY (byte level, no charset guessing):
 *     1. raw query = text after the first "?" and before the first "#" (a full URL or a bare path+query both work)
 *     2. split on "&"; skip empty segments; split each at the FIRST "=" (no "=" -> empty value)
 *     3. "+" -> space, then %XX -> byte (invalid/short %-sequences stay literal); keys/values are byte strings
 *     4. drop pairs whose KEY is empty (empty VALUES are kept: "a=" and "a" both become "a=")
 *     5. sort by key bytes, then value bytes (unsigned bytewise); duplicates are kept
 *     6. re-encode: A-Z a-z 0-9 - . _ ~ literal, every other byte %XX (uppercase hex); join "k=v" with "&"
 *   The "v3:" prefix keeps a v3 message from ever equalling a v1/v2 message (those start with an upper-case method).
 */
const hexVal = (c: number): number => (c >= 48 && c <= 57 ? c - 48 : c >= 65 && c <= 70 ? c - 55 : c >= 97 && c <= 102 ? c - 87 : -1);

function decodeQueryBytes(s: string): Buffer {
  const src = Buffer.from(s, "utf8");
  const out: number[] = [];
  for (let i = 0; i < src.length; i++) {
    const c = src[i];
    if (c === 0x2b) out.push(0x20);
    else if (c === 0x25 && i + 2 < src.length && hexVal(src[i + 1]) >= 0 && hexVal(src[i + 2]) >= 0) {
      out.push(hexVal(src[i + 1]) * 16 + hexVal(src[i + 2]));
      i += 2;
    } else out.push(c);
  }
  return Buffer.from(out);
}

function encodeQueryBytes(b: Buffer): string {
  let s = "";
  for (const c of b) {
    const unreserved = (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 0x2d || c === 0x2e || c === 0x5f || c === 0x7e;
    s += unreserved ? String.fromCharCode(c) : "%" + c.toString(16).toUpperCase().padStart(2, "0");
  }
  return s;
}

/** Extracts the raw query (without "?" and fragment) from a URL or path-with-query; "" if none. */
export function rawQueryOf(urlOrPath: string): string {
  const noFragment = urlOrPath.split("#")[0];
  const i = noFragment.indexOf("?");
  return i < 0 ? "" : noFragment.slice(i + 1);
}

export function canonicalQuery(rawQuery: string): string {
  const q = rawQuery.startsWith("?") ? rawQuery.slice(1) : rawQuery;
  const pairs: Array<[Buffer, Buffer]> = [];
  for (const seg of q.split("&")) {
    if (!seg) continue;
    const eq = seg.indexOf("=");
    const k = decodeQueryBytes(eq < 0 ? seg : seg.slice(0, eq));
    const v = decodeQueryBytes(eq < 0 ? "" : seg.slice(eq + 1));
    if (k.length === 0) continue;
    pairs.push([k, v]);
  }
  pairs.sort((a, b) => Buffer.compare(a[0], b[0]) || Buffer.compare(a[1], b[1]));
  return pairs.map(([k, v]) => `${encodeQueryBytes(k)}=${encodeQueryBytes(v)}`).join("&");
}

/** pathWithQuery: "/api/x?action=complete" (or a full URL). The query is taken from it. */
export function buildCanonicalMessageV3(method: string, pathWithQuery: string, timestamp: string, nonce: string, bodySha256: string, deviceId: string): string {
  return `v3:${buildCanonicalMessageV2(method, pathWithQuery, timestamp, nonce, bodySha256, deviceId)}:${canonicalQuery(rawQueryOf(pathWithQuery))}`;
}

export function signRequestV3(secret: string, method: string, pathWithQuery: string, timestamp: string, nonce: string, bodyBytes: Buffer | string, deviceId: string): string {
  const body = typeof bodyBytes === "string" ? Buffer.from(bodyBytes) : bodyBytes;
  const bodySha = body.length ? sha256Hex(body) : EMPTY_BODY_SHA256;
  return hmacHex(secret, buildCanonicalMessageV3(method, pathWithQuery, timestamp, nonce, bodySha, deviceId));
}

/* ── per-device derived secret ──────────────────────────────────────────── */

export function newSalt(): string {
  return randomBytes(16).toString("hex");
}

export function deriveDeviceSecret(master: string, deviceId: string, salt: string): string {
  return createHmac("sha256", master).update(`pbdev1:${deviceId}:${salt}`).digest("base64url");
}

export function secretFingerprint(secret: string): string {
  return sha256Hex(secret);
}

export const DEVICE_ID_RE = /^[A-Za-z0-9_-]{3,32}$/;
const NONCE_RE = /^[A-Za-z0-9_-]{16,64}$/;

/* ── store interface (implemented by createSqlStore + test doubles) ─────── */

export type DeviceRecord = {
  id: string;
  isActive: boolean;
  revokedAt: Date | null;
  secretHash: string | null;
  secretSalt: string | null;
};

export type SqlExec = (text: string, params?: unknown[]) => Promise<{ rows: Record<string, unknown>[] }>;

export type IdentityStore = {
  getDevice(id: string): Promise<DeviceRecord | null>;
  consumeNonce(nonce: string, deviceId: string): Promise<boolean>;
  insertPairingCode(r: { codeHash: string; deviceId: string; name: string; location: string; createdBy: string; expiresAt: Date }): Promise<void>;
  supersedeOpenCodes(deviceId: string, now: Date): Promise<void>;
  consumePairingCode(codeHash: string, now: Date, ip: string): Promise<{ deviceId: string; name: string; location: string } | null>;
  classifyPairingCode(codeHash: string, now: Date): Promise<"unknown" | "used" | "expired" | "open">;
  countPairFailures(since: Date): Promise<number>;
  activateDevice(r: { deviceId: string; name: string; location: string; salt: string; secretHash: string; now: Date }): Promise<void>;
  ensureUnpairedDevice(r: { deviceId: string; name: string; location: string }): Promise<void>;
  setDeviceRevoked(deviceId: string, revoked: boolean, now: Date): Promise<boolean>;
  clearCredential(deviceId: string): Promise<void>;
  revokeDeviceSessions(deviceId: string, now: Date): Promise<number>;
  insertEnterToken(r: { tokenHash: string; deviceId: string; expiresAt: Date }): Promise<void>;
  consumeEnterToken(tokenHash: string, now: Date): Promise<{ deviceId: string } | null>;
  insertSession(r: { sessionHash: string; deviceId: string; expiresAt: Date; absoluteExpiresAt: Date; now: Date }): Promise<void>;
  getSession(sessionHash: string): Promise<{
    deviceId: string;
    expiresAt: Date;
    absoluteExpiresAt: Date;
    lastSeenAt: Date;
    revokedAt: Date | null;
    deviceActive: boolean;
    deviceRevokedAt: Date | null;
  } | null>;
  touchSession(sessionHash: string, expiresAt: Date, now: Date): Promise<void>;
  audit(action: string, deviceId: string | null, details: Record<string, unknown>, ip: string | null, actor?: string): Promise<void>;
};

/* ── device request authentication ──────────────────────────────────────── */

export type AuthOptions = {
  master: string;
  legacySecret: string;
  allowLegacy: boolean;
  production: boolean;
  nowSec?: number;
  /** Accept v2 (path-only) signatures. Default true (rollout); false = v2 refused for query-dependent requests. */
  allowPathOnly?: boolean;
};

export type AuthInput = {
  method: string;
  pathname: string;
  /** Raw query string of the request URL (with or without "?"); signed by v3 only. */
  search?: string;
  /** The route's behaviour depends on the query string (it reads searchParams). */
  queryDependent?: boolean;
  deviceId: string;
  signature: string;
  timestamp: string;
  nonce: string;
  authVersion: string;
  bodySha256: string;
};

export type AuthResult = { ok: true; deviceId: string; mode: "v3" | "v2" | "legacy" } | { ok: false; error: string; reason: string };

function fail(reason: string, error: string): AuthResult {
  return { ok: false, reason, error };
}

/**
 * Order: header/format checks -> skew -> device lookup -> revoked/inactive -> verify HMAC with
 * THAT device's key -> consume nonce. Legacy (global secret, v1 message) is accepted only when
 * allowLegacy AND the device has no per-device credential yet.
 */
export async function authenticateDeviceCore(input: AuthInput, store: IdentityStore, opts: AuthOptions): Promise<AuthResult> {
  const { deviceId, signature, timestamp, nonce } = input;
  if (!deviceId || !signature || !timestamp || !nonce) {
    return fail("missing_headers", "Missing required device authentication headers (X-Device-ID, X-Timestamp, X-Nonce, X-Signature).");
  }
  if (!DEVICE_ID_RE.test(deviceId)) return fail("bad_device_id", "Invalid device ID format.");
  const ts = parseInt(timestamp, 10);
  const now = opts.nowSec ?? Math.floor(Date.now() / 1000);
  if (!/^\d{9,12}$/.test(timestamp) || Number.isNaN(ts) || Math.abs(now - ts) > MAX_CLOCK_SKEW_SECONDS) {
    return fail("clock_skew", "Request timestamp is outside the allowed clock tolerance window.");
  }
  if (!NONCE_RE.test(nonce)) return fail("bad_nonce", "Invalid nonce format.");
  if (!/^[0-9a-f]{64}$/i.test(signature)) return fail("bad_signature", "HMAC signature verification failed.");

  let device: DeviceRecord | null;
  try {
    device = await store.getDevice(deviceId);
  } catch {
    return fail("db_error", "Database unavailable for device validation.");
  }

  if (device && (!device.isActive || device.revokedAt)) {
    return fail("revoked", "Device is not registered or is currently inactive.");
  }

  const hasCredential = !!(device && device.secretSalt && device.secretHash);
  let key: string | null = null;
  let mode: "v3" | "v2" | "legacy";
  let message: string;

  if (input.authVersion === "2" || input.authVersion === "3") {
    mode = input.authVersion === "3" ? "v3" : "v2";
    if (mode === "v2" && opts.allowPathOnly === false && (input.queryDependent || (input.search ?? "").replace(/^\?/, "") !== "")) {
      // v2 does not sign the query string: for routes where the query selects behaviour that is not acceptable once rolled out.
      return fail("path_only_disabled", "HMAC signature verification failed.");
    }
    if (!device || !hasCredential) return fail("no_credential", "Device is not paired.");
    if (!opts.master) return fail("not_configured", "Server device authentication is not configured.");
    const derived = deriveDeviceSecret(opts.master, deviceId, device.secretSalt as string);
    // Guards against a changed master key / tampered salt: derived secret must match the stored fingerprint.
    if (!safeEqual(secretFingerprint(derived), device.secretHash as string)) {
      return fail("credential_mismatch", "Device credential is invalid; re-pair the device.");
    }
    key = derived;
    if (mode === "v3") {
      const s = input.search ?? "";
      const withQuery = input.pathname + (s && !s.startsWith("?") ? "?" + s : s);
      message = buildCanonicalMessageV3(input.method, withQuery, timestamp, nonce, input.bodySha256, deviceId);
    } else {
      message = buildCanonicalMessageV2(input.method, input.pathname, timestamp, nonce, input.bodySha256, deviceId);
    }
  } else {
    mode = "legacy";
    if (!opts.allowLegacy) return fail("legacy_disabled", "Legacy shared-secret authentication is disabled; pair this device.");
    if (hasCredential) return fail("legacy_not_allowed", "This device is paired; the shared secret is no longer accepted for it.");
    if (!opts.legacySecret) return fail("not_configured", "Server device authentication is not configured.");
    if (!device && opts.production) return fail("unknown_device", "Device is not registered or is currently inactive.");
    key = opts.legacySecret;
    message = buildCanonicalMessage(input.method, input.pathname, timestamp, nonce, input.bodySha256);
  }

  if (!safeEqual(hmacHex(key, message), signature.toLowerCase())) {
    return fail("bad_signature", "HMAC signature verification failed.");
  }

  try {
    if (!(await store.consumeNonce(nonce, deviceId))) {
      return fail("replay", "Replay attack detected: nonce has already been consumed.");
    }
  } catch {
    return fail("db_error", "Durable replay protection unavailable. Request rejected.");
  }
  return { ok: true, deviceId, mode };
}

/* ── pairing ────────────────────────────────────────────────────────────── */

const CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"; // 32 symbols, no 0/O/1/I

export function newPairingCode(): string {
  const b = randomBytes(12);
  let s = "";
  for (let i = 0; i < 12; i++) s += CODE_ALPHABET[b[i] % 32];
  return `${s.slice(0, 4)}-${s.slice(4, 8)}-${s.slice(8, 12)}`;
}

export function normalizePairingCode(raw: string): string {
  return String(raw ?? "").toUpperCase().replace(/[^A-Z0-9]/g, "");
}

export function hashPairingCode(raw: string): string {
  return hashToken("pair", normalizePairingCode(raw));
}

export async function createPairingCode(
  store: IdentityStore,
  p: { deviceId: string; name: string; location: string; createdBy: string; ip?: string | null; now?: Date; ttlMs?: number },
): Promise<{ code: string; expiresAt: Date }> {
  if (!DEVICE_ID_RE.test(p.deviceId)) throw new Error("Invalid device ID (3-32 chars: letters, digits, _ or -)");
  const now = p.now ?? new Date();
  const expiresAt = new Date(now.getTime() + (p.ttlMs ?? PAIRING_CODE_TTL_MS));
  const code = newPairingCode();
  await store.ensureUnpairedDevice({ deviceId: p.deviceId, name: p.name, location: p.location });
  await store.supersedeOpenCodes(p.deviceId, now);
  await store.insertPairingCode({ codeHash: hashPairingCode(code), deviceId: p.deviceId, name: p.name, location: p.location, createdBy: p.createdBy, expiresAt });
  await store.audit("kiosk.pairing.created", p.deviceId, { expiresAt: expiresAt.toISOString() }, p.ip ?? null, p.createdBy);
  return { code, expiresAt };
}

export type PairResult =
  | { ok: true; deviceId: string; secret: string; name: string; location: string }
  | { ok: false; status: number; error: string };

/** The Pi never chooses its device id: it is bound to the code by the admin. */
export async function redeemPairingCode(
  store: IdentityStore,
  p: { code: string; ip: string | null; master: string; now?: Date; maxFailures?: number },
): Promise<PairResult> {
  const now = p.now ?? new Date();
  const generic: PairResult = { ok: false, status: 403, error: "Invalid or expired pairing code." };
  if (!p.master) return { ok: false, status: 503, error: "Server device authentication is not configured." };

  const failures = await store.countPairFailures(new Date(now.getTime() - PAIR_FAILURE_WINDOW_MS));
  if (failures >= (p.maxFailures ?? PAIR_MAX_FAILURES)) {
    return { ok: false, status: 429, error: "Too many failed pairing attempts. Try again later." };
  }
  const normalized = normalizePairingCode(p.code);
  if (normalized.length !== 12) {
    await store.audit("kiosk.pair.failed", null, { reason: "malformed" }, p.ip);
    return generic;
  }
  const codeHash = hashPairingCode(p.code);
  const row = await store.consumePairingCode(codeHash, now, p.ip ?? "");
  if (!row) {
    const why = await store.classifyPairingCode(codeHash, now);
    await store.audit("kiosk.pair.failed", null, { reason: why === "open" ? "race" : why }, p.ip);
    return generic;
  }
  const salt = newSalt();
  const secret = deriveDeviceSecret(p.master, row.deviceId, salt);
  await store.activateDevice({ deviceId: row.deviceId, name: row.name, location: row.location, salt, secretHash: secretFingerprint(secret), now });
  await store.audit("kiosk.pairing.used", row.deviceId, {}, p.ip);
  return { ok: true, deviceId: row.deviceId, secret, name: row.name, location: row.location };
}

export async function revokeDevice(store: IdentityStore, deviceId: string, actor: string, ip: string | null, now = new Date()): Promise<boolean> {
  const found = await store.setDeviceRevoked(deviceId, true, now);
  if (!found) return false;
  const sessions = await store.revokeDeviceSessions(deviceId, now);
  await store.audit("kiosk.device.revoked", deviceId, { sessionsRevoked: sessions }, ip, actor);
  return true;
}

/**
 * Rotate = issue a fresh pairing code for the same device id. The old credential keeps working
 * until the Pi redeems it (zero downtime), unless invalidateNow, which clears it immediately.
 */
export async function rotateDevice(
  store: IdentityStore,
  p: { deviceId: string; name: string; location: string; actor: string; ip: string | null; invalidateNow?: boolean; now?: Date },
): Promise<{ code: string; expiresAt: Date }> {
  const now = p.now ?? new Date();
  if (p.invalidateNow) {
    await store.clearCredential(p.deviceId);
    await store.revokeDeviceSessions(p.deviceId, now);
  }
  const out = await createPairingCode(store, { deviceId: p.deviceId, name: p.name, location: p.location, createdBy: p.actor, ip: p.ip, now });
  await store.audit("kiosk.device.rotated", p.deviceId, { invalidateNow: !!p.invalidateNow }, p.ip, p.actor);
  return out;
}

/* ── kiosk session (browser) ────────────────────────────────────────────── */

/** Mint a one-time enter token. Caller must already have device-signed auth. */
export async function mintEnterToken(store: IdentityStore, deviceId: string, now = new Date()): Promise<{ token: string; expiresAt: Date }> {
  const token = newToken(32);
  const expiresAt = new Date(now.getTime() + ENTER_TOKEN_TTL_MS);
  await store.insertEnterToken({ tokenHash: hashToken("enter", token), deviceId, expiresAt });
  await store.audit("kiosk.session.minted", deviceId, {}, null);
  return { token, expiresAt };
}

/** Exchange token for a session cookie value (single use; device must still be active). */
export async function redeemEnterToken(
  store: IdentityStore,
  token: string,
  ip: string | null,
  now = new Date(),
): Promise<{ ok: true; cookie: string; deviceId: string; maxAgeSec: number } | { ok: false }> {
  if (!token || token.length < 20 || token.length > 128) return { ok: false };
  const row = await store.consumeEnterToken(hashToken("enter", token), now);
  if (!row) {
    await store.audit("kiosk.session.enter_failed", null, {}, ip);
    return { ok: false };
  }
  const device = await store.getDevice(row.deviceId);
  if (!device || !device.isActive || device.revokedAt) {
    await store.audit("kiosk.session.enter_failed", row.deviceId, { reason: "device_revoked" }, ip);
    return { ok: false };
  }
  const cookie = newToken(32);
  await store.insertSession({
    sessionHash: hashToken("session", cookie),
    deviceId: row.deviceId,
    expiresAt: new Date(now.getTime() + KIOSK_SESSION_TTL_MS),
    absoluteExpiresAt: new Date(now.getTime() + KIOSK_SESSION_ABSOLUTE_MS),
    now,
  });
  await store.audit("kiosk.session.started", row.deviceId, {}, ip);
  return { ok: true, cookie, deviceId: row.deviceId, maxAgeSec: Math.floor(KIOSK_SESSION_TTL_MS / 1000) };
}

/** Validate a cookie value. Sliding: expiry is extended (throttled to every 5 min). */
export async function validateKioskSessionValue(
  store: IdentityStore,
  cookieValue: string | undefined | null,
  now = new Date(),
): Promise<{ ok: true; deviceId: string } | { ok: false }> {
  if (!cookieValue || cookieValue.length < 20 || cookieValue.length > 128) return { ok: false };
  const sessionHash = hashToken("session", cookieValue);
  const s = await store.getSession(sessionHash);
  if (!s || s.revokedAt) return { ok: false };
  const t = now.getTime();
  if (s.expiresAt.getTime() <= t || s.absoluteExpiresAt.getTime() <= t) return { ok: false };
  if (!s.deviceActive || s.deviceRevokedAt) return { ok: false };
  if (t - s.lastSeenAt.getTime() > KIOSK_SESSION_REFRESH_AFTER_MS) {
    const next = Math.min(t + KIOSK_SESSION_TTL_MS, s.absoluteExpiresAt.getTime());
    await store.touchSession(sessionHash, new Date(next), now);
  }
  return { ok: true, deviceId: s.deviceId };
}

/* ── SQL store (pg / pg-mem). Plain SQL, timestamps passed as params. ──── */

const d = (v: unknown): Date | null => (v == null ? null : v instanceof Date ? v : new Date(String(v)));

export function createSqlStore(q: SqlExec): IdentityStore {
  return {
    async getDevice(id) {
      const r = await q("SELECT id, is_active, revoked_at, secret_hash, secret_salt FROM devices WHERE id = $1", [id]);
      const x = r.rows[0];
      if (!x) return null;
      return {
        id: String(x.id),
        isActive: !!x.is_active,
        revokedAt: d(x.revoked_at),
        secretHash: (x.secret_hash as string | null) ?? null,
        secretSalt: (x.secret_salt as string | null) ?? null,
      };
    },
    async consumeNonce(nonce, deviceId) {
      const r = await q("INSERT INTO device_nonces (nonce, device_id) VALUES ($1, $2) ON CONFLICT DO NOTHING RETURNING nonce", [nonce, deviceId]);
      return r.rows.length > 0;
    },
    async ensureUnpairedDevice({ deviceId, name, location }) {
      // New device rows are created inactive with an unusable placeholder hash; existing rows are untouched.
      await q(
        "INSERT INTO devices (id, name, location, secret_hash, is_active) VALUES ($1, $2, $3, 'unpaired', false) ON CONFLICT (id) DO NOTHING",
        [deviceId, name, location],
      );
    },
    async supersedeOpenCodes(deviceId, now) {
      await q("UPDATE device_pairing_codes SET expires_at = $2 WHERE device_id = $1 AND used_at IS NULL AND expires_at > $2", [deviceId, now]);
    },
    async insertPairingCode(r) {
      await q(
        "INSERT INTO device_pairing_codes (code_hash, device_id, device_name, device_location, created_by, expires_at) VALUES ($1,$2,$3,$4,$5,$6)",
        [r.codeHash, r.deviceId, r.name, r.location, r.createdBy, r.expiresAt],
      );
    },
    async consumePairingCode(codeHash, now, ip) {
      // Atomic single use: only one concurrent redeemer can flip used_at from NULL.
      const r = await q(
        "UPDATE device_pairing_codes SET used_at = $2, used_ip = $3 WHERE code_hash = $1 AND used_at IS NULL AND expires_at > $2 RETURNING code_hash, device_id, device_name, device_location",
        [codeHash, now, ip],
      );
      const x = r.rows[0];
      if (!x || !safeEqual(String(x.code_hash), codeHash)) return null;
      return { deviceId: String(x.device_id), name: String(x.device_name ?? x.device_id), location: String(x.device_location ?? "") };
    },
    async classifyPairingCode(codeHash, now) {
      const r = await q("SELECT used_at, expires_at FROM device_pairing_codes WHERE code_hash = $1", [codeHash]);
      const x = r.rows[0];
      if (!x) return "unknown";
      if (x.used_at) return "used";
      if ((d(x.expires_at) as Date).getTime() <= now.getTime()) return "expired";
      return "open";
    },
    async countPairFailures(since) {
      const r = await q("SELECT count(*) AS n FROM audit_logs WHERE action = 'kiosk.pair.failed' AND created_at > $1", [since]);
      return Number(r.rows[0]?.n ?? 0);
    },
    async activateDevice({ deviceId, name, location, salt, secretHash, now }) {
      await q(
        "INSERT INTO devices (id, name, location, secret_hash, secret_salt, is_active, paired_at, revoked_at) VALUES ($1,$2,$3,$4,$5,true,$6,NULL) " +
          "ON CONFLICT (id) DO UPDATE SET secret_hash = $4, secret_salt = $5, is_active = true, paired_at = $6, revoked_at = NULL",
        [deviceId, name, location, secretHash, salt, now],
      );
    },
    async setDeviceRevoked(deviceId, revoked, now) {
      const r = revoked
        ? await q("UPDATE devices SET is_active = false, revoked_at = $2 WHERE id = $1 RETURNING id", [deviceId, now])
        : await q("UPDATE devices SET is_active = true, revoked_at = NULL WHERE id = $1 RETURNING id", [deviceId]);
      return r.rows.length > 0;
    },
    async clearCredential(deviceId) {
      await q("UPDATE devices SET secret_salt = NULL, secret_hash = 'unpaired' WHERE id = $1", [deviceId]);
    },
    async revokeDeviceSessions(deviceId, now) {
      await q("UPDATE kiosk_enter_tokens SET used_at = $2 WHERE device_id = $1 AND used_at IS NULL", [deviceId, now]);
      const r = await q("UPDATE kiosk_sessions SET revoked_at = $2 WHERE device_id = $1 AND revoked_at IS NULL RETURNING id", [deviceId, now]);
      return r.rows.length;
    },
    async insertEnterToken(r) {
      await q("INSERT INTO kiosk_enter_tokens (token_hash, device_id, expires_at) VALUES ($1,$2,$3)", [r.tokenHash, r.deviceId, r.expiresAt]);
    },
    async consumeEnterToken(tokenHash, now) {
      const r = await q(
        "UPDATE kiosk_enter_tokens SET used_at = $2 WHERE token_hash = $1 AND used_at IS NULL AND expires_at > $2 RETURNING device_id",
        [tokenHash, now],
      );
      const x = r.rows[0];
      return x ? { deviceId: String(x.device_id) } : null;
    },
    async insertSession(r) {
      await q(
        "INSERT INTO kiosk_sessions (session_hash, device_id, created_at, last_seen_at, expires_at, absolute_expires_at) VALUES ($1,$2,$3,$3,$4,$5)",
        [r.sessionHash, r.deviceId, r.now, r.expiresAt, r.absoluteExpiresAt],
      );
    },
    async getSession(sessionHash) {
      const r = await q(
        "SELECT s.device_id, s.expires_at, s.absolute_expires_at, s.last_seen_at, s.revoked_at, dv.is_active, dv.revoked_at AS device_revoked_at " +
          "FROM kiosk_sessions s JOIN devices dv ON dv.id = s.device_id WHERE s.session_hash = $1",
        [sessionHash],
      );
      const x = r.rows[0];
      if (!x) return null;
      return {
        deviceId: String(x.device_id),
        expiresAt: d(x.expires_at) as Date,
        absoluteExpiresAt: d(x.absolute_expires_at) as Date,
        lastSeenAt: d(x.last_seen_at) as Date,
        revokedAt: d(x.revoked_at),
        deviceActive: !!x.is_active,
        deviceRevokedAt: d(x.device_revoked_at),
      };
    },
    async touchSession(sessionHash, expiresAt, now) {
      await q("UPDATE kiosk_sessions SET expires_at = $2, last_seen_at = $3 WHERE session_hash = $1", [sessionHash, expiresAt, now]);
    },
    async audit(action, deviceId, details, ip, actor) {
      try {
        await q(
          "INSERT INTO audit_logs (user_name, action, entity, entity_id, details, ip) VALUES ($1,$2,'device',$3,$4,$5)",
          [actor ?? (deviceId ? `device:${deviceId}` : "System"), action, deviceId, JSON.stringify(details), ip],
        );
      } catch {
        /* audit must never break the flow */
      }
    },
  };
}
