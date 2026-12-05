-- Cleanup worker: additive and idempotent. Safe to run more than once.
-- cleanup_status, cleanup_attempts, cleanup_error, files_deleted, files_deleted_at
-- already exist on orders; only the scheduling/lease columns are new.
-- (cleaned_at is not added: files_deleted_at already records it.)
ALTER TABLE orders ADD COLUMN IF NOT EXISTS cleanup_next_at timestamp;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS cleanup_claimed_until timestamp;
CREATE INDEX IF NOT EXISTS orders_cleanup_idx ON orders (files_deleted, cleanup_next_at);
