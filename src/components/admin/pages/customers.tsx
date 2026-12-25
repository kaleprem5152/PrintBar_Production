"use client";

import { useState } from "react";
import { qs, useApi, useDebounced } from "@/lib/client";
import { dateTime, inr, num, relTime } from "@/lib/format";
import { JobBadge, ModeText, PayBadge, paymentBadge, RefundBadge, type Row } from "../domain";
import { Badge, Card, DataTable, Drawer, EmptyState, ErrorState, KV, Notice, PageHeader, Pagination, SearchInput, Skeleton, StaleBanner, Tabs, UpdatedAt, usePage, type Col, type SortState } from "../ui";
import { JobDrawer } from "./job-drawer";

const SIZE = 20;
const FAILED = ["failed", "partially_completed", "refund_pending", "refunded"];

export default function Customers() {
  const [q, setQ] = useState("");
  const [sort, setSort] = useState<SortState>({ key: "recent", dir: "desc" });
  const [open, setOpen] = useState<string | null>(null);
  const dq = useDebounced(q);
  const [page, setPage] = usePage(JSON.stringify([dq, sort]));
  const { data, error, loading, refreshing, updatedAt, reload } = useApi<Row>(`/api/admin/customers${qs({ q: dq, page, size: SIZE, sort: sort.key, dir: sort.dir })}`);

  const cols: Col<Row>[] = [
    { key: "ref", header: "Customer reference", primary: true, render: (c) => <span className="font-mono text-[13px] font-medium text-slate-900">{c.ref}</span> },
    { key: "spend", header: "Total spend", sort: "spend", align: "right", secondary: true, render: (c) => <span className="font-medium tabular">{inr(c.spendPaise)}</span> },
    { key: "jobs", header: "Jobs", sort: "jobs", align: "right", render: (c) => <span className="tabular">{num(c.jobs)}</span> },
    { key: "pages", header: "Pages printed", sort: "pages", align: "right", render: (c) => <span className="tabular">{num(c.pages)}</span> },
    { key: "failed", header: "Failed", sort: "failed", align: "right", render: (c) => (c.failed > 0 ? <Badge tone="bad">{c.failed}</Badge> : <span className="text-slate-400">0</span>) },
    { key: "refunded", header: "Refunded", align: "right", render: (c) => (c.refundedPaise ? <span className="tabular">{inr(c.refundedPaise)}</span> : <span className="text-slate-400">None</span>) },
    { key: "last", header: "Last activity", sort: "recent", render: (c) => <span className="whitespace-nowrap text-xs text-slate-500" title={dateTime(c.last)}>{relTime(c.last)}</span> },
  ];

  return (
    <div className="space-y-4">
      <PageHeader title="Customers" subtitle="Activity by anonymous customer reference"
        actions={<UpdatedAt updatedAt={updatedAt} refreshing={refreshing} onRefresh={reload} failed={!!error} />} />
      <Notice tone="info" title="Privacy by design">Customers are identified only by an opaque reference. No names, phone numbers or documents are stored here, and original files stay under PrintBar&apos;s automatic deletion policy.</Notice>
      <StaleBanner error={data ? error : null} updatedAt={updatedAt} retry={reload} />
      <Card padded={false}>
        <div className="border-b border-slate-100 p-4"><SearchInput value={q} onChange={setQ} placeholder="Search customer reference" /></div>
        <DataTable caption="Customers by reference" rows={data?.rows} cols={cols} rowKey={(c) => c.ref} loading={loading} error={error} retry={reload} sort={sort} onSort={setSort}
          onRowClick={(c) => setOpen(c.ref)} rowLabel={(c) => `Open customer ${c.ref}`}
          empty={<EmptyState icon="users" title="No customers match" hint={dq ? "Check the reference and try again." : "Customers appear here after their first print job."} />} />
        {data && <Pagination page={data.page} size={data.size} total={data.total} onPage={setPage} />}
      </Card>
      <CustomerDetail refId={open} onClose={() => setOpen(null)} />
    </div>
  );
}

type Tab = "jobs" | "tx" | "refunds";
function CustomerDetail({ refId, onClose }: { refId: string | null; onClose: () => void }) {
  const { data, error, reload } = useApi<Row>(refId ? `/api/admin/customers?ref=${encodeURIComponent(refId)}` : null);
  const [tab, setTab] = useState<Tab>("jobs");
  const [job, setJob] = useState<string | null>(null);
  const jobs: Row[] = data?.jobs ?? [];
  const txns: Row[] = data?.transactions ?? [];
  const refunds: Row[] = data?.refunds ?? [];
  const failed = jobs.filter((j) => FAILED.includes(j.status));
  const row = "divide-y divide-slate-100 rounded-lg border border-slate-200";
  return (
    <>
      <Drawer open={!!refId} onClose={onClose} title={<span className="font-mono">{refId}</span>} subtitle={<p className="text-xs text-slate-500">Shows the latest 100 jobs and transactions.</p>}>
        {error && !data ? <ErrorState error={error} retry={reload} /> : !data ? <div aria-busy="true"><Skeleton className="h-48" /></div> : (
          <div>
            <dl className="mb-4 grid grid-cols-2 gap-4 md:grid-cols-4">
              <KV label="Jobs shown">{jobs.length}</KV>
              <KV label="Pages printed">{num(jobs.reduce((a, j) => a + (j.pagesPrinted ?? 0), 0))}</KV>
              <KV label="Failed jobs">{failed.length}</KV>
              <KV label="Refunds">{refunds.length}</KV>
            </dl>
            <Tabs<Tab> label="Customer records" value={tab} onChange={setTab} tabs={[{ value: "jobs", label: "Jobs" }, { value: "tx", label: "Transactions" }, { value: "refunds", label: "Refunds" }]} />
            {tab === "jobs" && (jobs.length === 0 ? <p className="text-[13px] text-slate-500">No jobs.</p> : (
              <ul className={row}>{jobs.map((j) => (
                <li key={j.id}>
                  <button type="button" onClick={() => setJob(j.id)} aria-label={`Open job ${j.id}`} className="flex min-h-14 w-full items-center justify-between gap-3 px-4 py-2.5 text-left hover:bg-slate-50 focus-visible:outline-2 focus-visible:outline-blue-600">
                    <span className="min-w-0"><span className="block font-mono text-[13px]">{j.id}</span><span className="flex items-center gap-2 text-xs text-slate-500"><ModeText mode={j.colorMode} />{j.pages} pages, {inr(j.amountPaise)}, {relTime(j.createdAt)}</span></span>
                    <JobBadge s={j.status} />
                  </button>
                </li>
              ))}</ul>
            ))}
            {tab === "tx" && (txns.length === 0 ? <p className="text-[13px] text-slate-500">No transactions.</p> : (
              <ul className={row}>{txns.map((t) => (
                <li key={t.id} className="flex items-center justify-between gap-3 px-4 py-3 text-[13px]">
                  <span className="min-w-0"><span className="block font-mono">{t.orderId}</span><span className="text-xs text-slate-500">{dateTime(t.createdAt)}{t.method ? `, ${String(t.method).toUpperCase()}` : ""}</span></span>
                  <span className="text-right"><span className="block font-medium tabular">{inr(t.amountPaise)}</span><PayBadge s={paymentBadge(t)} /></span>
                </li>
              ))}</ul>
            ))}
            {tab === "refunds" && (refunds.length === 0 ? <p className="text-[13px] text-slate-500">No refunds for this customer.</p> : (
              <ul className={row}>{refunds.map((r) => (
                <li key={r.key} className="flex items-center justify-between gap-3 px-4 py-3 text-[13px]">
                  <span className="min-w-0"><span className="block font-mono">{r.refundRef}</span><span className="text-xs text-slate-500">{r.reason}</span></span>
                  <span className="text-right"><span className="block font-medium tabular">{inr(r.amountPaise)}</span><RefundBadge s={r.status} /></span>
                </li>
              ))}</ul>
            ))}
          </div>
        )}
      </Drawer>
      <JobDrawer id={job} onClose={() => setJob(null)} onChanged={reload} />
    </>
  );
}
