"use client";

import { useState } from "react";
import { api, useApi, useCan } from "@/lib/client";
import { MAINTENANCE_TYPES } from "@/lib/constants";
import { dateTime, num, relTime } from "@/lib/format";
import { PaperGauge, PrinterBadge, RoleBadge, type Row } from "../domain";
import { paperConfidence, paperState } from "../logic";
import { Badge, Button, Card, EmptyState, ErrorState, Field, Freshness, Input, KV, Modal, Notice, PageHeader, Select, Skeleton, StaleBanner, Tabs, Toggle, UpdatedAt, useNow, useUi } from "../ui";

export default function Printers() {
  const { data, error, loading, refreshing, updatedAt, reload } = useApi<Row>("/api/admin/printers", { interval: 15000 });
  const [openId, setOpenId] = useState<string | null>(null);
  const { toast, confirm } = useUi();
  const can = useCan();
  const [busy, setBusy] = useState<string | null>(null);

  const call = async (id: string, method: "PATCH" | "POST", body: Row, fallbackMsg?: string) => {
    setBusy(id);
    try {
      const r = await api<Row>(`/api/admin/printers/${id}`, { method, body });
      toast("success", fallbackMsg ?? r.message);
      reload();
    } catch (e) { toast("error", (e as Error).message); } finally { setBusy(null); }
  };

  const now = useNow();
  if (error && !data) return <ErrorState error={error} retry={reload} />;
  const byKiosk: Record<string, Row[]> = {};
  for (const p of data?.printers ?? []) (byKiosk[p.kioskId] ??= []).push(p);

  return (
    <div className="space-y-5">
      <PageHeader title="Printers" subtitle="Health, paper and controls for every printer. Paper is shown out of tray capacity with its data source." actions={<UpdatedAt updatedAt={updatedAt} refreshing={refreshing} onRefresh={reload} failed={!!error} />} />
      <StaleBanner error={error} updatedAt={updatedAt} retry={reload} />
      <Notice tone="info" title="How paper levels are labelled">
        <b>Measured</b> comes from the printer or agent. <b>Estimated</b> is counted down from pages printed. <b>Manual entry</b> was typed in by an operator. Estimated and manual values can drift from the real tray.
      </Notice>
      {loading && !data ? <div className="grid gap-3 lg:grid-cols-2"><Skeleton className="h-64" /><Skeleton className="h-64" /></div> : !data?.printers.length ? (
        <Card><EmptyState icon="printer" title="No printers registered" hint="Printers appear after a kiosk agent reports them." /></Card>
      ) : data.kiosks.map((k: Row) => {
        const list = byKiosk[k.id] ?? [];
        if (!list.length) return null;
        return (
          <section key={k.id} className="space-y-3" aria-label={`Printers on ${k.name}`}>
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
              <h2 className="text-sm font-semibold text-slate-900">{k.name} <span className="font-normal text-slate-400">{k.id}</span></h2>
              <Badge tone={k.online ? "good" : "bad"} dot>{k.online ? "Kiosk online" : "Kiosk offline: values are last known"}</Badge>
            </div>
            <div className="grid gap-3 lg:grid-cols-2 2xl:grid-cols-3">
              {list.map((p) => {
                const ps = paperState(p.paperRemaining, p.paperCapacity);
                return (
                  <Card key={p.id} className={p.live === "error" || p.live === "disconnected" ? "border-red-200" : ""}>
                    <div className="flex items-start justify-between gap-3">
                      <div className="min-w-0">
                        <p className="truncate text-sm font-semibold text-slate-900">{p.name} <span className="font-normal text-slate-400">{p.id}</span></p>
                        <p className="truncate text-xs text-slate-500">{p.model}{p.supportsColor ? ", colour" : ", mono"}</p>
                      </div>
                      <div className="flex shrink-0 flex-col items-end gap-1.5"><PrinterBadge s={p.live} /><RoleBadge role={p.role} /></div>
                    </div>
                    {p.errorMessage && p.live === "error" && <p className="mt-3 rounded-md bg-red-50 px-3 py-2 text-xs text-red-800">{p.errorMessage}</p>}
                    <div className="mt-3"><PaperGauge remaining={p.paperRemaining} capacity={p.paperCapacity} source={p.paperSource} /></div>
                    <dl className="mt-3 grid grid-cols-2 gap-x-4 gap-y-2 sm:grid-cols-3">
                      <KV label="Heartbeat"><Freshness at={p.lastHeartbeat} nowMs={now} serverOnline={p.connection === "connected" || p.connection === "disconnected"} /></KV>
                      <KV label="Last successful print">{p.lastSuccessfulPrintAt ? relTime(p.lastSuccessfulPrintAt) : "Never recorded"}</KV>
                      <KV label="Open alerts">{p.openAlerts ? <Badge tone="bad">{p.openAlerts}</Badge> : "None"}</KV>
                      <KV label="Pages, 30 days">{num(p.monthPages)}</KV>
                      <KV label="Pages, lifetime">{num(p.totalPages)}</KV>
                      <KV label="IP">{p.ip ?? "Not set"}</KV>
                    </dl>
                    {ps !== "ok" && ps !== "unavailable" && <p className="mt-3 text-xs font-medium text-amber-900">{ps === "out" ? "Paper tray is empty." : "Paper is low."} Refill from the details panel.</p>}
                    <div className="mt-4 flex flex-wrap gap-2">
                      {can("printers.control") && <Button size="sm" icon={p.paused ? "play" : "pause"} loading={busy === p.id}
                        onClick={async () => {
                          if (!p.paused && !(await confirm({ title: `Pause ${p.name}?`, message: "New jobs will not be routed to this printer until it is resumed. Jobs already printing continue.", confirmLabel: "Pause printer", tone: "danger" }))) return;
                          void call(p.id, "POST", { action: p.paused ? "resume" : "pause" });
                        }}>{p.paused ? "Resume" : "Pause"}</Button>}
                      {can("printers.configure") && <Button size="sm" icon="power" loading={busy === p.id}
                        onClick={async () => {
                          if (p.enabled && !(await confirm({ title: `Disable ${p.name}?`, message: "No jobs will be routed to this printer until it is enabled again.", confirmLabel: "Disable printer", tone: "danger" }))) return;
                          void call(p.id, "PATCH", { enabled: !p.enabled }, p.enabled ? "Printer disabled" : "Printer enabled");
                        }}>{p.enabled ? "Disable" : "Enable"}</Button>}
                      <Button size="sm" variant="primary" icon="eye" onClick={() => setOpenId(p.id)}>Details</Button>
                    </div>
                  </Card>
                );
              })}
            </div>
          </section>
        );
      })}
      <PrinterDetail id={openId} onClose={() => setOpenId(null)} onChanged={reload} />
    </div>
  );
}

type Tab = "controls" | "queue" | "history" | "commands";

export function PrinterDetail({ id, onClose, onChanged }: { id: string | null; onClose: () => void; onChanged: () => void }) {
  const { data, error, reload } = useApi<Row>(id ? `/api/admin/printers/${id}` : null, { interval: id ? 10000 : undefined });
  const [tab, setTab] = useState<Tab>("controls");
  const { toast, confirm } = useUi();
  const can = useCan();
  const [busy, setBusy] = useState<string | null>(null);
  const [refill, setRefill] = useState("250");
  const [levels, setLevels] = useState({ paper: "", tonerBlack: "", tonerColor: "", drumLife: "" });
  const [maint, setMaint] = useState({ type: "inspection", note: "", costRupees: "" });
  const p = data?.printer;

  const post = async (action: string, body: Row = {}, ok?: () => void) => {
    setBusy(action);
    try {
      const r = await api<Row>(`/api/admin/printers/${id}`, { method: "POST", body: { action, ...body } });
      toast("success", r.message);
      ok?.();
      await reload();
      onChanged();
    } catch (e) { toast("error", (e as Error).message); } finally { setBusy(null); }
  };
  const patch = async (body: Row) => {
    setBusy("patch");
    try {
      const r = await api<Row>(`/api/admin/printers/${id}`, { method: "PATCH", body });
      toast("success", r.message);
      await reload();
      onChanged();
    } catch (e) { toast("error", (e as Error).message); } finally { setBusy(null); }
  };

  const room = p ? Math.max(0, p.paperCapacity - (p.paperRemaining ?? 0)) : 0;
  const refillN = Number(refill);
  const refillErr = !Number.isInteger(refillN) || refillN < 1 ? "Enter a whole number of sheets" : p && refillN > room ? `Only ${room} sheets fit in the tray (capacity ${p.paperCapacity})` : undefined;
  const conf = p ? paperConfidence(p.paperSource, p.paperRemaining) : null;

  return (
    <Modal open={!!id} onClose={onClose} title={p ? `${p.name} (${p.id})` : "Printer"} size="lg">
      {error && !data ? <ErrorState error={error} retry={reload} /> : !p ? <Skeleton className="h-64" /> : (
        <div>
          <div className="mb-4 flex flex-wrap items-center gap-2"><PrinterBadge s={p.live} /><RoleBadge role={p.role} /><span className="text-xs text-slate-500">{p.model}. Kiosk {data.kiosk?.name} is {data.kiosk?.online ? "online" : "offline"}.</span></div>
          {data.alerts.length > 0 && <div className="mb-4 space-y-2">{data.alerts.map((a: Row) => <Notice key={a.id} tone={a.severity === "critical" ? "bad" : "warn"} title={a.title}>{a.details} {a.suggestedAction && <span className="block pt-1 text-slate-500">Suggested: {a.suggestedAction}</span>}</Notice>)}</div>}
          <Tabs<Tab> label="Printer sections" value={tab} onChange={setTab} tabs={[{ value: "controls", label: "Controls" }, { value: "queue", label: "Queue", badge: data.queue.length || undefined }, { value: "history", label: "History and maintenance" }, { value: "commands", label: "Commands" }]} />

          {tab === "controls" && (
            <div className="space-y-5">
              <dl className="grid grid-cols-2 gap-x-4 gap-y-3 rounded-lg border border-slate-200 p-3 md:grid-cols-3">
                <KV label="Connection">{p.connection === "unknown" ? "Unknown (kiosk offline)" : p.connection}</KV>
                <KV label="State">{p.state}{p.errorCode ? ` (${p.errorCode})` : ""}</KV>
                <KV label="CUPS queue">{p.cupsQueue ?? "Not set"}</KV>
                <KV label="Paper source">{conf?.label} <span className="text-slate-400">{conf?.hint}</span></KV>
                <KV label="Toner (black)">{p.tonerBlack == null ? "Unavailable" : `${p.tonerBlack}% (${p.tonerSource})`}</KV>
                <KV label="Drum life">{p.drumLife == null ? "Unavailable" : `${p.drumLife}% (${p.drumSource})`}</KV>
              </dl>
              <PaperGauge remaining={p.paperRemaining} capacity={p.paperCapacity} source={p.paperSource} />

              <div className="grid gap-2 sm:grid-cols-2">
                <Button icon={p.paused ? "play" : "pause"} disabled={!can("printers.control")} loading={busy === (p.paused ? "resume" : "pause")}
                  onClick={async () => { if (!p.paused && !(await confirm({ title: "Pause this printer?", message: "New jobs will not be routed here.", confirmLabel: "Pause", tone: "danger" }))) return; void post(p.paused ? "resume" : "pause"); }}>{p.paused ? "Resume printing" : "Pause printing"}</Button>
                <Button icon="printer" disabled={!can("printers.control")} loading={busy === "test_print"}
                  onClick={async () => { if (await confirm({ title: "Send a test print?", message: "Uses one sheet of paper. The command is queued for the kiosk agent and runs when it next polls.", confirmLabel: "Send test page", tone: "primary" })) void post("test_print"); }}>Send test print</Button>
                <Button icon="terminal" disabled={!can("printers.control")} loading={busy === "fetch_cups_queue"}
                  onClick={async () => { if (await confirm({ title: "Fetch the CUPS queue?", message: "Asks the kiosk agent for a snapshot of the printer queue. Read-only.", confirmLabel: "Request snapshot", tone: "primary" })) void post("fetch_cups_queue"); }}>Fetch CUPS queue</Button>
                <Button icon="ban" variant="danger" disabled={!can("printers.control")} loading={busy === "clear_queue"}
                  onClick={async () => { if (await confirm({ title: "Clear stuck jobs?", message: `Only attempts older than the ${data.jobTimeoutSec}s timeout are cleared and marked failed (customers then qualify for a refund). Active jobs are never touched.`, confirmLabel: "Clear stuck jobs", tone: "danger" })) void post("clear_queue"); }}>Clear stuck jobs</Button>
              </div>

              <Card title="Paper refill" subtitle={`Tray holds ${p.paperCapacity} sheets. The refill is recorded with your name and the time in maintenance history.`}>
                <div className="flex flex-wrap items-end gap-3">
                  <Field label="Sheets added" error={refillErr}><Input type="number" inputMode="numeric" min={1} max={room} value={refill} onChange={(e) => setRefill(e.target.value)} className="w-32" /></Field>
                  <Button variant="primary" icon="plus" disabled={!can("printers.control") || !!refillErr} loading={busy === "refill_paper"}
                    onClick={async () => { if (await confirm({ title: `Record refill of ${refillN} sheets?`, message: `Paper level becomes ${(p.paperRemaining ?? 0) + refillN} of ${p.paperCapacity} and is marked Manual entry. Only confirm after loading the paper.`, confirmLabel: "Record refill", tone: "primary" })) void post("refill_paper", { amount: refillN }); }}>Record refill</Button>
                  <Button disabled={!can("printers.control") || room === 0} loading={busy === "set_levels"}
                    onClick={async () => { if (await confirm({ title: "Mark tray as full?", message: `Sets paper to ${p.paperCapacity} of ${p.paperCapacity} (Manual entry). Use after filling the tray completely.`, confirmLabel: "Mark full", tone: "primary" })) void post("set_levels", { paper: p.paperCapacity }); }}>Mark tray full ({p.paperCapacity})</Button>
                </div>
                {!can("printers.control") && <p className="mt-2 text-xs text-slate-500">Your role cannot control printers (printers.control).</p>}
              </Card>

              <Card title="Assignment and failover">
                <div className="grid gap-4 sm:grid-cols-3">
                  <Field label="Assignment"><Select value={p.role} disabled={!can("printers.configure") || busy === "patch"} onChange={(e) => void patch({ role: e.target.value })}><option value="primary">Primary</option><option value="backup">Backup</option></Select></Field>
                  <Field label="Priority" hint="1 is first choice"><Select value={p.priority} disabled={!can("printers.configure") || busy === "patch"} onChange={(e) => void patch({ priority: Number(e.target.value) })}>{[1, 2, 3, 4, 5].map((n) => <option key={n} value={n}>{n}</option>)}</Select></Field>
                  <div className="self-end"><Toggle checked={p.autoFailover} disabled={!can("printers.configure") || busy === "patch"} onChange={(v) => void patch({ autoFailover: v })} label="Automatic failover" hint="Accept jobs when primary fails" /></div>
                </div>
                <Toggle checked={p.enabled} disabled={!can("printers.configure") || busy === "patch"} onChange={async (v) => { if (!v && !(await confirm({ title: "Disable printer?", message: "No jobs will be routed here.", tone: "danger", confirmLabel: "Disable" }))) return; void patch({ enabled: v }); }} label="Printer enabled" />
              </Card>

              <Card title="Set levels manually" subtitle="For printers without a sensor or with wrong readings. Values are labelled Manual entry.">
                <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
                  <Field label={`Paper (0 to ${p.paperCapacity})`}><Input type="number" inputMode="numeric" value={levels.paper} onChange={(e) => setLevels({ ...levels, paper: e.target.value })} /></Field>
                  <Field label="Toner black (%)"><Input type="number" inputMode="numeric" value={levels.tonerBlack} onChange={(e) => setLevels({ ...levels, tonerBlack: e.target.value })} /></Field>
                  <Field label="Toner colour (%)"><Input type="number" inputMode="numeric" value={levels.tonerColor} onChange={(e) => setLevels({ ...levels, tonerColor: e.target.value })} /></Field>
                  <Field label="Drum (%)"><Input type="number" inputMode="numeric" value={levels.drumLife} onChange={(e) => setLevels({ ...levels, drumLife: e.target.value })} /></Field>
                </div>
                <Button className="mt-3" variant="primary" disabled={!can("printers.control") || !Object.values(levels).some(Boolean)} loading={busy === "set_levels"}
                  onClick={async () => { if (await confirm({ title: "Save manual levels?", message: "These values replace the current readings and are labelled Manual entry until the next measured report.", confirmLabel: "Save levels", tone: "primary" })) void post("set_levels", levels, () => setLevels({ paper: "", tonerBlack: "", tonerColor: "", drumLife: "" })); }}>Save levels</Button>
              </Card>
            </div>
          )}

          {tab === "queue" && (
            <div className="space-y-3">
              <Notice tone="info" title="PrintBar queue vs CUPS queue">Attempts below are what PrintBar believes are queued or printing. A live CUPS snapshot needs the kiosk agent: use Fetch CUPS queue in Controls and read the result under Commands.</Notice>
              {data.queue.length === 0 ? <EmptyState icon="check" title="Queue is empty" /> : (
                <ul className="space-y-2">{data.queue.map((q: Row) => <li key={q.attemptId} className="flex items-center justify-between gap-3 rounded-md border border-slate-200 p-3 text-[13px]"><div className="min-w-0"><p className="font-mono text-xs">{q.jobId}</p><p className="truncate text-xs text-slate-500">{q.fileName}. {q.pagesPrinted} of {q.pages} pages. CUPS {q.cupsJobId ?? "none"}</p></div><div className="text-right"><Badge tone={q.status === "printing" ? "info" : "warn"} dot>{q.status}</Badge><p className="mt-1 text-xs text-slate-400">{relTime(q.startedAt)}</p></div></li>)}</ul>
              )}
            </div>
          )}

          {tab === "history" && (
            <div className="space-y-5">
              <section aria-label="Maintenance history">
                <h3 className="mb-2 text-sm font-semibold text-slate-900">Maintenance history</h3>
                {can("printers.control") && (
                  <div className="mb-3 grid gap-3 rounded-lg border border-slate-200 p-3 sm:grid-cols-[1fr_2fr_1fr_auto] sm:items-end">
                    <Field label="Type"><Select value={maint.type} onChange={(e) => setMaint({ ...maint, type: e.target.value })}>{Object.entries(MAINTENANCE_TYPES).map(([k, v]) => <option key={k} value={k}>{v}</option>)}</Select></Field>
                    <Field label="Note"><Input value={maint.note} onChange={(e) => setMaint({ ...maint, note: e.target.value })} maxLength={300} /></Field>
                    <Field label="Cost (INR)"><Input type="number" inputMode="decimal" value={maint.costRupees} onChange={(e) => setMaint({ ...maint, costRupees: e.target.value })} /></Field>
                    <Button variant="primary" loading={busy === "log_maintenance"} onClick={() => void post("log_maintenance", maint, () => setMaint({ type: "inspection", note: "", costRupees: "" }))}>Add note</Button>
                  </div>
                )}
                {data.maintenance.length === 0 ? <p className="text-[13px] text-slate-500">No maintenance recorded.</p> : (
                  <ul className="divide-y divide-slate-100 rounded-lg border border-slate-200">{data.maintenance.map((m: Row) => <li key={m.id} className="px-3 py-2.5 text-[13px]"><div className="flex items-center justify-between gap-2"><span className="font-medium">{MAINTENANCE_TYPES[m.type] ?? m.type}</span><span className="text-xs text-slate-400">{dateTime(m.createdAt)}</span></div>{m.note && <p className="text-slate-600">{m.note}</p>}<p className="text-xs text-slate-500">By {m.performedBy}{m.costPaise ? `, INR ${m.costPaise / 100}` : ""}</p></li>)}</ul>
                )}
              </section>
              <section aria-label="Error history">
                <h3 className="mb-2 text-sm font-semibold text-slate-900">Event history</h3>
                {data.events.length === 0 ? <p className="text-[13px] text-slate-500">No events recorded.</p> : (
                  <ul className="divide-y divide-slate-100 rounded-lg border border-slate-200">{data.events.map((e: Row) => <li key={e.id} className="px-3 py-2 text-[13px]"><p className="text-slate-800"><Badge tone={e.kind === "error" ? "bad" : "neutral"}>{e.kind}</Badge> {e.message}</p><p className="text-xs text-slate-400">{dateTime(e.createdAt)}</p></li>)}</ul>
                )}
              </section>
            </div>
          )}

          {tab === "commands" && (
            data.commands.length === 0 ? <p className="text-[13px] text-slate-500">No commands sent yet.</p> : (
              <ul className="space-y-2">{data.commands.map((c: Row) => <li key={c.id} className="rounded-md border border-slate-200 p-3 text-[13px]"><div className="flex items-center justify-between gap-2"><span className="font-medium">{String(c.command).replace(/_/g, " ")}</span><Badge tone={c.status === "succeeded" ? "good" : c.status === "failed" ? "bad" : c.status === "queued" ? "warn" : "info"} dot>{c.status === "queued" ? "Queued, awaiting agent" : c.status}</Badge></div><p className="text-xs text-slate-500">{c.requestedBy}, {relTime(c.createdAt)}{c.result ? `. ${c.result}` : ""}</p></li>)}</ul>
            )
          )}
        </div>
      )}
    </Modal>
  );
}
