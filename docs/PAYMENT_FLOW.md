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
4. The customer pays in the Cashfree modal (or, if enabled, UPI app/QR via `/api/payments/upi-session`).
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
