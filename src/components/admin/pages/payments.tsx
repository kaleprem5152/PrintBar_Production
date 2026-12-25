"use client";

import { useSearchParams } from "next/navigation";
import { useState } from "react";
import { presetRange, type Range } from "../ui";
import { api, qs, useApi, useCan, useDebounced } from "@/lib/client";
import { dateTime, inr, relTime } from "@/lib/format";
import { PayBadge, paymentBadge, RefundBadge, type Row } from "../domain";
import { Badge, Button, Card, DataTable, EmptyState, KV, KindTag, Modal, Notice, PageHeader, Pagination, SearchInput, Segmented, Select, Stat, StaleBanner, Tabs, UpdatedAt, usePage, useUi, type Col, type SortState } from "../ui";
import { JobDrawer } from "./job-drawer";

type Tab = "transactions" | "refunds";
const SIZE = 20;
const UNAVAILABLE = <span className="text-slate-400">Unavailable</span>;

export default function Payments() {
  const sp = useSearchParams();
  const can = useCan();
  const { toast, confirm } = useUi();
  const [tab, setTab] = useState<Tab>(sp.get("tab") === "refunds" ? "refunds" : "transactions");
  const [status, setStatus] = useState(sp.get("status") ?? "");
  const [openJob, setOpenJob] = useState<string | null>(null);
  const [openPay, setOpenPay] = useState<Row | null>(null);
  const [q, setQ] = useState("");
  const [method, setMethod] = useState("");
  const [sort, setSort] = useState<SortState>({ key: "created", dir: "desc" });
  const [preset, setPreset] = useState<"today" | "7d" | "30d">("30d");
  const range: Range = presetRange(preset);
  const dq = useDebounced(q);
  const [busy, setBusy] = useState<string | number | null>(null);
  const [report, setReport] = useState<{ title: string; lines: string[] } | null>(null);
  const [page, setPage] = usePage(JSON.stringify([dq, status, method, preset, sort, tab]));

  // Summary + transactions share one endpoint; on the refunds tab only the summary is needed (size=1).
  const pay = useApi<Row>(`/api/admin/payments${tab === "transactions" ? qs({ q: dq, status, method, page, size: SIZE, sort: sort.key, dir: sort.dir, from: range.from, to: range.to }) : qs({ from: range.from, to: range.to, size: 1 })}`, { interval: 20000 });
  const ref = useApi<Row>(tab === "refunds" ? `/api/admin/refunds${qs({ q: dq, status, page, size: SIZE })}` : null, { interval: 20000 });
  const reload = () => { pay.reload(); ref.reload(); };
  const s = pay.data?.summary;
  const rs = pay.data?.refundSummary;
  const gw = pay.data?.gateway;
  const changeTab = (t: Tab) => { setTab(t); setStatus(""); setQ(""); };
  const jump = (t: Tab, st: string) => { setTab(t); setStatus(st); setQ(""); };

  const reconcileRefund = async (r: Row) => {
    if (!(await confirm({ title: "Reconcile this refund?", message: "Asks Cashfree for the refund's current state and records it. This can move the refund to Refunded or Failed.", confirmLabel: "Reconcile", tone: "primary" }))) return;
    setBusy(r.key);
    try { const res = await api<Row>("/api/admin/refunds", { method: "POST", body: { action: "reconcile", id: r.id, ledger: r.ledger } }); toast(res.refund.status === "failed" ? "error" : "success", res.message); reload(); } catch (e) { toast("error", (e as Error).message); } finally { setBusy(null); }
  };

  const runBulk = async (kind: "reconciliation" | "refund-sync") => {
    const meta = kind === "reconciliation"
      ? { url: "/api/admin/reconciliation", title: "Reconcile pending payments?", message: "Checks every pending order with Cashfree and updates payment and job state. Safe to repeat.", label: "Run reconciliation", done: "Payment reconciliation" }
      : { url: "/api/admin/refunds/sync", title: "Sync refunds with Cashfree?", message: "Asks Cashfree about every order paid in the last 60 days and records its refunds, including ones made in the Cashfree dashboard. No new refund is created.", label: "Sync refunds", done: "Refund sync" };
    if (!(await confirm({ title: meta.title, message: meta.message, confirmLabel: meta.label, tone: "primary" }))) return;
    setBusy(kind);
    try {
      const r = await api<Row>(meta.url, { method: "POST", body: {} });
      const lines = kind === "reconciliation"
        ? [`Checked: ${r.totalChecked ?? "unknown"}`, `Reconciled: ${r.totalReconciled ?? "unknown"}`, `Marked failed: ${r.totalMarkedFailed ?? "unknown"}`]
        : [`Orders checked: ${r.details?.checked ?? "unknown"}`, `Updated: ${r.syncedCount ?? "unknown"}`, ...(r.details?.failed ? [`Could not be checked: ${r.details.failed}`] : [])];
      setReport({ title: `${meta.done} finished`, lines });
      reload();
    } catch (e) { toast("error", (e as Error).message); } finally { setBusy(null); }
  };

  const payCols: Col<Row>[] = [
    { key: "order", header: "Order reference", primary: true, render: (p) => <div className="min-w-0"><p className="font-mono text-xs font-medium text-slate-900">{p.jobId}</p><p className="truncate font-mono text-xs text-slate-500">{p.transactionId ? `Cashfree ${p.transactionId}` : "No gateway reference"}</p></div> },
    { key: "amount", header: "Amount", sort: "amount", align: "right", secondary: true, render: (p) => <span className="font-medium tabular">{inr(p.amountPaise)}</span> },
    { key: "status", header: "Status", render: (p) => <PayBadge s={paymentBadge(p)} /> },
    { key: "method", header: "Method", render: (p) => <span className="text-[13px] uppercase">{p.method ?? "None"}</span> },
    { key: "fee", header: "Gateway fee", sort: "fee", align: "right", hideBelow: "lg", render: (p) => <span className="tabular">{p.status === "success" || p.status === "refunded" ? inr(p.feePaise) : "None"}</span> },
    { key: "refund", header: "Refunded", render: (p) => (p.refundedPaise > 0 ? <Badge tone="accent">{inr(p.refundedPaise)}</Badge> : <span className="text-slate-400">None</span>) },
    { key: "err", header: "Gateway error", hideBelow: "xl", render: (p) => <span className="line-clamp-1 max-w-[14rem] text-xs text-red-700">{p.failureReason ?? ""}</span> },
    { key: "created", header: "Created", sort: "created", render: (p) => <span title={dateTime(p.createdAt)} className="whitespace-nowrap text-xs text-slate-500">{relTime(p.createdAt)}</span> },
  ];
  const refCols: Col<Row>[] = [
    { key: "ref", header: "Refund reference", primary: true, render: (r) => <div className="min-w-0"><p className="font-mono text-xs font-medium text-slate-900">{r.refundRef}</p><p className="max-w-[18rem] truncate text-xs text-slate-500">{r.reason}</p></div> },
    { key: "status", header: "Status", secondary: true, render: (r) => <RefundBadge s={r.status} /> },
    { key: "amount", header: "Amount", align: "right", render: (r) => <span className="font-medium tabular">{inr(r.amountPaise)} <span className="text-xs font-normal text-slate-400">{r.type}</span></span> },
    { key: "job", header: "Job", render: (r) => <span className="font-mono text-xs">{r.jobId}</span> },
    { key: "gw", header: "Gateway reference", hideBelow: "lg", render: (r) => <div className="text-xs"><p className="font-mono">{r.gatewayRefundId ?? "Not submitted"}</p><p className="max-w-[14rem] truncate text-slate-500">{r.gatewayMessage ?? r.gatewayStatus ?? ""}</p></div> },
    { key: "by", header: "Initiated by", hideBelow: "lg", render: (r) => <span className="text-[13px]">{r.initiatedBy ?? "Unknown"}</span> },
    { key: "created", header: "Created", render: (r) => <span className="whitespace-nowrap text-xs text-slate-500" title={dateTime(r.createdAt)}>{relTime(r.createdAt)}</span> },
    { key: "act", header: "Action", render: (r) => ((r.status === "requested" || r.status === "processing") && can("refunds.manage") ? <Button size="sm" icon="refresh" loading={busy === r.key} onClick={(e) => { e.stopPropagation(); void reconcileRefund(r); }}>Reconcile</Button> : null) },
  ];

  return (
    <div className="space-y-4">
      <PageHeader title="Payments and refunds" subtitle="Cashfree transactions, refund workflow and reconciliation. Gateway secrets are never shown."
        actions={<>
          {can("refunds.manage") && <>
            <Button size="sm" icon="refresh" loading={busy === "reconciliation"} onClick={() => void runBulk("reconciliation")}>Reconcile pending payments</Button>
            <Button size="sm" icon="refresh" loading={busy === "refund-sync"} onClick={() => void runBulk("refund-sync")}>Sync refunds</Button>
          </>}
          <UpdatedAt updatedAt={pay.updatedAt} refreshing={pay.refreshing} onRefresh={reload} failed={!!pay.error} />
        </>} />
      <StaleBanner error={pay.error} updatedAt={pay.updatedAt} retry={pay.reload} />
      {gw && (gw.configured
        ? <Notice tone="good" title={`Cashfree connected (${gw.environment})`}>Credentials are held server-side. A refund is recorded as complete only after gateway confirmation.</Notice>
        : <Notice tone="warn" title="Cashfree is not configured on this backend">Refunds are recorded as Requested and nothing is sent to the gateway or marked successful until credentials are set.</Notice>)}

      <div className="flex flex-wrap items-center gap-3">
        <Segmented label="Period" value={preset} onChange={setPreset} options={[{ value: "today", label: "Today" }, { value: "7d", label: "7 days" }, { value: "30d", label: "30 days" }]} />
        <span className="text-xs text-slate-500">Payment figures cover the period. Refund totals are all-time.</span>
      </div>
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-3 xl:grid-cols-6">
        <Stat label="Successful" kind={<KindTag kind="historical" text="period" />} value={inr(s?.okPaise)} note={`${s?.okCount ?? 0} payments, before refunds`} onClick={() => jump("transactions", "success")} />
        <Stat label="Pending" kind={<KindTag kind="historical" text="period" />} value={inr(s?.pendingPaise)} tone={s?.pendingCount ? "warn" : "neutral"} note={`${s?.pendingCount ?? 0} payments`} onClick={() => jump("transactions", "pending")} />
        <Stat label="Failed" kind={<KindTag kind="historical" text="period" />} value={inr(s?.failedPaise)} note={`${s?.failedCount ?? 0} payments`} onClick={() => jump("transactions", "failed")} />
        <Stat label="Gateway fees" kind={<KindTag kind="historical" text="period" />} value={inr(s?.feesPaise)} note="On successful payments" />
        <Stat label="Refunds in flight" kind={<KindTag kind="current" />} value={inr(rs?.activePaise)} tone={rs?.activeCount ? "warn" : "neutral"} note={`${rs?.activeCount ?? 0} awaiting gateway`} onClick={() => jump("refunds", "")} />
        <Stat label="Refunded" kind={<KindTag kind="historical" text="all time" />} value={inr(rs?.donePaise)} note={`${rs?.doneCount ?? 0} confirmed`} onClick={() => jump("refunds", "success")} />
      </div>

      <Tabs<Tab> label="Payment views" value={tab} onChange={changeTab} tabs={[{ value: "transactions", label: "Transactions" }, { value: "refunds", label: "Refunds", badge: rs?.activeCount || undefined }]} />
      <Card padded={false}>
        <div className="flex flex-col gap-2 border-b border-slate-100 p-4 md:flex-row md:items-center">
          <SearchInput value={q} onChange={setQ} placeholder={tab === "transactions" ? "Search order, transaction, job or customer" : "Search refund reference, job or gateway ID"} />
          <div className="grid grid-cols-2 gap-2 md:flex">
            <Select aria-label="Status" value={status} onChange={(e) => setStatus(e.target.value)}>
              <option value="">All statuses</option>
              {tab === "transactions" ? <><option value="success">Paid</option><option value="pending">Pending</option><option value="failed">Failed</option><option value="refunded">Has refund</option></> : <><option value="requested">Requested</option><option value="processing">Processing</option><option value="success">Refunded</option><option value="failed">Failed</option></>}
            </Select>
            {tab === "transactions" && <Select aria-label="Method" value={method} onChange={(e) => setMethod(e.target.value)}><option value="">All methods</option><option value="upi">UPI</option><option value="card">Card</option><option value="netbanking">Netbanking</option><option value="wallet">Wallet</option></Select>}
          </div>
        </div>
        {tab === "transactions" ? (
          <>
            <DataTable caption="Payment transactions" rows={pay.data?.rows} cols={payCols} rowKey={(p) => p.id} loading={pay.loading} error={pay.error} retry={pay.reload} sort={sort} onSort={setSort} onRowClick={setOpenPay} rowLabel={(p) => `Open payment ${p.jobId}`} empty={<EmptyState icon="payments" title="No payments match" hint="Change the period, status or search." />} />
            {pay.data && <Pagination page={pay.data.page} size={pay.data.size} total={pay.data.total} onPage={setPage} />}
          </>
        ) : (
          <>
            <DataTable caption="Refunds" rows={ref.data?.rows} cols={refCols} rowKey={(r) => r.key} loading={ref.loading} error={ref.error} retry={ref.reload} onRowClick={(r) => setOpenJob(r.jobId)} rowLabel={(r) => `Open job for refund ${r.refundRef}`} empty={<EmptyState icon="undo" title="No refunds match" />} />
            {ref.data && <Pagination page={ref.data.page} size={ref.data.size} total={ref.data.total} onPage={setPage} />}
          </>
        )}
      </Card>
      <p className="text-xs text-slate-500">To issue a refund, open the payment, choose Open job, then Refund. Each refund is audited with reason, amount and administrator.</p>

      <Modal open={!!openPay} onClose={() => setOpenPay(null)} title={openPay ? `Payment ${openPay.jobId}` : "Payment"} size="lg"
        footer={openPay && <><Button onClick={() => setOpenPay(null)}>Close</Button><Button variant="primary" onClick={() => { const j = openPay.jobId; setOpenPay(null); setOpenJob(j); }}>Open job</Button></>}>
        {openPay && (
          <div className="space-y-4">
            <div className="flex flex-wrap items-center gap-2"><PayBadge s={paymentBadge(openPay)} />{openPay.refundedPaise > 0 && <Badge tone="accent">{inr(openPay.refundedPaise)} refunded</Badge>}</div>
            <dl className="grid grid-cols-2 gap-x-4 gap-y-3 md:grid-cols-3">
              <KV label="Cashfree order reference" mono>{openPay.orderId}</KV>
              <KV label="Cashfree payment reference" mono>{openPay.transactionId ?? "Not recorded"}</KV>
              <KV label="Job" mono>{openPay.jobId}</KV>
              <KV label="Amount">{inr(openPay.amountPaise)}</KV>
              <KV label="Method">{openPay.method ? String(openPay.method).toUpperCase() : "Not recorded"}</KV>
              <KV label="Gateway fee">{openPay.status === "success" || openPay.status === "refunded" ? inr(openPay.feePaise) : "None"}</KV>
              <KV label="Created">{dateTime(openPay.createdAt)}</KV>
              <KV label="Paid at">{openPay.paidAt ? dateTime(openPay.paidAt) : "Not paid"}</KV>
              <KV label="Settlement">{UNAVAILABLE}</KV>
              <KV label="Last reconciled">{openPay.reconciledAt ? dateTime(openPay.reconciledAt) : "Never"}</KV>
              <KV label="Reconciliation history">{UNAVAILABLE}</KV>
              <KV label="Customer sees">{openPay.customerStatus ?? "Not recorded"}</KV>
            </dl>
            {openPay.failureReason && <Notice tone="bad" title="Gateway error">{openPay.failureReason}</Notice>}
            <p className="text-xs text-slate-500">Settlement status and per-payment reconciliation history are not stored by the backend; only the time of the last reconciliation is.</p>
          </div>
        )}
      </Modal>

      <Modal open={!!report} onClose={() => setReport(null)} title={report?.title ?? ""} size="sm" footer={<Button variant="primary" onClick={() => setReport(null)}>Done</Button>}>
        <ul className="space-y-1 text-[13px] text-slate-700">{report?.lines.map((l) => <li key={l}>{l}</li>)}</ul>
      </Modal>

      <JobDrawer id={openJob} onClose={() => setOpenJob(null)} onChanged={reload} />
    </div>
  );
}
