/**
 * Small, dependency-free security helpers. Kept free of framework and DB
 * imports so tests can import this exact module (tests/security_hotfix.test.js).
 */
import { scryptSync, timingSafeEqual } from "node:crypto";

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
