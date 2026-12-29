"use client";

import { useState } from "react";
import { qs, useApi, useDebounced } from "@/lib/client";
import { dateTime, inr, num, relTime } from "@/lib/format";
import { JobBadge, ModeText, pagesText, PayBadge, paymentBadge, RefundBadge, type Row } from "../domain";
import { Card, DataTable, Drawer, EmptyState, ErrorState, Icon, KV, PageHeader, Pagination, SearchInput, Skeleton, StaleBanner, Tabs, UpdatedAt, usePage, type Col, type SortState } from "../ui";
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
    { key: "ref", header: "Customer", primary: true, render: (c) => <span className="text-[16px] font-semibold text-ink">{c.ref}</span> },
    { key: "spend", header: "Paid in total", sort: "spend", align: "right", secondary: true, render: (c) => <span className="font-medium tabular">{inr(c.spendPaise)}</span> },
    { key: "jobs", header: "Orders", sort: "jobs", align: "right", render: (c) => <span className="tabular">{num(c.jobs)}</span> },
    { key: "pages", header: "Pages printed", sort: "pages", align: "right", render: (c) => <span className="tabular">{num(c.pages)}</span> },
    { key: "failed", header: "Not printed", sort: "failed", align: "right", render: (c) => (c.failed > 0 ? <span className="font-semibold tabular text-bad">{c.failed}</span> : <span className="text-mute">0</span>) },
    { key: "refunded", header: "Money returned", align: "right", render: (c) => (c.refundedPaise ? <span className="tabular">{inr(c.refundedPaise)}</span> : <span className="text-mute">None</span>) },
    { key: "last", header: "Last seen", sort: "recent", render: (c) => <span className="whitespace-nowrap text-[13.5px] text-mute" title={dateTime(c.last)}>{relTime(c.last)}</span> },
  ];

  return (
    <div className="space-y-6">
      <PageHeader title="Customers" subtitle="Who printed, how often and how much they paid."
        actions={<UpdatedAt updatedAt={updatedAt} refreshing={refreshing} onRefresh={reload} failed={!!error} />} />
      <StaleBanner error={data ? error : null} updatedAt={updatedAt} retry={reload} />
      <Card padded={false}>
        <div className="border-b border-line/70 p-4"><SearchInput value={q} onChange={setQ} placeholder="Search customer code" /></div>
        <DataTable caption="Customers" rows={data?.rows} cols={cols} rowKey={(c) => c.ref} loading={loading} error={error} retry={reload} sort={sort} onSort={setSort}
          onRowClick={(c) => setOpen(c.ref)} rowLabel={(c) => `Open customer ${c.ref}`}
          empty={<EmptyState icon="users" title={dq ? "No customer has this code" : "No customers yet"} hint={dq ? "Check the code and try again." : "They appear here after their first order."} />} />
        {data && <Pagination page={data.page} size={data.size} total={data.total} onPage={setPage} />}
      </Card>
      <p className="flex items-start gap-3 text-[14.5px] text-mute"><Icon name="lock" className="mt-0.5 h-4 w-4" />To protect privacy, customers show as a code. PrintBar does not show their name, phone number or files here.</p>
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
  const row = "divide-y divide-line/70 rounded-2xl border border-line";
  return (
    <>
      <Drawer open={!!refId} onClose={onClose} title={<>Customer {refId}</>} subtitle={<p className="text-[14.5px] text-mute">Latest 100 orders</p>}>
        {error && !data ? <ErrorState error={error} retry={reload} /> : !data ? <div aria-busy="true"><Skeleton className="h-48" /></div> : (
          <div>
            <dl className="mb-4 grid grid-cols-2 gap-4 md:grid-cols-4">
              <KV label="Orders">{jobs.length}</KV>
              <KV label="Pages printed">{num(jobs.reduce((a, j) => a + (j.pagesPrinted ?? 0), 0))}</KV>
              <KV label="Not printed">{failed.length}</KV>
              <KV label="Returns">{refunds.length}</KV>
            </dl>
            <Tabs<Tab> label="Sections" value={tab} onChange={setTab} tabs={[{ value: "jobs", label: "Orders" }, { value: "tx", label: "Payments" }, { value: "refunds", label: "Money returned" }]} />
            {tab === "jobs" && (jobs.length === 0 ? <p className="text-[15px] text-mute">No orders.</p> : (
              <ul className={row}>{jobs.map((j) => (
                <li key={j.id}>
                  <button type="button" onClick={() => setJob(j.id)} aria-label={`Open order ${j.id}`} className="flex min-h-14 w-full items-center justify-between gap-3 px-4 py-2.5 text-left hover:bg-paper focus-visible:outline-2 focus-visible:outline-ink">
                    <span className="min-w-0"><span className="block text-[15.5px] font-semibold">{j.id}</span><span className="block text-[14.5px] text-mute">{pagesText(j.pages)}, <ModeText mode={j.colorMode} />, {inr(j.amountPaise)}, {relTime(j.createdAt)}</span></span>
                    <JobBadge s={j.status} job={j} />
                  </button>
                </li>
              ))}</ul>
            ))}
            {tab === "tx" && (txns.length === 0 ? <p className="text-[15px] text-mute">No payments.</p> : (
              <ul className={row}>{txns.map((t) => (
                <li key={t.id} className="flex items-center justify-between gap-3 px-4 py-3 text-[15px]">
                  <span className="min-w-0"><span className="block font-medium">{t.jobId ?? t.orderId}</span><span className="text-[13.5px] text-mute">{dateTime(t.createdAt)}{t.method ? `, ${String(t.method).toUpperCase()}` : ""}</span></span>
                  <span className="text-right"><span className="block font-medium tabular">{inr(t.amountPaise)}</span><PayBadge s={paymentBadge(t)} /></span>
                </li>
              ))}</ul>
            ))}
            {tab === "refunds" && (refunds.length === 0 ? <p className="text-[15px] text-mute">No money was returned to this customer.</p> : (
              <ul className={row}>{refunds.map((r) => (
                <li key={r.key} className="flex items-center justify-between gap-3 px-4 py-3 text-[15px]">
                  <span className="min-w-0"><span className="block font-medium">{r.jobId ?? r.refundRef}</span><span className="text-[13.5px] text-mute">{r.reason}</span></span>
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
