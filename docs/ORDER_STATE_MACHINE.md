# Order state machine

Single source of truth: `src/lib/server/order-state.ts` (pure, tested by `tests/state_machine_core.test.js`).
Single writer: `transitionOrder()` in `src/lib/server/orders.ts`.

## Logical lifecycle -> `order_status` enum (no state renamed)

| Logical state | Enum value(s) |
|---|---|
| uploading / uploaded | `uploads` table, then `created` |
| awaiting payment | `created`, `pending_payment` |
| payment pending | `payment_pending` (`payment_failed` stays payable) |
| paid | `paid` (holds the PIN) |
| queued | `pin_accepted` -> `queued` |
| claimed | `claimed` (device took the job) |
| printing | `processing` -> `printing`; Canon: `fallback_pending` -> `fallback_printing` |
| partially completed | `refund_pending` or `requires_manual_review` (never `completed`) |
| completed | `completed` |
| failed | `failed` |
| manual review | `requires_manual_review` |
| refund pending / refunded | `refund_pending` / `refunded` |
| cancelled | `cancelled` |
| expired | unpaid: stays payable (cleanup lane); paid and uncollected: `requires_manual_review` (sweep) |

## Transitions (enforced)

`ALLOWED_TRANSITIONS` in order-state.ts. Terminal: `completed`, `refunded`. A cancelled / refund_pending / refunded
order can never return to a live state. `printing`, `processing`, `fallback_printing` may re-apply themselves
(progress updates). Everything else same-state is an idempotent no-op.

## `transitionOrder(req, tx?)`

`SELECT ... FOR UPDATE`, validate against the table (and the optional caller `from` list), then
`UPDATE ... WHERE order_id = ? AND status = <locked status>` (compare-and-set). Returns
`{ ok: true, order, from, noop } | { ok: false, code: 'not_found'|'invalid_transition'|'stale', current, message }`.
Audited (`audit_events.admin_action`, `details.kind = 'order_transition'`). Leaving the PIN-holding set
(`ACTIVE_PIN_STATUSES`, mirror of `orders_active_pin_uidx`) NULLs `pin` and `pin_hash` in the same UPDATE.
Pass `tx` to join the caller's transaction; the caller then calls `syncOrderToPrintJob` after COMMIT.

Writers routed through it: device routes (processing, bind, progress, complete, fail, fallback, reconcile-complete,
claim), `updateOrderStatus`, `updateOrderPaymentState` (only from the payable statuses), admin cancel / refund /
refund-gateway result / manual-review resolution, the stuck sweep. Writers that already carry their own CAS and
match the table: `markOrderPaid`, `settleOnce` (payable -> paid), `markPaymentFailed`. Not yet migrated (other lanes):
`payments/webhook/handler.ts`, `server/refunds.ts`, `kiosk/verify-pin` (paid -> pin_accepted), `cleanup.ts`.

## Device events

Every device action re-reads the order inside its transaction with `FOR UPDATE`. Late progress is rejected unless the
order is live (`queued, claimed, processing, printing, fallback_pending, fallback_printing`). A late `fail` for a
settled order (completed, failed, refund_pending, refunded, cancelled, requires_manual_review) is acknowledged and
ignored. Fallback / supersede require the earlier attempt to be provably unstarted (queued, no CUPS job, nothing
confirmed); otherwise the order goes to `requires_manual_review` and HTTP 409 is returned. Canon fallback also needs
paper, no pause and no maintenance mode.

## Mirror (`print_jobs`, `payments`)

A projection of `orders` (`mirrorJobStatus`). `syncOrderToPrintJob` never moves a job out of
cancelled / refund_pending / refunded to a live status, never overwrites `refunded|partially_refunded` payment
status, and never copies the order token (`customer_ref = 'C-' || first 12 hex of sha256(token)`).

## Stuck-order sweep (`sweepStuckOrders()`)

Default policy (`DEFAULT_SWEEP_POLICY`): paid and past PIN expiry -> `requires_manual_review`; pin_accepted / queued /
claimed idle > 15 min, processing idle > 30 min, printing / fallback_* idle > 30 min (progress events renew the lease via
`updated_at`) -> `requires_manual_review`, open device attempts flagged `manual_review`; terminal orders still holding a
PIN -> PIN released. `uncollectedTo: 'refund_pending'` is opt-in and only for provably unstarted orders. Never reprints,
never completes. Idempotent.

## Manual review resolution

`POST /api/admin/jobs/[id]` `{ action: 'resolve_review', resolution: 'printed' | 'not_printed', note }`
(`jobs.manage`): `printed` -> `completed` (blocked if any refund exists), `not_printed` -> `failed` (then refund as usual).
