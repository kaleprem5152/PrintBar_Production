-- admin-001: speeds up the per-IP login rate limit (src/app/api/auth/login/route.ts), which counts
-- audit_logs rows with action = 'auth.login_failed' for one ip in the last 15 minutes.
-- Idempotent and additive: safe to run more than once. No data is changed.
-- Run manually (psql) on the production database at rollout. CONCURRENTLY cannot run inside a transaction block.
CREATE INDEX CONCURRENTLY IF NOT EXISTS audit_login_ip_idx ON audit_logs (action, ip, created_at);
