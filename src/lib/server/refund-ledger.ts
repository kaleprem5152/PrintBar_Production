import "server-only";
import { sql, type SQL } from "drizzle-orm";
import { db } from "@/db";

/**
 * One read model over BOTH refund stores, so every admin screen counts the same refunds:
 *   - `refunds`             : issued from the admin console ("admin" ledger)
 *   - `refund_transactions` : automatic refunds after a printer failure, and refunds made directly in the Cashfree
 *                             dashboard that PrintBar has picked up ("auto" ledger)
 * Admin pages used to read `refunds` only, so automatic refunds were missing from every list and total.
 * A refund is written to exactly one of the two stores, so UNION ALL never counts one twice.
 *
 * refund_transactions uses `timestamp` columns holding UTC; they are converted to timestamptz here.
 */
export const REFUND_LEDGER: SQL = sql.raw(`(
  select 'admin' as ledger, r.id, r.refund_ref, r.job_id, r.amount_paise::bigint as amount_paise, r.type, r.reason, r.status,
    r.gateway_refund_id, r.gateway_status, r.gateway_message, r.initiated_by, r.created_at, r.updated_at, r.completed_at
  from refunds r
  union all
  select 'auto', t.id, regexp_replace(t.idempotency_key, '^idemp_', ''), t.order_id,
    (case when t.status in ('REFUNDED','SUCCESS') then coalesce(t.completed_amount, t.requested_amount) else t.requested_amount end)::bigint * 100,
    case when t.requested_amount >= floor(coalesce(nullif(o.paid_amount_paise, 0), nullif(o.amount_paise, 0), o.amount * 100) / 100.0) then 'full' else 'partial' end,
    t.reason,
    case when t.status in ('REFUNDED','SUCCESS') then 'success'
         when t.status = 'REFUND_FAILED' then 'failed'
         when t.status in ('REFUND_PROCESSING','PENDING') then 'processing'
         else 'requested' end,
    case when t.cf_response is not null then t.cashfree_refund_id end,
    case when t.status in ('REFUNDED','SUCCESS') then 'SUCCESS' else t.cf_response->>'refundStatus' end,
    t.failure_reason,
    case when t.initiated_by = 'cashfree_dashboard' then 'Cashfree dashboard' when t.initiated_by like 'system%' then 'Automatic' else t.initiated_by end,
    t.created_at at time zone 'UTC', t.updated_at at time zone 'UTC', t.completed_at at time zone 'UTC'
  from refund_transactions t join orders o on o.order_id = t.order_id
)`);

export type LedgerRefund = {
  key: string;
  ledger: "admin" | "auto";
  id: number;
  refundRef: string;
  jobId: string;
  amountPaise: number;
  type: string;
  reason: string;
  status: string;
  gatewayRefundId: string | null;
  gatewayStatus: string | null;
  gatewayMessage: string | null;
  initiatedBy: string | null;
  createdAt: string;
  updatedAt: string;
  completedAt: string | null;
  customerRef: string | null;
};

export type RefundFilter = { jobId?: string; customerRef?: string; status?: string; q?: string; from?: Date; to?: Date };

const iso = (v: unknown) => (v == null ? null : new Date(v as string | Date).toISOString());
const text = (v: unknown) => (v == null ? null : String(v));

function whereOf(f: RefundFilter): SQL {
  const c: SQL[] = [];
  if (f.jobId) c.push(sql`l.job_id = ${f.jobId}`);
  if (f.customerRef) c.push(sql`j.customer_ref = ${f.customerRef}`);
  if (f.status) c.push(sql`l.status = ${f.status}`);
  if (f.from) c.push(sql`l.created_at >= ${f.from.toISOString()}::timestamptz`);
  if (f.to) c.push(sql`l.created_at < ${f.to.toISOString()}::timestamptz`);
  if (f.q) {
    const like = `%${f.q.replace(/[%_]/g, "")}%`;
    c.push(sql`(l.refund_ref ilike ${like} or l.job_id ilike ${like} or l.gateway_refund_id ilike ${like})`);
  }
  return c.length ? sql`where ${sql.join(c, sql` and `)}` : sql``;
}

export async function listRefunds(f: RefundFilter = {}, page: { limit: number; offset?: number } = { limit: 200 }): Promise<LedgerRefund[]> {
  const r = await db.execute(sql`select l.*, j.customer_ref from ${REFUND_LEDGER} l left join print_jobs j on j.id = l.job_id
    ${whereOf(f)} order by l.created_at desc, l.ledger, l.id desc limit ${page.limit} offset ${page.offset ?? 0}`);
  return (r.rows as Record<string, unknown>[]).map((x) => ({
    key: `${x.ledger}-${x.id}`,
    ledger: x.ledger as "admin" | "auto",
    id: Number(x.id),
    refundRef: String(x.refund_ref),
    jobId: String(x.job_id),
    amountPaise: Number(x.amount_paise),
    type: String(x.type),
    reason: String(x.reason),
    status: String(x.status),
    gatewayRefundId: text(x.gateway_refund_id),
    gatewayStatus: text(x.gateway_status),
    gatewayMessage: text(x.gateway_message),
    initiatedBy: text(x.initiated_by),
    createdAt: iso(x.created_at)!,
    updatedAt: iso(x.updated_at)!,
    completedAt: iso(x.completed_at),
    customerRef: text(x.customer_ref),
  }));
}

export async function countRefunds(f: RefundFilter = {}): Promise<number> {
  const r = await db.execute(sql`select count(*) n from ${REFUND_LEDGER} l left join print_jobs j on j.id = l.job_id ${whereOf(f)}`);
  return Number((r.rows[0] as { n?: unknown })?.n ?? 0);
}

/** All-time totals: waiting on the gateway, and confirmed. */
export async function refundTotals(): Promise<{ activeCount: number; activePaise: number; doneCount: number; donePaise: number }> {
  const r = await db.execute(sql`select
      count(*) filter (where status in ('requested','processing')) ac, coalesce(sum(amount_paise) filter (where status in ('requested','processing')),0) ap,
      count(*) filter (where status='success') dc, coalesce(sum(amount_paise) filter (where status='success'),0) dp
    from ${REFUND_LEDGER} l`);
  const x = r.rows[0] as Record<string, unknown>;
  return { activeCount: Number(x.ac), activePaise: Number(x.ap), doneCount: Number(x.dc), donePaise: Number(x.dp) };
}
