import "server-only";
import { cookies } from "next/headers";
import { pool } from "@/db";
import { clientIpFromHeaders } from "@/lib/server/security";
import {
  KIOSK_COOKIE,
  createSqlStore,
  validateKioskSessionValue,
  type IdentityStore,
} from "./kiosk-identity-core";

/** Production store: raw SQL on the shared pg pool (same tables as drizzle schema). */
export const identityStore: IdentityStore = createSqlStore((text, params) =>
  pool.query(text, params as unknown[]) as Promise<{ rows: Record<string, unknown>[] }>,
);

export function deviceKeyMaster(): string {
  return process.env.DEVICE_KEY_MASTER || "";
}

/**
 * Legacy global DEVICE_AUTH_SECRET is accepted only when ALLOW_LEGACY_GLOBAL_DEVICE_SECRET=true.
 * Unset: allowed outside production only; in production the default is OFF.
 */
export function legacyGlobalSecretAllowed(): boolean {
  const v = (process.env.ALLOW_LEGACY_GLOBAL_DEVICE_SECRET ?? "").trim().toLowerCase();
  if (v === "true") return true;
  if (v === "false") return false;
  return process.env.NODE_ENV !== "production";
}

/**
 * v2 (path-only) device signatures, which do not cover the query string, are accepted while
 * ALLOW_PATH_ONLY_DEVICE_SIGNATURE is not exactly "false" (default true for the rollout release).
 * When "false", v2 is refused for query-dependent requests; see docs/DEPLOYMENT_AND_ROLLBACK.md.
 */
export function pathOnlyDeviceSignatureAllowed(): boolean {
  return (process.env.ALLOW_PATH_ONLY_DEVICE_SIGNATURE ?? "").trim().toLowerCase() !== "false";
}

export function clientIpOf(req: Request): string | null {
  // Trusted-proxy aware: the leftmost X-Forwarded-For entry is client-supplied and spoofable.
  return clientIpFromHeaders(req.headers);
}

export type KioskSession = { deviceId: string };

/** Reads and validates the kiosk cookie (hash lookup, revocation, device status). */
export async function getKioskSession(): Promise<KioskSession | null> {
  const jar = await cookies();
  const v = jar.get(KIOSK_COOKIE)?.value;
  if (!v) return null;
  try {
    const r = await validateKioskSessionValue(identityStore, v);
    return r.ok ? { deviceId: r.deviceId } : null;
  } catch {
    return null; // fail closed
  }
}

/** For /api/kiosk/* handlers: returns the session or a 401 Response. */
export async function requireKioskSession(): Promise<{ ok: true; session: KioskSession } | { ok: false; res: Response }> {
  const session = await getKioskSession();
  if (!session) {
    return { ok: false, res: Response.json({ error: "This endpoint is only available on a PrintBar kiosk." }, { status: 401, headers: { "Cache-Control": "no-store" } }) };
  }
  return { ok: true, session };
}
