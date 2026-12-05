-- Direct-upload tracking table. Additive and idempotent: safe to run more than once.
-- Run by hand (Supabase SQL editor) BEFORE deploying the new upload code.
CREATE TABLE IF NOT EXISTS uploads (
  id            text PRIMARY KEY,
  draft_hash    text NOT NULL,
  ext           text NOT NULL,
  name          text NOT NULL,
  declared_size integer NOT NULL,
  declared_type text,
  status        text NOT NULL DEFAULT 'uploading',   -- uploading | ready | rejected
  reject_reason text,
  size          integer,
  pages         integer,
  estimated     boolean,
  kind          text,
  order_id      text,
  expires_at    timestamptz NOT NULL,
  finalized_at  timestamptz,
  created_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS uploads_draft_idx ON uploads (draft_hash);
CREATE INDEX IF NOT EXISTS uploads_status_expiry_idx ON uploads (status, expires_at);
-- Not exposed through the Supabase Data API: server connects as table owner and bypasses RLS.
ALTER TABLE uploads ENABLE ROW LEVEL SECURITY;
