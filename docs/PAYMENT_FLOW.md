# PrintBar payment flow (Cashfree)

Code: `src/lib/server/payments-core.ts` (pure, tested), `cashfree.ts` (HTTP client), `reconciliation.ts`,
`refunds.ts`, `src/app/api/payments/*`, `src/components/print/PaymentSheet.tsx`.
Tests: `tests/payments_*.test.js`, `tests/payment_flow.test.js`, `tests/refunds.test.js`.

## Cashfree docs used (checked 2026-12)

| Capability | URL |
|---|---|
| Create Order (order_id unique, 409 `order_already_exists`, `x-idempotency-key` is a UUID) | https://www.cashfree.com/docs/api-reference/payments/latest/orders/create |
| Get Order (`order_status` ACTIVE/PAID/EXPIRED/TERMINATION_REQUESTED/TERMINATED, returns `payment_session_id`) | https://www.cashfree.com/docs/api-reference/payments/latest/orders/get |
| Get Payments for an Order | https://www.cashfree.com/docs/api-reference/payments/latest/payments/get-payments-for-order |
| Order Pay (UPI `link` intent, `qrcode`; needs S2S flag; cards need PCI DSS) | https://www.cashfree.com/docs/api-reference/payments/latest/payments/order-pay |
| Webhook signature (`x-webhook-signature`, `x-webhook-timestamp`, HMAC-SHA256 base64 over timestamp + raw body, no separator) | https://www.cashfree.com/docs/payments/online/webhooks/signature-verification |
| Webhook payloads | https://www.cashfree.com/docs/api-reference/payments/latest/payments/webhooks |
| Webhook overview (at-least-once, retries until HTTP 200) | https://www.cashfree.com/docs/payments/online/webhooks/overview |
| JS SDK checkout (`_modal`), "do not trust the client result" | https://www.cashfree.com/docs/payments/online/web/redirect |
| Create Refund (statuses SUCCESS, PENDING, PENDING_APPROVAL, CANCELLED, ONHOLD, REJECTED; `refund_id` 3-40 chars) | https://www.cashfree.com/docs/api-reference/payments/latest/refunds/create |

`x-api-version` stays pinned at `2023-08-01` (`CASHFREE_API_VERSION`). Webhook payloads are versioned per
endpoint in the dashboard; the latest version is 2026-01-01. Change both together, deliberately.

## Flow

1. Workspace creates the order (server prices it, `orders.amount_paise`).
2. `PaymentSheet` loads `GET /api/payments/status` for the server quote (pages, B&W vs colour, amount).
3. Pay -> `POST /api/payments/create-order`. The gateway `order_id` is the internal order id, so at most ONE
   gateway order exists per order. Refresh/retry/double-click: existing `cashfree_order_id` -> Get Order ->
   ACTIVE: reuse `payment_session_id`; PAID: verify+settle; EXPIRED/TERMINATED: `410 expired` (no second order).
   A 409 or a timeout on create also falls back to Get Order.
   The sheet does this as soon as it opens (and again every minute while it waits), so a tap pays at once.
4. The customer pays on PrintBar's own screen, drawn with Cashfree Elements (`src/components/print/UpiPay.tsx`): UPI app
   buttons on a phone, a UPI QR on a computer. `cashfree.pay()` is called directly inside the tap. Cards and other methods, or
   a browser where Elements cannot load, use the Cashfree modal. Elements need the domain whitelisted like the modal does, but
   not the S2S flag. `/api/payments/upi-session` (Order Pay) does need S2S approval and is not used by the sheet.
   While a payment is open the sheet polls about every second (`src/lib/payment-poll.ts`); the server asks Cashfree at most
   every 1.5 s per order.
5. Confirmation, whichever arrives first, all through one guarded settle (`settleConfirmedPayment`):
   signed webhook, `POST /api/payments/verify` / status poll (server asks Cashfree), reconciliation worker.
   Each requires gateway state SUCCESS, `payment_amount` == server paise exactly, currency present and INR.
6. Settle = one `UPDATE ... WHERE status IN (payable)`; only the winner issues the PIN and writes the payment row.
7. The sheet shows `success` only when the server says so, then navigates to the tracking page (PIN there).

## Webhooks

`/api/payments/webhook` (the `notify_url` we send) and `/api/webhooks/cashfree` (legacy) are two thin files that
both call `handleCashfreeWebhook` in `src/app/api/payments/webhook/handler.ts`. Either URL may be configured in the dashboard.
Checks, in order: secret present (503) -> signature over the raw body, timing-safe (401) -> timestamp within
`CASHFREE_WEBHOOK_TOLERANCE_SECONDS` (default 900, min 30) (401) -> JSON (400) -> event.
Payment SUCCESS: order lookup by `data.order.order_id`; optional `cf_order_id` must equal the stored one;
amount (payment + order) exact paise; currency INR; then settle. Not payable + a different payment id ->
`duplicate_or_late_payment` audit row (customer charged twice / paid a dead order: refund candidate).
FAILED/USER_DROPPED are per-attempt (order stays payable; a later SUCCESS still settles). Errors in our stores -> 500 so Cashfree retries.
Open item (unchecked): whether a Cashfree retry re-signs with a fresh timestamp. If it re-sends the original, a retry later than the
tolerance gets 401 and the reconciliation worker is the backstop. Dedupe does not depend on the `x-idempotency-key` header (absent in 2023-08-01).

## Refunds

Stores: `refund_transactions` (+ `orders.refunded_amount`) and the admin `refunds` table. The webhook updates both.
Refund state is monotonic (done is never downgraded); `refunded_amount` is the SUM of completed rows; order status becomes
`refunded` only when the sum reaches the order amount (partial refunds set `refund_status=PARTIALLY_REFUNDED`).
Refund ids are deterministic (`ref_<order>_<attempt>`); the idempotency key is a UUID derived from it. Sync uses the merchant
`refund_id` (the stored `cashfree_refund_id` may be Cashfree's numeric id).

## Simulation

Only when `NODE_ENV != production` AND `ALLOW_PAYMENT_SIMULATION=true` (`isSimulationEnabled`). Browser flags cannot enable it.

## Configuration

`CASHFREE_CLIENT_ID/SECRET`, `CASHFREE_WEBHOOK_SECRET`, `CASHFREE_ENV`, `APP_BASE_URL` (https in production),
`CASHFREE_ORDER_PAY_UPI=true` (opt-in direct UPI; needs Cashfree's S2S flag, otherwise leave unset).

## Needs real sandbox credentials (BLOCKED_EXTERNAL)

Order Pay QR/intent response shapes; webhook retry timestamps; modal checkout in a browser; real refund statuses;
the hosted `checkoutUrlFor` fallback URL (unchecked against current docs).

## Payable window and gateway expiry (lane G1)

Unpaid documents are deleted within 30 minutes, so an order must not stay payable longer. `create-order` sets
`order_expiry_time = min(now + 20 min, orders.created_at + 30 min)` (`gatewayExpiryFor`). With under 2 minutes of window left
(PrintBar policy, not a Cashfree rule) no gateway order is created (`410 expired`). An existing gateway order that is still ACTIVE
after created_at + 30 min is answered `410` and closed with Terminate Order (`PATCH /orders/{id}` `{"order_status":"TERMINATED"}`,
best effort, audited as `payable_window_elapsed`). Docs: Create Order (`order_expiry_time`: "Customers will not be able to make the
payment beyond the time specified here"; no min/max stated) and https://www.cashfree.com/docs/api-reference/payments/latest/orders/terminate
(asynchronous: TERMINATION_REQUESTED -> TERMINATED; an order with a payment that already succeeded "might not get terminated").
Not verified: that API version 2023-08-01 serves the same PATCH; any Cashfree-side minimum expiry (sandbox). Cashfree documents no call
to change the expiry of an existing order, so an order whose session was opened with a later expiry (pre-hotfix) is terminated, not shortened.

## Refunds in the admin console

- Every admin figure and list reads both stores through `src/lib/server/refund-ledger.ts`. Never query `refunds` alone.
- Revenue = payments with status `success` or `refunded`; refunds are subtracted separately (net revenue).
- `src/lib/server/refund-gateway.ts` records what Cashfree reports (webhook, scheduler, admin buttons). Refunds made in the
  Cashfree dashboard are added to `refund_transactions` with `initiated_by = cashfree_dashboard`. A refund of a second,
  duplicate payment (`cf_payment_id` differs from the order's) is not recorded against the order.
- The cleanup scheduler asks Cashfree about open refunds on every tick and about all orders paid in the last 14 days hourly.
- Cashfree's API takes our `PB-YYYY-NNNNN` order id. `payments.order_id` holds the numeric `cf_order_id`, which it rejects.

## Refund ledgers (lane G1)

Status vocabulary: `REFUND_REQUESTED | REFUND_PROCESSING | REFUNDED | REFUND_FAILED | REFUND_REQUIRES_REVIEW` (rows) and
`NOT_REQUIRED | ... | PARTIALLY_REFUNDED` (`orders.refund_status`). ACTIVE = REQUESTED, PROCESSING, REQUIRES_REVIEW, which equals the
partial unique index `rt_one_active_per_order_uidx` (asserted by tests/payment_hotfix_g1.test.js). Legacy `PENDING`/`SUCCESS` rows are
still read but the index does not cover them. One active refund per order across BOTH ledgers: `initiateRefund` (admin) blocks on a
live `refund_transactions` row; `executeOrderRefund` blocks on an in-flight admin refund or a live row of another amount.
`mapRefundStatus` (admin) uses `normaliseRefundStatus` (REJECTED/CANCELLED = failed; ONHOLD/PENDING_APPROVAL = processing).
`orders.refunded_amount` sums completed refunds of both ledgers. Order status moves (refund_pending / refunded / failed on a partial
completion / requires_manual_review) go through `transitionOrder`. Refund money is prorated from the paid paise, never from
`orders.rate_applied` (integer rupees); the refundable rupee figure is floored and capped at floor(paid paise / 100).

## Kiosk PIN, status token (lane G1)

`verify-pin` reserves its attempt slot (advisory-locked, per device) before the lookup, fails closed (503), never locks an order, and
answers every miss with the same 404. `GET /api/payments/status` takes the order token as `Authorization: Bearer` (the query `?k=`
form works for one release) and sends `Referrer-Policy: no-referrer`.
