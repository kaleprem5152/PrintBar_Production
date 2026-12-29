"use client";

import { useState } from "react";
import { api, useApi, useCan } from "@/lib/client";
import { ALERT_TYPES, MAINTENANCE_TYPES } from "@/lib/constants";
import { dateTime, inr, num, relTime } from "@/lib/format";
import { CommandList, pagesText, PaperGauge, PrinterBadge, printerKind, type Row } from "../domain";
import { Badge, Button, Card, EmptyState, ErrorState, Field, Freshness, Input, KV, Modal, MoreDetails, Notice, PageHeader, Select, Skeleton, StaleBanner, Tabs, Toggle, UpdatedAt, useNow, useUi } from "../ui";

export default function Printers() {
  const { data, error, loading, refreshing, updatedAt, reload } = useApi<Row>("/api/admin/printers", { interval: 15000 });
  const [open, setOpen] = useState<{ id: string; tab: Tab } | null>(null);
  const { toast, confirm } = useUi();
  const can = useCan();
  const [busy, setBusy] = useState<string | null>(null);

  const call = async (id: string, body: Row) => {
    setBusy(id);
    try {
      const r = await api<Row>(`/api/admin/printers/${id}`, { method: "POST", body });
      toast("success", r.message);
      reload();
    } catch (e) { toast("error", (e as Error).message); } finally { setBusy(null); }
  };

  if (error && !data) return <ErrorState error={error} retry={reload} />;
  const byKiosk: Record<string, Row[]> = {};
  for (const p of data?.printers ?? []) (byKiosk[p.kioskId] ??= []).push(p);

  return (
    <div className="space-y-6">
      <PageHeader title="Printers" subtitle="See if each printer is ready and how much paper is left." actions={<UpdatedAt updatedAt={updatedAt} refreshing={refreshing} onRefresh={reload} failed={!!error} />} />
      <StaleBanner error={error} updatedAt={updatedAt} retry={reload} />
      {loading && !data ? <div className="grid gap-5 lg:grid-cols-2"><Skeleton className="h-72 rounded-[24px]" /><Skeleton className="h-72 rounded-[24px]" /></div> : !data?.printers.length ? (
        <Card><EmptyState icon="printer" title="No printer yet" hint="Printers show up here once the kiosk is connected." /></Card>
      ) : data.kiosks.map((k: Row) => {
        const list = byKiosk[k.id] ?? [];
        if (!list.length) return null;
        return (
          <section key={k.id} className="space-y-4" aria-label={`Printers in ${k.name}`}>
            {(data.kiosks.length > 1 || !k.online) && (
              <div>
                <h2 className="text-[19px] font-semibold tracking-tight text-ink">{k.name}</h2>
                {!k.online && <div className="mt-3"><Notice tone="bad" title="This kiosk is not connected">What you see below is from the last time it was connected. Check its power and internet.</Notice></div>}
              </div>
            )}
            <div className="grid gap-5 lg:grid-cols-2">
              {list.map((p) => (
                <Card key={p.id}>
                  <div className="flex items-start justify-between gap-3">
                    <div className="min-w-0">
                      <h3 className="text-[19px] font-semibold leading-snug tracking-tight text-ink">{p.name}</h3>
                      <p className="mt-0.5 text-[15px] text-mute">{printerKind(p)}</p>
                    </div>
                    <PrinterBadge s={p.live} />
                  </div>
                  {p.errorMessage && p.live === "error" && <div className="mt-4"><Notice tone="bad" title="Problem">{p.errorMessage}</Notice></div>}
                  <div className="mt-6"><PaperGauge remaining={p.paperRemaining} capacity={p.paperCapacity} source={p.paperSource} /></div>
                  <dl className="mt-6 grid grid-cols-2 gap-4">
                    <KV label="Pages in 30 days">{num(p.monthPages)}</KV>
                    <KV label="Last print">{p.lastSuccessfulPrintAt ? relTime(p.lastSuccessfulPrintAt) : "None yet"}</KV>
                  </dl>
                  <div className="mt-6 flex flex-wrap gap-2">
                    {can("printers.control") && <Button size="sm" variant="primary" icon="plus" onClick={() => setOpen({ id: p.id, tab: "paper" })}>Add paper</Button>}
                    {can("printers.control") && <Button size="sm" icon={p.paused ? "play" : "pause"} loading={busy === p.id}
                      onClick={async () => {
                        if (!p.paused && !(await confirm({ title: `Stop ${p.name}?`, message: "New orders will not print on it until you start it again. An order that is printing now will finish.", confirmLabel: "Stop printer", tone: "danger" }))) return;
                        void call(p.id, { action: p.paused ? "resume" : "pause" });
                      }}>{p.paused ? "Start" : "Stop"}</Button>}
                    <Button size="sm" onClick={() => setOpen({ id: p.id, tab: "controls" })}>More</Button>
                  </div>
                </Card>
              ))}
            </div>
          </section>
        );
      })}
      <PrinterDetail key={open ? `${open.id}-${open.tab}` : "none"} id={open?.id ?? null} initialTab={open?.tab} onClose={() => setOpen(null)} onChanged={reload} />
    </div>
  );
}

type Tab = "paper" | "controls" | "history" | "advanced";

export function PrinterDetail({ id, initialTab = "paper", onClose, onChanged }: { id: string | null; initialTab?: Tab; onClose: () => void; onChanged: () => void }) {
  const { data, error, reload } = useApi<Row>(id ? `/api/admin/printers/${id}` : null, { interval: id ? 10000 : undefined });
  const [tab, setTab] = useState<Tab>(initialTab);
  const { toast, confirm } = useUi();
  const can = useCan();
  const [busy, setBusy] = useState<string | null>(null);
  const [refill, setRefill] = useState("");
  const [levels, setLevels] = useState({ paper: "", tonerBlack: "", tonerColor: "", drumLife: "" });
  const [maint, setMaint] = useState({ type: "inspection", note: "", costRupees: "" });
  const p = data?.printer;
  const now = useNow();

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
  const refillErr = !Number.isInteger(refillN) || refillN < 1 ? "Enter the number of sheets" : p && refillN > room ? room === 0 ? "The tray is already full" : `Only ${room} more sheets fit in the tray` : undefined;
  const configure = can("printers.configure");
  const control = can("printers.control");
  const levelFields: [keyof typeof levels, string][] = [["paper", `Paper sheets (0 to ${p?.paperCapacity ?? 250})`], ["tonerBlack", "Black ink or toner (%)"], ["tonerColor", "Colour ink (%)"], ["drumLife", "Drum (%)"]];

  return (
    <Modal open={!!id} onClose={onClose} title={p?.name ?? "Printer"} size="lg">
      {error && !data ? <ErrorState error={error} retry={reload} /> : !p ? <Skeleton className="h-64" /> : (
        <div className="pb-2">
          <div className="mb-3 flex flex-wrap items-center gap-x-4 gap-y-1"><PrinterBadge s={p.live} /><span className="text-[15px] text-mute">{printerKind(p)}</span></div>
          {data.alerts.length > 0 && <div className="mb-4 space-y-2">{data.alerts.map((a: Row) => <Notice key={a.id} tone={a.severity === "critical" ? "bad" : "warn"} title={a.title}>{ALERT_TYPES[a.type]?.action ?? a.suggestedAction ?? a.details}</Notice>)}</div>}
          <Tabs<Tab> label="Printer sections" value={tab} onChange={setTab} tabs={[{ value: "paper", label: "Paper" }, { value: "controls", label: "Controls" }, { value: "history", label: "Repairs" }, { value: "advanced", label: "For technicians" }]} />

          {tab === "paper" && (
            <div className="space-y-6">
              <PaperGauge remaining={p.paperRemaining} capacity={p.paperCapacity} source={p.paperSource} />
              {!control ? <p className="text-[15px] text-mute">Your account cannot change the paper count. Ask an admin.</p> : (
                <section aria-label="Add paper" className="rounded-[22px] bg-paper p-5">
                  <h3 className="text-[17px] font-semibold text-ink">Did you add paper?</h3>
                  <p className="mt-1 text-[15px] text-ink/70">Put the paper in the tray first. Then tell PrintBar here.</p>
                  <div className="mt-4 flex flex-wrap items-start gap-3">
                    <Button variant="primary" icon="check" disabled={room === 0} loading={busy === "set_levels"}
                      onClick={async () => { if (await confirm({ title: "Is the tray full?", message: `PrintBar will count from ${p.paperCapacity} sheets.`, confirmLabel: "Yes, it is full", tone: "primary" })) void post("set_levels", { paper: p.paperCapacity }); }}>I filled the tray</Button>
                  </div>
                  <div className="mt-5 flex flex-wrap items-end gap-3 border-t border-line pt-5">
                    <Field label="Or enter how many sheets you added" error={room === 0 ? "The tray is already full" : refill ? refillErr : undefined}><Input type="number" inputMode="numeric" min={1} max={room} value={refill} onChange={(e) => setRefill(e.target.value)} className="max-w-48" /></Field>
                    <Button disabled={!!refillErr} loading={busy === "refill_paper"}
                      onClick={async () => { if (await confirm({ title: `Add ${refillN} sheets?`, message: `The count becomes ${(p.paperRemaining ?? 0) + refillN} of ${p.paperCapacity}. Only do this after you put the paper in.`, confirmLabel: "Yes, I added it", tone: "primary" })) void post("refill_paper", { amount: refillN }); }}>Save</Button>
                  </div>
                </section>
              )}
            </div>
          )}

          {tab === "controls" && (
            <div className="space-y-5">
              <div className="grid gap-2 sm:grid-cols-2">
                <Button icon={p.paused ? "play" : "pause"} disabled={!control} loading={busy === (p.paused ? "resume" : "pause")}
                  onClick={async () => { if (!p.paused && !(await confirm({ title: "Stop this printer?", message: "New orders will not print on it until you start it again.", confirmLabel: "Stop printer", tone: "danger" }))) return; void post(p.paused ? "resume" : "pause"); }}>{p.paused ? "Start printer" : "Stop printer"}</Button>
                <Button icon="printer" disabled={!control} loading={busy === "test_print"}
                  onClick={async () => { if (await confirm({ title: "Print a test page?", message: "It uses one sheet. It starts when the kiosk next checks in.", confirmLabel: "Print test page", tone: "primary" })) void post("test_print"); }}>Print a test page</Button>
              </div>
              {!control && <p className="text-[15px] text-mute">Your account cannot control printers. Ask an admin.</p>}
              <Toggle checked={p.enabled} disabled={!configure || busy === "patch"} label="Use this printer" hint="When off, no order is sent to it"
                onChange={async (v) => { if (!v && !(await confirm({ title: `Switch off ${p.name}?`, message: "No order will be sent to it until you switch it on again.", tone: "danger", confirmLabel: "Switch off" }))) return; void patch({ enabled: v }); }} />
              <section aria-label="Printing now">
                <h3 className="mb-2 text-[17px] font-semibold text-ink">Waiting to print</h3>
                {data.queue.length === 0 ? <p className="text-[15px] text-mute">Nothing is waiting.</p> : (
                  <ul className="divide-y divide-line/70">{data.queue.map((q: Row) => <li key={q.attemptId} className="flex items-center justify-between gap-3 py-3 text-[15px]"><div className="min-w-0"><p className="font-medium text-ink">{pagesText(q.pages)}</p><p className="truncate text-[14px] text-mute">Order {q.jobId}, {relTime(q.startedAt)}</p></div><Badge tone="info" status>{q.status === "printing" ? "Printing now" : "Waiting"}</Badge></li>)}</ul>
                )}
              </section>
            </div>
          )}

          {tab === "history" && (
            <div className="space-y-6">
              {can("printers.control") && (
                <section aria-label="Write down a repair" className="space-y-4 rounded-[22px] bg-paper p-5">
                  <h3 className="text-[17px] font-semibold text-ink">Write down a repair or service</h3>
                  <div className="grid gap-4 sm:grid-cols-2">
                    <Field label="What was done"><Select value={maint.type} onChange={(e) => setMaint({ ...maint, type: e.target.value })}>{Object.entries(MAINTENANCE_TYPES).map(([k, v]) => <option key={k} value={k}>{v}</option>)}</Select></Field>
                    <Field label="Cost (₹)"><Input type="number" inputMode="decimal" value={maint.costRupees} onChange={(e) => setMaint({ ...maint, costRupees: e.target.value })} /></Field>
                  </div>
                  <Field label="Note"><Input value={maint.note} onChange={(e) => setMaint({ ...maint, note: e.target.value })} maxLength={300} /></Field>
                  <Button variant="primary" loading={busy === "log_maintenance"} onClick={() => void post("log_maintenance", maint, () => setMaint({ type: "inspection", note: "", costRupees: "" }))}>Save</Button>
                </section>
              )}
              <section aria-label="Past repairs">
                <h3 className="mb-2 text-[17px] font-semibold text-ink">Past work</h3>
                {data.maintenance.length === 0 ? <p className="text-[15px] text-mute">Nothing written down yet.</p> : (
                  <ul className="divide-y divide-line/70">{data.maintenance.map((m: Row) => <li key={m.id} className="py-3 text-[15px]"><p className="font-medium text-ink">{MAINTENANCE_TYPES[m.type] ?? m.type}{m.costPaise ? `, ${inr(m.costPaise)}` : ""}</p>{m.note && <p className="text-ink/70">{m.note}</p>}<p className="text-[14px] text-mute">{m.performedBy}, {dateTime(m.createdAt)}</p></li>)}</ul>
                )}
              </section>
            </div>
          )}

          {tab === "advanced" && (
            <div className="space-y-6">
              <dl className="grid grid-cols-2 gap-x-4 gap-y-4 md:grid-cols-3">
                <KV label="Model">{p.model}</KV>
                <KV label="Printer code" mono>{p.id}</KV>
                <KV label="Network address" mono>{p.ip ?? "Not set"}</KV>
                <KV label="Connection">{p.connection === "unknown" ? "Not known, kiosk is away" : p.connection}</KV>
                <KV label="State">{p.state}{p.errorCode ? ` (${p.errorCode})` : ""}</KV>
                <KV label="CUPS queue" mono>{p.cupsQueue ?? "Not set"}</KV>
                <KV label="Last report"><Freshness at={p.lastHeartbeat} nowMs={now} serverOnline={data.kiosk?.online} /></KV>
                <KV label="Pages, all time">{num(p.totalPages)}</KV>
                <KV label="Black ink or toner">{p.tonerBlack == null ? "Not reported" : `${p.tonerBlack}% (${p.tonerSource})`}</KV>
                <KV label="Drum">{p.drumLife == null ? "Not reported" : `${p.drumLife}% (${p.drumSource})`}</KV>
              </dl>
              <div className="flex flex-wrap gap-2">
                <Button size="sm" icon="terminal" disabled={!control} loading={busy === "fetch_cups_queue"}
                  onClick={async () => { if (await confirm({ title: "Read the printer queue?", message: "Asks the kiosk for the live CUPS queue. Nothing changes. The answer shows in the list below.", confirmLabel: "Read queue", tone: "primary" })) void post("fetch_cups_queue"); }}>Read printer queue</Button>
                <Button size="sm" icon="ban" disabled={!control} loading={busy === "clear_queue"}
                  onClick={async () => { if (await confirm({ title: "Remove stuck orders?", message: `Only orders stuck for more than ${data.jobTimeoutSec} seconds are removed and marked as not printed, so you can return the money. Orders printing now are not touched.`, confirmLabel: "Remove stuck orders", tone: "danger" })) void post("clear_queue"); }}>Remove stuck orders</Button>
              </div>
              <section aria-label="Printer choice">
                <h3 className="mb-3 text-[17px] font-semibold text-ink">When this printer is used</h3>
                <div className="grid gap-4 sm:grid-cols-2">
                  <Field label="Role"><Select value={p.role} disabled={!configure || busy === "patch"} onChange={(e) => void patch({ role: e.target.value })}><option value="primary">Main printer</option><option value="backup">Spare printer</option></Select></Field>
                  <Field label="Order of choice" hint="1 is used first"><Select value={p.priority} disabled={!configure || busy === "patch"} onChange={(e) => void patch({ priority: Number(e.target.value) })}>{[1, 2, 3, 4, 5].map((n) => <option key={n} value={n}>{n}</option>)}</Select></Field>
                </div>
                <Toggle checked={p.autoFailover} disabled={!configure || busy === "patch"} onChange={(v) => void patch({ autoFailover: v })} label="Take over if the main printer fails" />
              </section>
              <section aria-label="Set levels by hand">
                <h3 className="mb-1 text-[17px] font-semibold text-ink">Set levels by hand</h3>
                <p className="mb-3 text-[14.5px] text-mute">Use this when the numbers do not match the printer. Leave a box empty to keep its value.</p>
                <div className="grid grid-cols-2 gap-4">
                  {levelFields.map(([k, label]) => <Field key={k} label={label}><Input type="number" inputMode="numeric" value={levels[k]} onChange={(e) => setLevels({ ...levels, [k]: e.target.value })} /></Field>)}
                </div>
                <Button className="mt-4" disabled={!control || !Object.values(levels).some(Boolean)} loading={busy === "set_levels"}
                  onClick={async () => { if (await confirm({ title: "Save these levels?", message: "They replace the current numbers and are shown as entered by staff.", confirmLabel: "Save levels", tone: "primary" })) void post("set_levels", levels, () => setLevels({ paper: "", tonerBlack: "", tonerColor: "", drumLife: "" })); }}>Save levels</Button>
              </section>
              <MoreDetails label="Sent to the kiosk"><CommandList rows={data.commands} /></MoreDetails>
              <MoreDetails label="Printer messages">
                {data.events.length === 0 ? <p className="text-[15px] text-mute">No messages.</p> : (
                  <ul className="divide-y divide-line/70">{data.events.map((e: Row) => <li key={e.id} className="py-2.5 text-[15px]"><p className={e.kind === "error" ? "text-bad" : "text-ink"}>{e.message}</p><p className="text-[14px] text-mute">{dateTime(e.createdAt)}</p></li>)}</ul>
                )}
              </MoreDetails>
            </div>
          )}
        </div>
      )}
    </Modal>
  );
}
