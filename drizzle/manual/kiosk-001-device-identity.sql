-- kiosk-001: per-device credentials, pairing codes, kiosk browser sessions.
-- Idempotent and additive only. Apply by hand (psql -f) BEFORE deploying the code that uses it.
-- Never run drizzle-kit push against production (journal is out of sync; see audit).

ALTER TABLE devices ADD COLUMN IF NOT EXISTS secret_salt text;
ALTER TABLE devices ADD COLUMN IF NOT EXISTS paired_at timestamptz;
ALTER TABLE devices ADD COLUMN IF NOT EXISTS revoked_at timestamptz;

CREATE TABLE IF NOT EXISTS device_pairing_codes (
  id               serial PRIMARY KEY,
  code_hash        text NOT NULL,
  device_id        text NOT NULL,
  device_name      text,
  device_location  text,
  created_by       text,
  created_at       timestamptz NOT NULL DEFAULT now(),
  expires_at       timestamptz NOT NULL,
  used_at          timestamptz,
  used_ip          text
);
CREATE UNIQUE INDEX IF NOT EXISTS device_pairing_codes_hash_uidx ON device_pairing_codes (code_hash);
CREATE INDEX IF NOT EXISTS device_pairing_codes_device_idx ON device_pairing_codes (device_id);

CREATE TABLE IF NOT EXISTS kiosk_enter_tokens (
  token_hash  text PRIMARY KEY,
  device_id   text NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  expires_at  timestamptz NOT NULL,
  used_at     timestamptz
);
CREATE INDEX IF NOT EXISTS kiosk_enter_tokens_device_idx ON kiosk_enter_tokens (device_id);

CREATE TABLE IF NOT EXISTS kiosk_sessions (
  id                   serial PRIMARY KEY,
  session_hash         text NOT NULL,
  device_id            text NOT NULL,
  created_at           timestamptz NOT NULL DEFAULT now(),
  last_seen_at         timestamptz NOT NULL DEFAULT now(),
  expires_at           timestamptz NOT NULL,
  absolute_expires_at  timestamptz NOT NULL,
  revoked_at           timestamptz
);
CREATE UNIQUE INDEX IF NOT EXISTS kiosk_sessions_hash_uidx ON kiosk_sessions (session_hash);
CREATE INDEX IF NOT EXISTS kiosk_sessions_device_idx ON kiosk_sessions (device_id);
