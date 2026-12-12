// HMAC v2 request signing for the Raspberry Pi device API, for k6 scenarios H and K.
// Canonical message (src/lib/server/kiosk-identity-core.ts buildCanonicalMessageV2):
//   METHOD:PATH:TIMESTAMP:NONCE:BODY_SHA256:DEVICE_ID   (hex HMAC-SHA256 with the device's derived secret)
// UNVERIFIED against a live server (k6 is not installed on the dev machine). The first run on staging must show 200s
// for a single iteration before any load is applied; a wall of 401s means the secret/format is wrong, not the server.
import crypto from "k6/crypto";

export const EMPTY_BODY_SHA256 = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";

export function deviceCreds() {
  const id = __ENV.DEVICE_ID;
  const secret = __ENV.DEVICE_SECRET; // the kiosk's DERIVED secret issued at pairing on STAGING. Never a production secret.
  if (!id || !secret) throw new Error("Set DEVICE_ID and DEVICE_SECRET (staging kiosk credentials). Refusing to run.");
  return { id, secret };
}

export function signedHeaders(method, path, bodyString, creds) {
  const timestamp = String(Math.floor(Date.now() / 1000));
  const nonce = crypto.hmac("sha256", String(Math.random()), `${__VU}-${__ITER}-${Date.now()}`, "hex").slice(0, 32);
  const bodySha = bodyString ? crypto.sha256(bodyString, "hex") : EMPTY_BODY_SHA256;
  const message = `${method.toUpperCase()}:${path}:${timestamp}:${nonce}:${bodySha}:${creds.id}`;
  return {
    "x-device-id": creds.id,
    "x-timestamp": timestamp,
    "x-nonce": nonce,
    "x-auth-version": "2",
    "x-signature": crypto.hmac("sha256", creds.secret, message, "hex"),
    "Content-Type": "application/json",
  };
}
