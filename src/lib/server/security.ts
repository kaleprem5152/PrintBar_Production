/**
 * Small, dependency-free security helpers. Kept free of framework and DB
 * imports so tests can import this exact module (tests/security_hotfix.test.js).
 */
import { randomInt, scryptSync, timingSafeEqual } from "node:crypto";

/** True when running as the deployed production server. */
export function isProduction(): boolean {
  return process.env.NODE_ENV === "production";
}

/**
 * Verifies a password against a stored hash. Only salted scrypt hashes are
 * accepted: `scrypt$<salt>$<hex>` (current) or `<salt>:<hex>` (written by
 * the old seed-admin-fleet script). Plaintext and unknown formats never match.
 */
export function verifyPassword(pw: string, stored: string): boolean {
  if (!pw || !stored) return false;
  let salt: string | undefined;
  let hash: string | undefined;
  if (stored.startsWith("scrypt$")) {
    const parts = stored.split("$");
    if (parts.length !== 3) return false;
    [, salt, hash] = parts;
  } else if (/^[0-9a-f]+:[0-9a-f]+$/i.test(stored)) {
    [salt, hash] = stored.split(":");
  } else {
    return false;
  }
  if (!salt || !hash) return false;
  try {
    const a = Buffer.from(hash, "hex");
    const b = scryptSync(pw, salt, 64);
    return a.length === b.length && timingSafeEqual(a, b);
  } catch {
    return false;
  }
}

/** Constant-time check that the caller's order token matches. Missing token never matches. */
export function orderTokenMatches(given: string | null | undefined, actual: string | null | undefined): boolean {
  if (!given || !actual) return false;
  const a = Buffer.from(given, "utf8");
  const b = Buffer.from(actual, "utf8");
  return a.length === b.length && timingSafeEqual(a, b);
}

/**
 * Order statuses from which a confirmed payment may move an order to `paid`
 * and issue a PIN. Anything later in the lifecycle (paid, pin_accepted,
 * printing, completed, refunded, ...) must never be reset to `paid`.
 * `payment_failed` is included because Cashfree can confirm success after a
 * user-dropped / failed attempt on the same order.
 */
export const PAYABLE_STATUSES = ["created", "pending_payment", "payment_pending", "payment_failed"] as const;

export function canMarkPaid(status: string | null | undefined): boolean {
  return !!status && (PAYABLE_STATUSES as readonly string[]).includes(status);
}

/* ───────── admin hardening helpers (2026-12-05, admin-security stream) ───────── */

// Admins run the kiosk from their own phone and look in a few times a day; 30 min / 12 h signed them out every time.
// Sessions stay revocable (Settings > Security) and end on logout, password, role or status change.
export const SESSION_IDLE_MINUTES = 7 * 24 * 60;
export const SESSION_ABSOLUTE_HOURS = 30 * 24;
export const LOGIN_IP_WINDOW_MINUTES = 15;
export const LOGIN_IP_MAX_FAILURES = 20;
export const MAX_PASSWORD_LENGTH = 128;

type HeaderLike = { get(name: string): string | null };

/** Strict media-type check. `text/plain; x=application/json` (a CORS-safelisted type) must NOT pass. */
export function isJsonContentType(value: string | null | undefined): boolean {
  if (!value) return false;
  return value.split(";")[0].trim().toLowerCase() === "application/json";
}

export function isMutatingMethod(method: string): boolean {
  return !["GET", "HEAD", "OPTIONS"].includes(method.toUpperCase());
}

/**
 * Cross-site request check for state-changing requests (CSRF / login CSRF).
 * Returns null when the request is acceptable, otherwise a short reason.
 * Rules (mutating methods only):
 *  - Sec-Fetch-Site `cross-site` or `same-site` is rejected;
 *  - an Origin header must match x-forwarded-host / host (or an allow-listed origin);
 *  - a request with neither Origin nor Sec-Fetch-Site is rejected (browsers always send one of them).
 */
export function checkCrossSite(headers: HeaderLike, method: string, allowedOrigins: string[] = []): string | null {
  if (!isMutatingMethod(method)) return null;
  const fetchSite = headers.get("sec-fetch-site");
  const origin = headers.get("origin");
  if (fetchSite && fetchSite !== "same-origin" && fetchSite !== "none") return "cross-site request blocked";
  if (origin !== null) {
    if (origin === "null") return "opaque origin blocked";
    let originHost: string;
    try {
      originHost = new URL(origin).host.toLowerCase();
    } catch {
      return "invalid origin";
    }
    const hosts = [headers.get("x-forwarded-host"), headers.get("host")]
      .filter((h): h is string => !!h)
      .flatMap((h) => h.split(","))
      .map((h) => h.trim().toLowerCase());
    const allowed = allowedOrigins.map((o) => {
      try {
        return new URL(o).host.toLowerCase();
      } catch {
        return "";
      }
    });
    if (!hosts.includes(originHost) && !allowed.includes(originHost)) return "origin mismatch";
    return null;
  }
  if (fetchSite === "same-origin" || fetchSite === "none") return null;
  return "missing origin";
}

/** Optional extra allowed origins, comma separated (ADMIN_ALLOWED_ORIGINS). */
export function configuredAllowedOrigins(): string[] {
  return (process.env.ADMIN_ALLOWED_ORIGINS ?? "").split(",").map((s) => s.trim()).filter(Boolean);
}

/**
 * Client IP behind `hops` trusted reverse proxies. Each trusted proxy appends the
 * address it saw to X-Forwarded-For, so the real client is `hops` entries from the END;
 * anything further left is client-supplied and spoofable.
 */
export function clientIpFromHeaders(headers: HeaderLike, hops = trustedProxyHops()): string | null {
  const xff = headers.get("x-forwarded-for");
  if (xff) {
    const parts = xff.split(",").map((s) => s.trim()).filter(Boolean);
    if (parts.length) return parts[Math.max(0, parts.length - Math.max(1, hops))].slice(0, 64);
  }
  return headers.get("x-real-ip")?.trim().slice(0, 64) || null;
}

export function trustedProxyHops(): number {
  const n = Number(process.env.TRUSTED_PROXY_HOPS ?? "1");
  return Number.isInteger(n) && n >= 1 && n <= 5 ? n : 1;
}

/** True when a session must no longer be honoured (idle timeout or absolute expiry). */
export function sessionExpired(
  s: { lastSeenAt: Date; expiresAt: Date },
  now: number = Date.now(),
  idleMinutes: number = SESSION_IDLE_MINUTES,
): boolean {
  return s.expiresAt.getTime() <= now || now - s.lastSeenAt.getTime() > idleMinutes * 60_000;
}

const WEAK_FRAGMENTS = ["password", "printbar", "qwerty", "letmein", "admin123", "welcome", "12345678"];

/** Returns an error message, or null when the password is acceptable. */
export function checkPasswordPolicy(pw: string, ctx: { email?: string | null; username?: string | null } = {}): string | null {
  if (typeof pw !== "string") return "Password is required";
  if (pw.length < 12) return "Password must be at least 12 characters";
  if (pw.length > MAX_PASSWORD_LENGTH) return `Password must be at most ${MAX_PASSWORD_LENGTH} characters`;
  if (!/[a-z]/.test(pw) || !/[A-Z]/.test(pw) || !/\d/.test(pw)) return "Password needs upper-case, lower-case and a number";
  if (!/[^A-Za-z0-9]/.test(pw)) return "Password needs at least one symbol (for example ! @ # $ % -)";
  if (/(.)\1{3,}/.test(pw)) return "Password must not repeat the same character 4+ times";
  const lower = pw.toLowerCase();
  const deleet = lower.replace(/0/g, "o").replace(/[1!|]/g, "i").replace(/3/g, "e").replace(/[4@]/g, "a").replace(/[5$]/g, "s");
  if (WEAK_FRAGMENTS.some((w) => lower.includes(w) || deleet.includes(w))) return "Password is too easy to guess (avoid words like password or printbar)";
  for (const id of [ctx.email?.split("@")[0], ctx.username]) {
    if (id && id.length >= 4 && lower.includes(id.toLowerCase())) return "Password must not contain your email or username";
  }
  return null;
}

/** Random temporary password that always satisfies checkPasswordPolicy. Shown once, never stored in plaintext. */
export function generateTempPassword(): string {
  const pick = (set: string, n: number) => Array.from({ length: n }, () => set[randomInt(set.length)]).join("");
  const upper = "ABCDEFGHJKLMNPQRSTUVWXYZ";
  const lower = "abcdefghijkmnpqrstuvwxyz";
  const digit = "23456789";
  const sym = "!@#$%*-_=+";
  const chars = (pick(upper, 4) + pick(lower, 6) + pick(digit, 4) + pick(sym, 2)).split("");
  // Fisher-Yates with crypto randomness
  for (let i = chars.length - 1; i > 0; i--) {
    const j = randomInt(i + 1);
    [chars[i], chars[j]] = [chars[j], chars[i]];
  }
  const pw = chars.join("");
  return checkPasswordPolicy(pw) === null ? pw : generateTempPassword();
}
