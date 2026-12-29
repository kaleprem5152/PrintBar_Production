"use client";

import { useState } from "react";
import { qs, useApi, useDebounced } from "@/lib/client";
import { dateTime, relTime } from "@/lib/format";
import { ROLES } from "@/lib/rbac";
import type { Row } from "../domain";
import { auditText } from "../logic";
import { Button, Card, DataTable, EmptyState, KV, Modal, MoreDetails, PageHeader, Pagination, presetRange, RangePicker, SearchInput, Select, StaleBanner, UpdatedAt, usePage, type Col, type Range } from "../ui";

const AREAS: Record<string, string> = { auth: "Sign in", job: "Orders", refund: "Money returned", printer: "Printers", kiosk: "Kiosks", quick: "All machines at once", pricing: "Prices", inventory: "Paper and ink", alert: "Alerts", settings: "Settings", user: "Team", role: "Team permissions", session: "Signed-in devices", report: "Downloads", selfie: "Selfies" };
const roleLabel = (r: string | null | undefined) => (r ? ROLES[r as keyof typeof ROLES] ?? r : "Automatic");

/** The thing it happened to, when its code means something to a person (an order, printer or kiosk). */
const about = (a: Row): string => (["job", "printer", "kiosk", "device", "selfie"].includes(a.entity) && a.entityId && a.entityId !== "*" ? String(a.entityId) : "");

export default function Audit() {
  const [q, setQ] = useState("");
  const [area, setArea] = useState("");
  const [range, setRange] = useState<Range | null>(null);
  const [open, setOpen] = useState<Row | null>(null);
  const dq = useDebounced(q);
  const [page, setPage] = usePage(JSON.stringify([dq, area, range?.from, range?.to]));
  const { data, error, loading, refreshing, updatedAt, reload } = useApi<Row>(`/api/admin/audit${qs({ q: dq, area, page, size: 30, from: range?.from, to: range?.to })}`, { interval: 30000 });

  const cols: Col<Row>[] = [
    { key: "action", header: "What happened", primary: true, render: (a) => <span className="text-[16px] font-semibold text-ink">{auditText(a.action)}{about(a) && <span className="font-normal text-mute"> {about(a)}</span>}</span> },
    { key: "when", header: "When", secondary: true, render: (a) => <span className="whitespace-nowrap text-[14.5px] text-mute" title={dateTime(a.createdAt)}>{relTime(a.createdAt)}</span> },
    { key: "who", header: "Who", render: (a) => a.userName ?? "Automatic" },
  ];

  return (
    <div className="space-y-6">
      <PageHeader title="Activity history" subtitle="Who did what, and when. Nobody can change or delete this list."
        actions={<UpdatedAt updatedAt={updatedAt} refreshing={refreshing} onRefresh={reload} failed={!!error} />} />
      <StaleBanner error={data ? error : null} updatedAt={updatedAt} retry={reload} />
      <Card padded={false}>
        <div className="space-y-3 border-b border-line/70 p-4 md:px-6">
          <div className="flex flex-col gap-2 md:flex-row md:items-center">
            <SearchInput value={q} onChange={setQ} placeholder="Search a person or order" />
            <Select aria-label="About" value={area} onChange={(e) => setArea(e.target.value)} className="md:w-60">
              <option value="">About anything</option>
              {Object.entries(AREAS).map(([k, l]) => <option key={k} value={k}>{l}</option>)}
            </Select>
            {!range && <Button icon="calendar" onClick={() => setRange(presetRange("7d"))}>Choose dates</Button>}
          </div>
          {range && <div className="flex flex-wrap items-center gap-3"><RangePicker value={range} onChange={setRange} /><Button size="sm" variant="ghost" onClick={() => setRange(null)}>Show all dates</Button></div>}
        </div>
        <DataTable caption="Activity history" rows={data?.rows} cols={cols} rowKey={(a) => a.id} loading={loading} error={error} retry={reload}
          onRowClick={setOpen} rowLabel={(a) => `Open ${auditText(a.action)}`}
          empty={<EmptyState icon="audit" title="Nothing found" hint="Change the search or the dates." />} />
        {data && <Pagination page={data.page} size={data.size} total={data.total} onPage={setPage} />}
      </Card>
      <Modal open={!!open} onClose={() => setOpen(null)} title={open ? auditText(open.action) : ""} size="md" footer={<Button onClick={() => setOpen(null)}>Close</Button>}>
        {open && (
          <div className="space-y-5">
            <dl className="grid grid-cols-2 gap-5">
              <KV label="Who">{open.userName ?? "Automatic"}</KV>
              <KV label="Their role">{roleLabel(open.role)}</KV>
              <KV label="When">{dateTime(open.createdAt)}</KV>
              <KV label="About">{about(open) || "PrintBar"}</KV>
            </dl>
            <MoreDetails>
              <dl className="grid grid-cols-2 gap-4"><KV label="Action code" mono>{open.action}</KV><KV label="Internet address" mono>{open.ip ?? "Not recorded"}</KV></dl>
              <pre className="scroll-thin mt-4 max-h-72 overflow-auto rounded-xl bg-paper p-3 text-[13.5px] leading-relaxed text-ink" tabIndex={0}>{JSON.stringify(open.details ?? {}, null, 2)}</pre>
            </MoreDetails>
          </div>
        )}
      </Modal>
    </div>
  );
}
