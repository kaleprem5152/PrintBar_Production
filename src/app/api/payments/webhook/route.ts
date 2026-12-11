/**
 * POST /api/payments/webhook: Cashfree payment + refund webhooks (notify_url sent with every order).
 * All logic lives in ./handler.ts, shared with /api/webhooks/cashfree.
 */
import "server-only";
import { handleCashfreeWebhook } from "./handler";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function POST(req: Request) {
  return handleCashfreeWebhook(req);
}
