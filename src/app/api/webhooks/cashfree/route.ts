/**
 * POST /api/webhooks/cashfree: legacy URL kept so a Cashfree dashboard pointed here keeps
 * working. It is NOT a separate implementation: it delegates to the same verified handler
 * as /api/payments/webhook (signature, timestamp, amount, order binding, idempotent settle,
 * and both refund stores). See src/app/api/payments/webhook/handler.ts.
 */
import "server-only";
import { handleCashfreeWebhook } from "@/app/api/payments/webhook/handler";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function POST(req: Request) {
  return handleCashfreeWebhook(req);
}
