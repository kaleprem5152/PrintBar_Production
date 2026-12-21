-- payments-001: no two ACTIVE orders may share a collection PIN.
-- Idempotent. NOT applied by any script; run by hand after the pre-check below.
-- Mirrors `orders_active_pin_uidx` in src/db/schema.ts. The app code
-- (settleConfirmedPayment) retries with a fresh PIN when this index rejects an insert;
-- until it exists the generatePin()+update race is still possible.
--
-- PRE-CHECK (must return 0 rows, else CREATE UNIQUE INDEX fails). Run first, read-only:
--   SELECT pin, count(*) FROM orders
--   WHERE pin IS NOT NULL
--     AND status IN ('paid','pin_accepted','queued','claimed','processing','printing','fallback_pending','fallback_printing','failed')
--   GROUP BY pin HAVING count(*) > 1;
-- If rows appear, resolve them first (e.g. expire/clear the stale order's pin).
--
-- Note: expired-but-unswept orders still hold their PIN in this index. The cleanup
-- worker should null `pin` on expiry; the app tolerates collisions by retrying.

CREATE UNIQUE INDEX IF NOT EXISTS orders_active_pin_uidx
  ON orders (pin)
  WHERE pin IS NOT NULL
    AND status IN ('paid','pin_accepted','queued','claimed','processing','printing','fallback_pending','fallback_printing','failed');
