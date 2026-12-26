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
`payments/webhook/handler.ts`, `server/refunds.ts`, `cleanup.ts`.

`paid -> pin_accepted` is written by `POST /api/kiosk/jobs/[orderId]`, the kiosk's "Continue to print" button. A correct PIN
(`kiosk/verify-pin`) only shows the order: it stays `paid`, prints nothing, and its PIN keeps working.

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

Mechanics (hotfix R1/R2/R3):
- `listCandidates` evaluates the policy predicates in SQL (paid only when `expires_at < now`; pin_accepted/queued/claimed
  idle > unstartedLease; processing idle > processingLease; printing/fallback_* idle > printingLease; settled/parked
  rows still holding a PIN), most urgent first (stuck in-flight, stuck unstarted, PIN holders, expired uncollected),
  `maxPerRun` rows per page, up to `maxPages` pages, rows already examined in the run excluded. Waiting paid orders can
  no longer fill the page.
- The list is only a snapshot. Per order, ONE transaction: `SELECT ... FOR UPDATE`, `decideSweep` again on the locked
  row (status, updated_at, CUPS job, pages), then flag open attempts, compare-and-set (status AND `updated_at` equal to
  the locked value) and write the audit row. A job that progressed between snapshot and lock is left alone; any failure
  rolls the status change, attempt flags and audit back together. Mirrors are refreshed after COMMIT.
- Single-flight: the sweep takes a lease on the settings row `orders.sweep` (atomic INSERT .. ON CONFLICT .. WHERE
  updated_at < now() - lease), so the cron path and the in-process scheduler cannot overlap; a crashed holder's lease
  expires after `leaseMs` (5 min). A run that finds the lease held returns `leaseHeld: true` and does nothing.

## PIN semantics

`ACTIVE_PIN_STATUSES` = paid, pin_accepted, queued, claimed, processing, printing, fallback_pending, fallback_printing.
`failed` does NOT hold a PIN: entering it releases the PIN and the sweeper releases any PIN found on a failed row.
`orders_active_pin_uidx` (drizzle/manual/payments-001 and drizzle/0003) currently still lists `failed` in its predicate.
That is a deliberately kept, harmless superset (failed rows carry no PIN by transition; extra statuses only make the index
stricter). NOT changed: narrowing the predicate needs DROP + CREATE of a live unique index (a window with no PIN
uniqueness) and would edit the already-applied 0003 migration, for no behavioural gain. If ever wanted, ship it as a new
guarded manual step (create the narrower index under a new name CONCURRENTLY, then drop the old one); rollback = re-create
the superset predicate.

## Writers that stay outside `transitionOrder` (and why)
`settleOnce` / `markOrderPaid` (payable -> paid + PIN issue) keep their single guarded UPDATE (`status IN PAYABLE`) so the
PIN-issuing CAS and the active-PIN unique-index retry are unchanged. They write the audit row
(`kind = order_transition`, `reason = payment_settled`, `details.pinIssued`) via `settlementAudit` in the SAME transaction,
only when the UPDATE actually transitioned (never on the no-op path; rolled back with the PIN on a collision).
`markPaymentFailed` and cleanup `expireUnpaid` go through `transitionOrder` with from-guards.

## PIN lockout accounting
`countRecentPinFailures` counts `failed_not_found` plus `attempt_reserved` rows older than 2 minutes (a request that
crashed after reserving its slot and never finalised). Fresh reservations are in flight and not counted. The per-device
reservation bound in verify-pin remains the primary limiter.

## Device `fail` guard

`fail` with `manualReview=false` is an automatic failure (+ refund) only when the order is provably unprinted. The server
forces `requires_manual_review` (no automatic refund, attempts flagged `manual_review`) when any non-verified attempt has
a bound CUPS job or confirmed pages, or the agent reports `pagesPrinted > 0` (`failNeedsManualReview`).

## Refund lock order (`src/lib/refunds.ts`)

Every transaction there locks `print_jobs` -> `payments` -> `orders` -> `refunds` (in `applyRefundStatus` the refund row
is read unlocked first only to learn its job/payment ids, then locked last and re-read).

## Manual review resolution

`POST /api/admin/jobs/[id]` `{ action: 'resolve_review', resolution: 'printed' | 'not_printed', note }`
(`jobs.manage`): `printed` -> `completed` (blocked if any refund exists), `not_printed` -> `failed` (then refund as usual).
