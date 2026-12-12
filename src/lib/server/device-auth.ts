import "server-only";
import { createHash } from "crypto";
import {
  EMPTY_BODY_SHA256,
  authenticateDeviceCore,
  buildCanonicalMessage,
  normalizeCanonicalPath,
} from "./kiosk-identity-core";
import { deviceKeyMaster, identityStore, legacyGlobalSecretAllowed, pathOnlyDeviceSignatureAllowed } from "./kiosk-identity";

export { EMPTY_BODY_SHA256, buildCanonicalMessage, normalizeCanonicalPath };

/**
 * Authenticate a Raspberry Pi device request (signature contract unchanged for callers).
 *
 * v2 (per-device): header `X-Auth-Version: 2`; message
 *   METHOD:PATH:TIMESTAMP:NONCE:BODY_SHA256:DEVICE_ID
 * signed with the device's own derived secret (see kiosk-identity-core.ts). Revoked/inactive
 * devices are rejected on every request (live DB lookup, no cache).
 * v1 (legacy global DEVICE_AUTH_SECRET) only when ALLOW_LEGACY_GLOBAL_DEVICE_SECRET=true and the
 * device has no per-device credential yet.
 * v3 (per-device, header `X-Auth-Version: 3`): v2 plus the canonical query string, so ?action=... is signed.
 * v2 is still accepted while ALLOW_PATH_ONLY_DEVICE_SIGNATURE is not "false"; when "false" it is refused
 * (401, generic error) for requests that carry a query or whose route passes `queryDependent: true`.
 * Nonces are consumed in PostgreSQL only after the signature verifies; fail-closed on DB errors.
 */
export async function authenticateDevice(
  req: Request,
  opts: { queryDependent?: boolean } = {},
): Promise<{
  ok: boolean;
  deviceId?: string;
  error?: string;
  /** "v3"/"v2" = per-device credential, "legacy" = shared secret (migration only). */
  mode?: "v3" | "v2" | "legacy";
}> {
  if (req.headers.has("x-agent-key")) {
    return { ok: false, error: "Legacy raw secret authentication (x-agent-key) is permanently discontinued." };
  }

  let bodySha256 = EMPTY_BODY_SHA256;
  try {
    if (req.method !== "GET" && req.method !== "HEAD") {
      const buf = await req.clone().arrayBuffer();
      if (buf.byteLength > 0) bodySha256 = createHash("sha256").update(Buffer.from(buf)).digest("hex");
    }
  } catch {
    bodySha256 = EMPTY_BODY_SHA256;
  }

  const result = await authenticateDeviceCore(
    {
      method: req.method,
      pathname: new URL(req.url).pathname,
      search: new URL(req.url).search,
      queryDependent: opts.queryDependent === true,
      deviceId: req.headers.get("x-device-id") ?? "",
      signature: req.headers.get("x-signature") ?? "",
      timestamp: req.headers.get("x-timestamp") ?? "",
      nonce: req.headers.get("x-nonce") ?? "",
      authVersion: req.headers.get("x-auth-version") ?? "1",
      bodySha256,
    },
    identityStore,
    {
      master: deviceKeyMaster(),
      legacySecret: process.env.DEVICE_AUTH_SECRET || process.env.PRINTBAR_DEVICE_SECRET || "",
      allowLegacy: legacyGlobalSecretAllowed(),
      allowPathOnly: pathOnlyDeviceSignatureAllowed(),
      production: process.env.NODE_ENV === "production",
    },
  );

  if (!result.ok) {
    console.warn("[device-auth] rejected:", result.reason);
    return { ok: false, error: result.error };
  }
  return { ok: true, deviceId: result.deviceId, mode: result.mode };
}
