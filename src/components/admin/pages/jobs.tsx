"use client";

import { useSearchParams } from "next/navigation";
import { useEffect, useMemo, useState } from "react";
import { presetRange, type Range } from "../ui";
import { qs, useApi, useCan, useDebounced } from "@/lib/client";
import { dateTime, inr, relTime } from "@/lib/format";
import { JobBadge, ModeText, pagesText, type Row } from "../domain";
import { deriveStatusChips, jobStatusLabel, manualReviewTabLabel } from "../logic";
import { Button, Card, cx, DataTable, EmptyState, Field, FOCUS, Input, MoreDetails, Notice, PageHeader, Pagination, SearchInput, Select, StaleBanner, Tabs, UpdatedAt, usePage, type Col, type SortState } from "../ui";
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
  const [changes, setChanges] = useState(0);
  const dq = useDebounced(q);
  const [page, setPage] = usePage(JSON.stringify([dq, status, payment, mode, printer, range, sort]));

  const url = `/api/admin/jobs${qs({ q: dq, status, payment, mode, printer, page, size: PAGE_SIZE, sort: sort.key, dir: sort.dir, from: range?.from, to: range?.to })}`;
  const jobs = useApi<Row>(tab === "jobs" ? url : null, { interval: 20000 });
  const pr = useApi<Row>(can("printers.view") ? "/api/admin/printers" : null);
  const counts = useApi<Row>(can("jobs.view") ? "/api/admin/jobs?size=1" : null, { interval: 20000 });
  const chips = useMemo(() => deriveStatusChips(counts.data?.statusCounts ?? jobs.data?.statusCounts), [counts.data, jobs.data]);
  const statusOptions = chips.filter((c) => c.value);
  // A deep-linked status that currently has zero jobs must still be selectable/visible.
  const hasDeepStatus = status && !statusOptions.some((c) => c.value === status);
  const filtersActive = !!(q || status || payment || mode || printer || range);

  const cols: Col<Row>[] = [
    { key: "what", header: "Order", primary: true, render: (j) => <OrderName j={j} /> },
    { key: "amount", header: "Price", sort: "amount", align: "right", secondary: true, render: (j) => <span className="text-[16px] font-semibold tabular">{inr(j.amountPaise)}{j.refundedPaise > 0 && <span className="block text-[14px] font-normal text-mute">{inr(j.refundedPaise)} returned</span>}</span> },
    { key: "status", header: "What happened", sort: "status", render: (j) => <JobBadge job={j} /> },
    { key: "created", header: "When", sort: "created", render: (j) => <span title={dateTime(j.createdAt)} className="whitespace-nowrap">{relTime(j.createdAt)}</span> },
    { key: "file", header: "File", hideBelow: "lg", hideOnCard: true, render: (j) => <span className="block max-w-[15rem] truncate text-ink/75">{j.fileName}</span> },
  ];

  const reset = () => { setQ(""); setStatus(""); setPayment(""); setMode(""); setPrinter(""); setRange(null); };
  const extra = [payment, mode, printer, range].filter(Boolean).length;

  return (
    <div className="space-y-5">
      <PageHeader title="Orders" subtitle="Every print a customer has ordered. Press one to see it, or to return the money." actions={tab === "jobs" ? <UpdatedAt updatedAt={jobs.updatedAt} refreshing={jobs.refreshing} onRefresh={jobs.reload} failed={!!jobs.error} /> : undefined} />
      <Tabs<Tab> label="Order views" value={tab} onChange={setTab} tabs={[{ value: "jobs", label: "All orders" }, { value: "manual", label: manualReviewTabLabel(counts.data?.statusCounts) }]} />

      {tab === "manual" ? <ManualReview onOpenJob={setOpenId} version={changes} /> : (
        <>
          <StaleBanner error={jobs.error} updatedAt={jobs.updatedAt} retry={jobs.reload} />
          <SearchInput value={q} onChange={setQ} placeholder="Search order number or file name" />
          <div role="group" aria-label="Show orders that are" className="no-scrollbar -mx-5 flex gap-2 overflow-x-auto px-5 py-0.5 md:mx-0 md:flex-wrap md:px-0">
            {(hasDeepStatus ? [...chips, { value: status, label: jobStatusLabel(status), count: 0 }] : chips).map((c) => (
              <button key={c.value || "all"} type="button" aria-pressed={status === c.value} onClick={() => setStatus(c.value)}
                className={cx("flex min-h-11 shrink-0 items-center gap-2 rounded-full border px-4 text-[14.5px] font-semibold", FOCUS, status === c.value ? "border-ink bg-ink text-paper" : "border-ink/15 bg-white text-ink hover:border-ink/35")}>
                {c.label}<span className={cx("font-normal tabular", status === c.value ? "text-paper/70" : "text-mute")}>{c.count}</span>
              </button>
            ))}
          </div>

          <MoreDetails label={extra ? `More filters (${extra} on)` : "More filters"}>
            <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-5">
              <Field label="From"><Input type="date" value={range?.from ?? ""} max={range?.to} onChange={(e) => setRange((r) => (e.target.value ? { ...(r ?? presetRange("30d")), preset: "custom", from: e.target.value } : null))} /></Field>
              <Field label="To"><Input type="date" value={range?.to ?? ""} min={range?.from} onChange={(e) => setRange((r) => (e.target.value ? { ...(r ?? presetRange("30d")), preset: "custom", to: e.target.value } : null))} /></Field>
              <Field label="Payment"><Select value={payment} onChange={(e) => setPayment(e.target.value)}><option value="">All</option><option value="pending">Not paid</option><option value="success">Paid</option><option value="failed">Payment failed</option><option value="refunded">Money returned</option></Select></Field>
              <Field label="Colour"><Select value={mode} onChange={(e) => setMode(e.target.value)}><option value="">All</option><option value="bw">Black &amp; white</option><option value="color">Colour</option></Select></Field>
              <Field label="Printer"><Select value={printer} onChange={(e) => setPrinter(e.target.value)}><option value="">All</option>{pr.data?.printers?.map((p: Row) => <option key={p.id} value={p.id}>{p.name}</option>)}</Select></Field>
            </div>
          </MoreDetails>
          {filtersActive && <Button variant="ghost" size="sm" icon="x" onClick={reset}>Clear search and filters</Button>}

          <Card padded={false}>
            <DataTable caption="Orders" rows={jobs.data?.rows} cols={cols} rowKey={(j) => j.id} loading={jobs.loading} error={jobs.error} retry={jobs.reload} sort={sort} onSort={setSort}
              onRowClick={(j) => setOpenId(j.id)} rowLabel={(j) => `Open order ${j.id}`}
              empty={<EmptyState icon="jobs" title={filtersActive ? "No order matches" : "No orders yet"} hint={filtersActive ? "Clear the filters to see all orders." : "New orders show up here on their own."} action={filtersActive ? <Button size="sm" onClick={reset}>Clear filters</Button> : undefined} />} />
            {jobs.data && <Pagination page={jobs.data.page} size={jobs.data.size} total={jobs.data.total} onPage={setPage} />}
          </Card>
        </>
      )}

      <JobDrawer id={openId} onClose={() => setOpenId(null)} onChanged={() => { jobs.reload(); counts.reload(); setChanges((n) => n + 1); }} />
    </div>
  );
}

const OrderName = ({ j }: { j: Row }) => (
  <div className="min-w-0">
    <p className="text-[16px] font-semibold text-ink">{pagesText(j.pages * j.copies)}, <ModeText mode={j.colorMode} /></p>
    <p className="text-[14px] text-mute">{j.id}</p>
  </div>
);

/** Jobs awaiting manual review. Source: /api/admin/jobs?manualReview=1 (server-side filter, server pagination, oldest first; no 100-order cap). */
function ManualReview({ onOpenJob, version }: { onOpenJob: (id: string) => void; version: number }) {
  const can = useCan();
  const [page, setPage] = useState(1);
  const { data, error, loading, refreshing, updatedAt, reload } = useApi<Row>(can("jobs.view") ? `/api/admin/jobs${qs({ manualReview: 1, page, size: PAGE_SIZE, sort: "created", dir: "asc" })}` : null, { interval: 30000 });
  // A job was changed in the drawer (e.g. a review resolved): refetch so it leaves this list.
  useEffect(() => { if (version > 0) reload(); }, [version]); // eslint-disable-line react-hooks/exhaustive-deps
  const cols: Col<Row>[] = [
    { key: "what", header: "Order", primary: true, render: (j) => <OrderName j={j} /> },
    { key: "amount", header: "Price", align: "right", secondary: true, render: (j) => <span className="text-[16px] font-semibold tabular">{inr(j.amountPaise)}</span> },
    { key: "reason", header: "Why", render: (j) => <span className="line-clamp-2 max-w-sm text-ink/75">{j.errorMessage ?? "Not recorded"}</span> },
    { key: "pages", header: "Pages we are sure of", render: (j) => <span className="tabular">{j.pagesPrinted} of {j.pages * j.copies}</span> },
    { key: "when", header: "When", render: (j) => <span title={dateTime(j.createdAt)} className="whitespace-nowrap">{relTime(j.createdAt)}</span> },
  ];
  return (
    <div className="space-y-5">
      <Notice tone="warn" title="The kiosk is not sure if these came out">
        Look in the kiosk tray, or ask the customer. Then open the order and press &quot;It printed&quot; or &quot;It did not print&quot;. The oldest order is first.
      </Notice>
      <Card padded={false} action={<UpdatedAt updatedAt={updatedAt} refreshing={refreshing} onRefresh={reload} failed={!!error} />} title="Orders to check">
        {!can("jobs.view") ? <EmptyState title="You do not have access to this" /> : (
          <>
            <DataTable caption="Orders to check" rows={data?.rows} cols={cols} rowKey={(j) => j.id} loading={loading} error={error} retry={reload} onRowClick={(j) => onOpenJob(j.id)} rowLabel={(j) => `Check order ${j.id}`}
              empty={<EmptyState icon="checkCircle" title="No orders to check" action={page > 1 ? <Button size="sm" onClick={() => setPage(1)}>Back to first page</Button> : undefined} />} />
            {data && <Pagination page={data.page} size={data.size} total={data.total} onPage={setPage} />}
          </>
        )}
      </Card>
    </div>
  );
}
