"use client";

import { useState } from "react";
import { qs, useApi, useDebounced } from "@/lib/client";
import { dateTime, relTime, titleCase } from "@/lib/format";
import { ROLES } from "@/lib/rbac";
import type { Row } from "../domain";
import { Badge, Button, Card, DataTable, EmptyState, KV, Modal, PageHeader, Pagination, presetRange, RangePicker, SearchInput, Select, StaleBanner, UpdatedAt, usePage, type Col, type Range, type Tone } from "../ui";

const AREAS = ["auth", "job", "refund", "payment", "printer", "kiosk", "pricing", "inventory", "alert", "settings", "user", "role", "session", "quick", "report", "notifications", "push", "profile", "demo"];
const tone = (a: string): Tone => (a.startsWith("refund") || a.startsWith("pricing") ? "warn" : a.includes("failed") || a.startsWith("user") || a.startsWith("role") ? "bad" : a.startsWith("auth") ? "neutral" : "info");
const roleLabel = (r: string | null | undefined) => (r ? ROLES[r as keyof typeof ROLES] ?? r : "System");

function summarize(d: unknown) {
  if (!d || typeof d !== "object") return "";
  const s = JSON.stringify(d);
  return s === "{}" ? "" : s.slice(0, 120);
}

export default function Audit() {
  const [q, setQ] = useState("");
  const [area, setArea] = useState("");
  const [range, setRange] = useState<Range | null>(null);
  const [open, setOpen] = useState<Row | null>(null);
  const dq = useDebounced(q);
  const [page, setPage] = usePage(JSON.stringify([dq, area, range?.from, range?.to]));
  const { data, error, loading, refreshing, updatedAt, reload } = useApi<Row>(`/api/admin/audit${qs({ q: dq, area, page, size: 30, from: range?.from, to: range?.to })}`, { interval: 30000 });

  const cols: Col<Row>[] = [
    { key: "action", header: "Action", primary: true, render: (a) => <div className="min-w-0"><Badge tone={tone(a.action)}>{a.action}</Badge>{a.entityId && <span className="ml-2 font-mono text-xs text-slate-500">{a.entity} {a.entityId}</span>}</div> },
    { key: "when", header: "When", secondary: true, render: (a) => <span className="whitespace-nowrap text-xs text-slate-500" title={dateTime(a.createdAt)}>{relTime(a.createdAt)}</span> },
    { key: "who", header: "Administrator", render: (a) => <span className="text-[13px]">{a.userName}<span className="text-slate-500"> ({roleLabel(a.role)})</span></span> },
    { key: "ip", header: "IP address", hideBelow: "lg", render: (a) => <span className="font-mono text-xs text-slate-500">{a.ip ?? "Not recorded"}</span> },
    { key: "details", header: "Details", hideBelow: "lg", render: (a) => <span className="line-clamp-1 max-w-xs text-xs text-slate-500">{summarize(a.details)}</span> },
  ];

  return (
    <div className="space-y-4">
      <PageHeader title="Audit log" subtitle="Every pricing change, refund, printer and kiosk action: who, what and when."
        actions={<UpdatedAt updatedAt={updatedAt} refreshing={refreshing} onRefresh={reload} failed={!!error} />} />
      <StaleBanner error={data ? error : null} updatedAt={updatedAt} retry={reload} />
      <Card padded={false}>
        <div className="space-y-3 border-b border-slate-100 p-4">
          <div className="flex flex-col gap-2 md:flex-row md:items-center">
            <SearchInput value={q} onChange={setQ} placeholder="Search action, administrator or entity" />
            <Select aria-label="Area" value={area} onChange={(e) => setArea(e.target.value)} className="md:w-52">
              <option value="">All areas</option>
              {AREAS.map((a) => <option key={a} value={a}>{titleCase(a)}</option>)}
            </Select>
          </div>
          {range
            ? <div className="flex flex-wrap items-center gap-3"><RangePicker value={range} onChange={setRange} /><Button size="sm" variant="ghost" onClick={() => setRange(null)}>Clear dates</Button></div>
            : <Button size="sm" icon="calendar" onClick={() => setRange(presetRange("7d"))}>Filter by date</Button>}
        </div>
        <DataTable caption="Audit log entries" rows={data?.rows} cols={cols} rowKey={(a) => a.id} loading={loading} error={error} retry={reload}
          onRowClick={setOpen} rowLabel={(a) => `Open audit entry ${a.action}`}
          empty={<EmptyState icon="audit" title="No audit entries match" hint="Change the search, area or dates." />} />
        {data && <Pagination page={data.page} size={data.size} total={data.total} onPage={setPage} />}
      </Card>
      <p className="text-xs text-slate-500">Audit entries are append-only: this dashboard offers no way to edit or delete them.</p>
      <Modal open={!!open} onClose={() => setOpen(null)} title={open?.action ?? ""} size="md" footer={<Button onClick={() => setOpen(null)}>Close</Button>}>
        {open && (
          <div className="space-y-4">
            <dl className="grid grid-cols-2 gap-4">
              <KV label="Administrator">{open.userName}</KV>
              <KV label="Role">{roleLabel(open.role)}</KV>
              <KV label="Entity">{open.entity ? `${open.entity} ${open.entityId ?? ""}` : "None"}</KV>
              <KV label="IP address" mono>{open.ip ?? "Not recorded"}</KV>
              <KV label="Time">{dateTime(open.createdAt)}</KV>
            </dl>
            <div>
              <p className="mb-1 text-xs text-slate-500">Recorded details</p>
              <pre className="scroll-thin max-h-72 overflow-auto rounded-md bg-slate-900 p-3 text-xs leading-relaxed text-slate-100" tabIndex={0}>{JSON.stringify(open.details ?? {}, null, 2)}</pre>
            </div>
          </div>
        )}
      </Modal>
    </div>
  );
}
