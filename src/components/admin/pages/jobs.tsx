"use client";

import { useSearchParams } from "next/navigation";
import { useMemo, useState } from "react";
import { presetRange, type Range } from "@/components/ui";
import { qs, useApi, useCan, useDebounced } from "@/lib/client";
import { dateTime, inr, relTime } from "@/lib/format";
import { JobBadge, ModeText, PayBadge, type Row } from "../domain";
import { deriveStatusChips, jobStatusLabel } from "../logic";
import { Badge, Button, Card, cx, DataTable, EmptyState, Field, FOCUS, Input, KV, Modal, Notice, PageHeader, Pagination, SearchInput, Select, StaleBanner, Tabs, UpdatedAt, usePage, type Col, type SortState } from "../ui";
import { JobDrawer } from "./job-drawer";

type Tab = "jobs" | "manual";
const PAGE_SIZE = 20;

export default function Jobs() {
  const sp = useSearchParams();
  const can = useCan();
  const [tab, setTab] = useState<Tab>(sp.get("tab") === "manual" ? "manual" : "jobs");
  const [q, setQ] = useState("");
  const [status, setStatus] = useState(sp.get("status") ?? "");
  const [payment, setPayment] = useState("");
  const [mode, setMode] = useState("");
  const [printer, setPrinter] = useState("");
  const [sort, setSort] = useState<SortState>({ key: "created", dir: "desc" });
  const [range, setRange] = useState<Range | null>(null);
  const [openId, setOpenId] = useState<string | null>(sp.get("job"));
  const dq = useDebounced(q);
  const [page, setPage] = usePage(JSON.stringify([dq, status, payment, mode, printer, range, sort]));

  const url = `/api/admin/jobs${qs({ q: dq, status, payment, mode, printer, page, size: PAGE_SIZE, sort: sort.key, dir: sort.dir, from: range?.from, to: range?.to })}`;
  const jobs = useApi<Row>(tab === "jobs" ? url : null, { interval: 20000 });
  const pr = useApi<Row>(can("printers.view") ? "/api/admin/printers" : null);
  const counts = useApi<Row>(tab === "jobs" ? "/api/admin/jobs?size=1" : null, { interval: 20000 });
  const chips = useMemo(() => deriveStatusChips(counts.data?.statusCounts ?? jobs.data?.statusCounts), [counts.data, jobs.data]);
  const statusOptions = chips.filter((c) => c.value);
  // A deep-linked status that currently has zero jobs must still be selectable/visible.
  const hasDeepStatus = status && !statusOptions.some((c) => c.value === status);
  const filtersActive = !!(q || status || payment || mode || printer || range);

  const cols: Col<Row>[] = [
    { key: "id", header: "Job", sort: "id", primary: true, render: (j) => <div className="min-w-0"><p className="font-mono text-xs font-medium text-slate-900">{j.id}</p><p className="max-w-[16rem] truncate text-xs text-slate-500">{j.fileName}</p></div> },
    { key: "status", header: "Status", sort: "status", secondary: true, render: (j) => <JobBadge s={j.status} /> },
    { key: "customer", header: "Customer ref", hideBelow: "lg", render: (j) => <span className="font-mono text-xs">{String(j.customerRef).slice(0, 14)}</span> },
    { key: "pages", header: "Pages", sort: "pages", render: (j) => <span className="tabular">{j.pages}{j.copies > 1 ? ` x${j.copies}` : ""}<span className="text-slate-400"> ({j.pagesPrinted} printed)</span></span> },
    { key: "mode", header: "Mode", render: (j) => <ModeText mode={j.colorMode} /> },
    { key: "amount", header: "Amount", sort: "amount", align: "right", render: (j) => <span className="font-medium tabular">{inr(j.amountPaise)}</span> },
    { key: "payment", header: "Payment", render: (j) => <PayBadge s={j.paymentStatus} /> },
    { key: "printer", header: "Printer", hideBelow: "lg", render: (j) => <span className="text-[13px]">{j.printerId ?? "None"}</span> },
    { key: "created", header: "Created", sort: "created", render: (j) => <span title={dateTime(j.createdAt)} className="whitespace-nowrap text-xs text-slate-500">{relTime(j.createdAt)}</span> },
  ];

  const reset = () => { setQ(""); setStatus(""); setPayment(""); setMode(""); setPrinter(""); setRange(null); };

  return (
    <div className="space-y-4">
      <PageHeader title="Print jobs" subtitle="Search, filter and act on jobs. Lists are paginated on the server." actions={tab === "jobs" ? <UpdatedAt updatedAt={jobs.updatedAt} refreshing={jobs.refreshing} onRefresh={jobs.reload} failed={!!jobs.error} /> : undefined} />
      <Tabs<Tab> label="Job views" value={tab} onChange={setTab} tabs={[{ value: "jobs", label: "All jobs" }, { value: "manual", label: "Manual review" }]} />

      {tab === "manual" ? <ManualReview onOpenJob={setOpenId} /> : (
        <>
          <StaleBanner error={jobs.error} updatedAt={jobs.updatedAt} retry={jobs.reload} />
          <div role="group" aria-label="Filter by status" className="no-scrollbar -mx-4 flex gap-1.5 overflow-x-auto px-4 md:mx-0 md:flex-wrap md:px-0">
            {(hasDeepStatus ? [...chips, { value: status, label: jobStatusLabel(status), count: 0 }] : chips).map((c) => (
              <button key={c.value || "all"} type="button" aria-pressed={status === c.value} onClick={() => setStatus(c.value)}
                className={cx("flex min-h-9 shrink-0 items-center gap-2 rounded-md px-3 text-[13px] font-medium ring-1 ring-inset", FOCUS, status === c.value ? "bg-slate-900 text-white ring-slate-900" : "bg-white text-slate-700 ring-slate-300 hover:bg-slate-50")}>
                {c.label}<span className={cx("tabular text-xs", status === c.value ? "text-slate-300" : "text-slate-500")}>{c.count}</span>
              </button>
            ))}
          </div>
          <p className="-mt-2 text-xs text-slate-500">Counts are all-time totals by status (current). The jobs table does not record manual-review or refund-in-progress orders as their own state; see the Manual review tab.</p>

          <Card padded={false}>
            <div className="space-y-3 border-b border-slate-100 p-4">
              <div className="flex flex-col gap-2 md:flex-row md:items-center">
                <SearchInput value={q} onChange={setQ} placeholder="Search job ID, customer ref or file" />
                <div className="grid grid-cols-2 gap-2 md:flex">
                  <Select aria-label="Status" value={status} onChange={(e) => setStatus(e.target.value)}><option value="">Any status</option>{hasDeepStatus && <option value={status}>{jobStatusLabel(status)}</option>}{statusOptions.map((c) => <option key={c.value} value={c.value}>{c.label}</option>)}</Select>
                  <Select aria-label="Payment status" value={payment} onChange={(e) => setPayment(e.target.value)}><option value="">Any payment</option><option value="pending">Pending</option><option value="success">Paid</option><option value="failed">Failed</option><option value="refunded">Refunded</option></Select>
                  <Select aria-label="Colour mode" value={mode} onChange={(e) => setMode(e.target.value)}><option value="">Any mode</option><option value="bw">B&amp;W</option><option value="color">Colour</option></Select>
                  <Select aria-label="Printer" value={printer} onChange={(e) => setPrinter(e.target.value)}><option value="">Any printer</option>{pr.data?.printers?.map((p: Row) => <option key={p.id} value={p.id}>{p.id}</option>)}</Select>
                </div>
              </div>
              <div className="flex flex-wrap items-end gap-3">
                <Field label="Created from"><Input type="date" value={range?.from ?? ""} max={range?.to} onChange={(e) => setRange((r) => (e.target.value ? { ...(r ?? presetRange("30d")), preset: "custom", from: e.target.value } : null))} /></Field>
                <Field label="Created to"><Input type="date" value={range?.to ?? ""} min={range?.from} onChange={(e) => setRange((r) => (e.target.value ? { ...(r ?? presetRange("30d")), preset: "custom", to: e.target.value } : null))} /></Field>
                {filtersActive && <Button variant="ghost" size="sm" onClick={reset}>Reset filters</Button>}
              </div>
            </div>
            <DataTable caption="Print jobs" rows={jobs.data?.rows} cols={cols} rowKey={(j) => j.id} loading={jobs.loading} error={jobs.error} retry={jobs.reload} sort={sort} onSort={setSort}
              onRowClick={(j) => setOpenId(j.id)} rowLabel={(j) => `Open job ${j.id}`}
              empty={<EmptyState icon="jobs" title={filtersActive ? "No jobs match these filters" : "No print jobs yet"} hint={filtersActive ? "Clear a filter or widen the date range." : undefined} action={filtersActive ? <Button size="sm" onClick={reset}>Reset filters</Button> : undefined} />} />
            {jobs.data && <Pagination page={jobs.data.page} size={jobs.data.size} total={jobs.data.total} onPage={setPage} />}
          </Card>
        </>
      )}

      <JobDrawer id={openId} onClose={() => setOpenId(null)} onChanged={() => { jobs.reload(); counts.reload(); }} />
    </div>
  );
}

/** Orders in requires_manual_review. Source: /api/admin/orders (latest 100). The print_jobs table has no such state. */
function ManualReview({ onOpenJob }: { onOpenJob: (id: string) => void }) {
  const can = useCan();
  const { data, error, loading, refreshing, updatedAt, reload } = useApi<Row>(can("jobs.view") ? "/api/admin/orders?limit=100" : null, { interval: 30000 });
  const [sel, setSel] = useState<Row | null>(null);
  const rows: Row[] = (data?.orders ?? []).filter((o: Row) => o.status === "requires_manual_review");
  const cols: Col<Row>[] = [
    { key: "id", header: "Order", primary: true, render: (o) => <span className="font-mono text-xs font-medium">{o.orderId}</span> },
    { key: "status", header: "State", secondary: true, render: () => <Badge tone="warn" dot>Manual review</Badge> },
    { key: "reason", header: "Reason", render: (o) => <span className="line-clamp-2 max-w-sm text-xs text-slate-600">{o.failureReason ?? "Not recorded"}</span> },
    { key: "pages", header: "Printed", render: (o) => <span className="tabular">{o.pagesPrinted} of {o.pagesToPrint}</span> },
    { key: "amount", header: "Amount", align: "right", render: (o) => <span className="tabular">{inr(o.amountPaise ?? o.amount * 100)}</span> },
    { key: "refund", header: "Refund", render: (o) => <span className="text-xs">{String(o.refundStatus).replace(/_/g, " ").toLowerCase()}</span> },
    { key: "when", header: "Updated", render: (o) => <span className="whitespace-nowrap text-xs text-slate-500">{relTime(o.updatedAt)}</span> },
  ];
  return (
    <div className="space-y-3">
      <Notice tone="warn" title="Resolution is not available from this console">
        Orders land here when the kiosk cannot prove how many pages printed. The admin API has no endpoint to resolve them: the only reconcile path requires the kiosk device credential. Until one exists, review the order, check the printer output, and use the job record to cancel or refund where eligible. Scope: the 100 most recent orders only.
      </Notice>
      <Card padded={false} action={<UpdatedAt updatedAt={updatedAt} refreshing={refreshing} onRefresh={reload} failed={!!error} />} title="Orders awaiting manual review">
        {!can("jobs.view") ? <EmptyState title="No access" hint="Requires jobs.view." /> : (
          <DataTable caption="Orders needing manual review" rows={data ? rows : undefined} cols={cols} rowKey={(o) => o.orderId} loading={loading} error={error} retry={reload} onRowClick={setSel} rowLabel={(o) => `Review order ${o.orderId}`}
            empty={<EmptyState icon="checkCircle" title="Nothing awaiting manual review" hint="Checked across the 100 most recent orders." />} />
        )}
      </Card>
      <Modal open={!!sel} onClose={() => setSel(null)} title={sel ? `Order ${sel.orderId}` : "Order"} size="lg"
        footer={sel && <><Button onClick={() => setSel(null)}>Close</Button><Button variant="primary" onClick={() => { const id = sel.orderId; setSel(null); onOpenJob(id); }}>Open job record</Button></>}>
        {sel && (
          <dl className="grid grid-cols-2 gap-x-4 gap-y-3 md:grid-cols-3">
            <KV label="Reason">{sel.failureReason ?? "Not recorded"}</KV>
            <KV label="Pages printed / to print">{sel.pagesPrinted} / {sel.pagesToPrint}</KV>
            <KV label="Sheets confirmed">{sel.sheetsConfirmed ?? "Unavailable"}</KV>
            <KV label="Printer used">{sel.printerUsed ?? "Unknown"}</KV>
            <KV label="Device">{sel.deviceId ?? "Unknown"}</KV>
            <KV label="Amount">{inr(sel.amountPaise ?? sel.amount * 100)}</KV>
            <KV label="Refund status">{String(sel.refundStatus).replace(/_/g, " ").toLowerCase()}</KV>
            <KV label="Last reconciled">{sel.lastReconciledAt ? dateTime(sel.lastReconciledAt) : "Never"}</KV>
            <KV label="Reconciliation notes">{sel.reconciliationNotes ?? "None"}</KV>
          </dl>
        )}
      </Modal>
    </div>
  );
}
