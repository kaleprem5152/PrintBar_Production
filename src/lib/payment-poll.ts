/**
 * How often the payment sheet asks the server "is it paid yet?".
 *
 * The signed webhook is usually first, but it can lag. So right after the customer pays (or comes back from their
 * UPI app) the sheet asks often and lets the server ask Cashfree too; it slows down when nothing happens.
 * The server throttles the Cashfree part per order (/api/payments/status), so a short delay here is safe.
 */
export type PollPlan = { delayMs: number; gateway: boolean };

export function planPoll(s: {
  /** ms since the customer last tapped pay or returned to this page; null when they have not tried yet */
  sinceAttemptMs: number | null;
  /** ms since a QR code went on screen (it can be paid from another phone at any moment); null without one */
  sinceQrMs: number | null;
  /** the shown session countdown has run out */
  pastExpiry: boolean;
}): PollPlan {
  if (s.sinceAttemptMs !== null) {
    if (s.sinceAttemptMs < 60_000) return { delayMs: 1_000, gateway: true };
    if (s.sinceAttemptMs < 180_000) return { delayMs: 2_500, gateway: true };
    return { delayMs: 6_000, gateway: true };
  }
  if (s.sinceQrMs !== null) return { delayMs: s.sinceQrMs < 180_000 ? 2_000 : 5_000, gateway: true };
  if (s.pastExpiry) return { delayMs: 6_000, gateway: true };
  return { delayMs: 3_000, gateway: false };
}
