"use client";

import { useSearchParams } from "next/navigation";
import { useState } from "react";
import { presetRange, type Range } from "../ui";
import { api, qs, useApi, useCan, useDebounced } from "@/lib/client";
import { dateTime, inr, relTime } from "@/lib/format";
import { PayBadge, paymentBadge, RefundBadge, type Row } from "../domain";
import { Button, Card, DataTable, EmptyState, KV, Modal, MoreDetails, Notice, PageHeader, Pagination, SearchInput, Segmented, Select, Stat, StaleBanner, Tabs, UpdatedAt, usePage, useUi, type Col, type SortState } from "../ui";
import { JobDrawer } from "./job-drawer";

type Tab = "transactions" | "refunds";
const SIZE = 20;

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
    if (!(await confirm({ title: "Check this refund?", message: "PrintBar asks Cashfree if the money has reached the customer.", confirmLabel: "Check now", tone: "primary" }))) return;
    setBusy(r.key);
    try { const res = await api<Row>("/api/admin/refunds", { method: "POST", body: { action: "reconcile", id: r.id, ledger: r.ledger } }); toast(res.refund.status === "failed" ? "error" : "success", res.message); reload(); } catch (e) { toast("error", (e as Error).message); } finally { setBusy(null); }
  };

  const runBulk = async (kind: "reconciliation" | "refund-sync") => {
    const meta = kind === "reconciliation"
      ? { url: "/api/admin/reconciliation", title: "Check unpaid orders?", message: "PrintBar asks Cashfree about every order that is not paid yet and corrects the list. No money moves.", label: "Check now", done: "Payment check" }
      : { url: "/api/admin/refunds/sync", title: "Check refunds?", message: "PrintBar asks Cashfree about every order paid in the last 60 days, so refunds made in Cashfree show here too. No new refund is made.", label: "Check now", done: "Refund check" };
    if (!(await confirm({ title: meta.title, message: meta.message, confirmLabel: meta.label, tone: "primary" }))) return;
    setBusy(kind);
    try {
      const r = await api<Row>(meta.url, { method: "POST", body: {} });
      const lines = kind === "reconciliation"
        ? [`Orders checked: ${r.totalChecked ?? "not known"}`, `Corrected: ${r.totalReconciled ?? "not known"}`, `Payment failed: ${r.totalMarkedFailed ?? "not known"}`]
        : [`Orders checked: ${r.details?.checked ?? "not known"}`, `Updated: ${r.syncedCount ?? "not known"}`, ...(r.details?.failed ? [`Could not be checked: ${r.details.failed}`] : [])];
      setReport({ title: `${meta.done} finished`, lines });
      reload();
    } catch (e) { toast("error", (e as Error).message); } finally { setBusy(null); }
  };

  const payCols: Col<Row>[] = [
    { key: "amount", header: "Amount", sort: "amount", primary: true, render: (p) => <div><p className="text-[18px] font-semibold tabular text-ink">{inr(p.amountPaise)}</p>{p.refundedPaise > 0 && <p className="text-[14px] text-mute">{inr(p.refundedPaise)} returned</p>}</div> },
    { key: "status", header: "Payment", secondary: true, render: (p) => <PayBadge s={paymentBadge(p)} /> },
    { key: "created", header: "When", sort: "created", render: (p) => <span title={dateTime(p.createdAt)} className="whitespace-nowrap">{relTime(p.createdAt)}</span> },
    { key: "method", header: "Paid by", render: (p) => <span className="uppercase">{p.method ?? <span className="normal-case text-mute">Not paid</span>}</span> },
    { key: "order", header: "Order number", hideOnCard: true, render: (p) => <span className="text-ink/75">{p.jobId}</span> },
  ];
  const refCols: Col<Row>[] = [
    { key: "amount", header: "Amount", primary: true, render: (r) => <div className="min-w-0"><p className="text-[18px] font-semibold tabular text-ink">{inr(r.amountPaise)}</p><p className="max-w-[18rem] truncate text-[14px] text-mute">{r.reason}</p></div> },
    { key: "status", header: "Refund", secondary: true, render: (r) => <RefundBadge s={r.status} /> },
    { key: "created", header: "When", render: (r) => <span className="whitespace-nowrap" title={dateTime(r.createdAt)}>{relTime(r.createdAt)}</span> },
    { key: "job", header: "Order number", render: (r) => <span className="text-ink/75">{r.jobId}</span> },
    { key: "by", header: "Returned by", hideBelow: "lg", render: (r) => r.initiatedBy ?? "Not known" },
    { key: "act", header: "", render: (r) => ((r.status === "requested" || r.status === "processing") && can("refunds.manage") ? <Button size="sm" loading={busy === r.key} onClick={(e) => { e.stopPropagation(); void reconcileRefund(r); }}>Check</Button> : null) },
  ];

  return (
    <div className="space-y-6">
      <PageHeader title="Money" subtitle="What customers paid and what you returned to them."
        actions={<>
          <Segmented label="Period" value={preset} onChange={setPreset} options={[{ value: "today", label: "Today" }, { value: "7d", label: "7 days" }, { value: "30d", label: "30 days" }]} />
          <UpdatedAt updatedAt={pay.updatedAt} refreshing={pay.refreshing} onRefresh={reload} failed={!!pay.error} />
        </>} />
      <StaleBanner error={pay.error} updatedAt={pay.updatedAt} retry={pay.reload} />
      {gw && !gw.configured && <Notice tone="warn" title="Cashfree is not connected">Refunds are only written down. No money moves until Cashfree is connected on the server.</Notice>}
      {gw?.configured && gw.environment !== "production" && <Notice tone="warn" title="Test payments">Cashfree is in test mode. These payments are not real money.</Notice>}

      <div className="grid grid-cols-2 gap-3 md:gap-5 lg:grid-cols-4">
        <Stat label="Customers paid" value={inr(s?.okPaise)} note={`${s?.okCount ?? 0} payments`} onClick={() => jump("transactions", "success")} />
        <Stat label="Cashfree fee" value={inr(s?.feesPaise)} note="Cashfree keeps this for handling payments" />
        <Stat label="Money returned" value={inr(rs?.donePaise)} note={`${rs?.doneCount ?? 0} refunds since you started`} onClick={() => jump("refunds", "success")} />
        <Stat label="Refunds on the way" value={inr(rs?.activePaise)} tone={rs?.activeCount ? "warn" : "neutral"} note={rs?.activeCount ? `${rs.activeCount} waiting for Cashfree` : "None waiting"} onClick={() => jump("refunds", "")} />
      </div>

      <Tabs<Tab> label="Money views" value={tab} onChange={changeTab} tabs={[{ value: "transactions", label: "Payments" }, { value: "refunds", label: "Money returned", badge: rs?.activeCount || undefined }]} />
      <div className="flex flex-col gap-3 md:flex-row md:items-center">
        <SearchInput value={q} onChange={setQ} placeholder={tab === "transactions" ? "Search order or payment number" : "Search order or refund number"} />
        <Select aria-label="Show" value={status} onChange={(e) => setStatus(e.target.value)} className="md:w-52">
          <option value="">Show all</option>
          {tab === "transactions" ? <><option value="success">Paid</option><option value="pending">Not paid</option><option value="failed">Payment failed</option><option value="refunded">Money returned</option></> : <><option value="requested">Asked</option><option value="processing">On the way</option><option value="success">Returned</option><option value="failed">Failed</option></>}
        </Select>
        {tab === "transactions" && <Select aria-label="Paid by" value={method} onChange={(e) => setMethod(e.target.value)} className="md:w-52"><option value="">UPI, card, any</option><option value="upi">UPI</option><option value="card">Card</option><option value="netbanking">Netbanking</option><option value="wallet">Wallet</option></Select>}
      </div>
      <Card padded={false}>
        {tab === "transactions" ? (
          <>
            <DataTable caption="Payments" rows={pay.data?.rows} cols={payCols} rowKey={(p) => p.id} loading={pay.loading} error={pay.error} retry={pay.reload} sort={sort} onSort={setSort} onRowClick={setOpenPay} rowLabel={(p) => `Open payment for order ${p.jobId}`} empty={<EmptyState icon="wallet" title="No payments here" hint="Choose a longer period or clear the search." />} />
            {pay.data && <Pagination page={pay.data.page} size={pay.data.size} total={pay.data.total} onPage={setPage} />}
          </>
        ) : (
          <>
            <DataTable caption="Money returned" rows={ref.data?.rows} cols={refCols} rowKey={(r) => r.key} loading={ref.loading} error={ref.error} retry={ref.reload} onRowClick={(r) => setOpenJob(r.jobId)} rowLabel={(r) => `Open order for refund ${r.refundRef}`} empty={<EmptyState icon="undo" title="No money returned" />} />
            {ref.data && <Pagination page={ref.data.page} size={ref.data.size} total={ref.data.total} onPage={setPage} />}
          </>
        )}
      </Card>
      <p className="text-[15px] leading-relaxed text-ink/70">To return money to a customer, press the payment, then Open order, then Return the money.</p>
      {can("refunds.manage") && (
        <Card title="Does something look wrong?" subtitle="Ask Cashfree again and correct the list. No money moves.">
          <div className="flex flex-wrap gap-2">
            <Button size="sm" icon="refresh" loading={busy === "reconciliation"} onClick={() => void runBulk("reconciliation")}>Check unpaid orders</Button>
            <Button size="sm" icon="refresh" loading={busy === "refund-sync"} onClick={() => void runBulk("refund-sync")}>Check refunds</Button>
          </div>
        </Card>
      )}

      <Modal open={!!openPay} onClose={() => setOpenPay(null)} title="Payment" size="md"
        footer={openPay && <><Button onClick={() => setOpenPay(null)}>Close</Button><Button variant="primary" onClick={() => { const j = openPay.jobId; setOpenPay(null); setOpenJob(j); }}>Open order</Button></>}>
        {openPay && (
          <div className="space-y-5">
            <div className="flex flex-wrap items-end justify-between gap-3 rounded-[22px] bg-paper p-5">
              <p className="text-[40px] font-semibold leading-none tracking-tight tabular">{inr(openPay.amountPaise)}</p>
              <PayBadge s={paymentBadge(openPay)} />
            </div>
            {openPay.failureReason && <Notice tone="bad" title="Why the payment failed">{openPay.failureReason}</Notice>}
            <dl className="grid grid-cols-2 gap-x-4 gap-y-4">
              <KV label="Order number">{openPay.jobId}</KV>
              <KV label="Paid by">{openPay.method ? String(openPay.method).toUpperCase() : "Not recorded"}</KV>
              <KV label="Paid on">{openPay.paidAt ? dateTime(openPay.paidAt) : "Not paid"}</KV>
              <KV label="Returned">{openPay.refundedPaise > 0 ? inr(openPay.refundedPaise) : "Nothing"}</KV>
            </dl>
            <MoreDetails>
              <dl className="grid grid-cols-2 gap-x-4 gap-y-4">
                <KV label="Cashfree order" mono>{openPay.orderId}</KV>
                <KV label="Cashfree payment" mono>{openPay.transactionId ?? "Not recorded"}</KV>
                <KV label="Cashfree fee">{openPay.status === "success" || openPay.status === "refunded" ? inr(openPay.feePaise) : "None"}</KV>
                <KV label="Order made">{dateTime(openPay.createdAt)}</KV>
                <KV label="Last checked with Cashfree">{openPay.reconciledAt ? dateTime(openPay.reconciledAt) : "Never"}</KV>
                <KV label="Customer sees">{openPay.customerStatus ?? "Not recorded"}</KV>
              </dl>
            </MoreDetails>
          </div>
        )}
      </Modal>

      <Modal open={!!report} onClose={() => setReport(null)} title={report?.title ?? ""} size="sm" footer={<Button variant="primary" onClick={() => setReport(null)}>Done</Button>}>
        <ul className="space-y-1 text-[15px] text-ink/80">{report?.lines.map((l) => <li key={l}>{l}</li>)}</ul>
      </Modal>

      <JobDrawer id={openJob} onClose={() => setOpenJob(null)} onChanged={reload} />
    </div>
  );
}
