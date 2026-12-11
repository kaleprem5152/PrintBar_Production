"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { api, useApi, useCan } from "@/lib/client";
import { INVENTORY_CATEGORIES, MAINTENANCE_TYPES } from "@/lib/constants";
import { dateTime, inr, num, relTime } from "@/lib/format";
import { PaperGauge, PrinterBadge, type Row } from "../domain";
import { paperState } from "../logic";
import { Badge, Button, Card, DataTable, EmptyState, ErrorState, Field, Input, KindTag, Modal, Notice, PageHeader, Select, Skeleton, Stat, StaleBanner, Tabs, Textarea, UpdatedAt, useUi, type Col } from "../ui";
import { PrinterDetail } from "./printers";

type Tab = "paper" | "stock" | "spend" | "ledger";
type Mode = { kind: "purchase" | "adjust" | "consume" | "create" | "threshold"; item?: Row } | null;
type MaintRow = Row & { printerId: string; printerName: string };

export default function Inventory() {
  const can = useCan();
  const inv = useApi<Row>(can("inventory.view") ? "/api/admin/inventory" : null, { interval: 30000 });
  const prn = useApi<Row>(can("printers.view") ? "/api/admin/printers" : null, { interval: 30000 });
  const [tab, setTab] = useState<Tab>("paper");
  const [mode, setMode] = useState<Mode>(null);
  const [openPrinter, setOpenPrinter] = useState<string | null>(null);

  const printers: Row[] = useMemo(() => prn.data?.printers ?? [], [prn.data]);
  const ids = printers.map((p) => p.id).join(",");
  // Maintenance + refill history lives per printer; gather it for the table below (printers are few).
  const [hist, setHist] = useState<{ rows: MaintRow[] | null; error: string | null }>({ rows: null, error: null });
  const loadHist = useCallback(async () => {
    if (!ids) { setHist({ rows: [], error: null }); return; }
    try {
      const all = await Promise.all(ids.split(",").map((id) => api<Row>(`/api/admin/printers/${id}`, { poll: true })));
      const rows = all.flatMap((d) => (d.maintenance as Row[]).map((m) => ({ ...m, printerId: d.printer.id, printerName: d.printer.name }) as MaintRow));
      rows.sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
      setHist({ rows, error: null });
    } catch (e) { setHist((h) => ({ ...h, error: (e as Error).message })); }
  }, [ids]);
  useEffect(() => { if (prn.data) void loadHist(); }, [prn.data, loadHist]);

  const items: Row[] = inv.data?.items ?? [];
  const low = items.filter((i) => i.low);
  const paperPrinters = printers.map((p) => ({ p, st: paperState(p.paperRemaining, p.paperCapacity) }));
  const paperAlerts = paperPrinters.filter((x) => x.st === "low" || x.st === "out");
  const thisMonth = new Date().toISOString().slice(0, 7);
  const monthSpend = ((inv.data?.monthly ?? []) as Row[]).filter((m) => m.month === thisMonth).reduce((a, m) => a + m.spendPaise, 0);
  const reloadAll = () => { inv.reload(); prn.reload(); void loadHist(); };

  const stockCols: Col<Row>[] = [
    { key: "item", header: "Item", primary: true, render: (i) => <div className="min-w-0"><p className="truncate text-[13px] font-medium text-slate-900">{i.name}</p><p className="text-xs text-slate-500">{i.sku}, {INVENTORY_CATEGORIES[i.category] ?? i.category}</p></div> },
    { key: "state", header: "State", secondary: true, render: (i) => (i.low ? <Badge tone="bad" dot>Reorder</Badge> : <Badge tone="good" dot>In stock</Badge>) },
    { key: "stock", header: "On hand", align: "right", render: (i) => <span className="tabular font-medium">{num(i.stock)} <span className="text-xs font-normal text-slate-500">{i.unit}</span></span> },
    { key: "reorder", header: "Reorder at", align: "right", hideBelow: "lg", render: (i) => <span className="tabular">{num(i.reorderThreshold)}</span> },
    { key: "used", header: "Used, 30 days", hideBelow: "lg", render: (i) => <span className="tabular">{num(i.used30d)}</span> },
    { key: "left", header: "Days left (estimate)", render: (i) => (i.daysLeft == null ? <span className="text-slate-400">No recent usage</span> : <span className="tabular">~{i.daysLeft}</span>) },
    { key: "cost", header: "Unit cost", align: "right", hideBelow: "xl", render: (i) => inr(i.unitCostPaise) },
    { key: "actions", header: "Actions", render: (i) => (can("inventory.manage") ? (
      <div className="flex flex-wrap gap-1.5" onClick={(e) => e.stopPropagation()}>
        <Button size="sm" onClick={() => setMode({ kind: "purchase", item: i })}>Purchase</Button>
        <Button size="sm" onClick={() => setMode({ kind: "consume", item: i })}>Use</Button>
        <Button size="sm" onClick={() => setMode({ kind: "adjust", item: i })}>Adjust</Button>
        <Button size="sm" onClick={() => setMode({ kind: "threshold", item: i })}>Reorder level</Button>
      </div>
    ) : <span className="text-xs text-slate-400">No permission</span>) },
  ];
  const ledgerCols: Col<Row>[] = [
    { key: "item", header: "Item", primary: true, render: (m) => <span className="text-[13px] font-medium">{m.itemName}</span> },
    { key: "qty", header: "Change", secondary: true, align: "right", render: (m) => <span className={`font-medium tabular ${m.qty > 0 ? "text-emerald-700" : "text-red-700"}`}>{m.qty > 0 ? "+" : ""}{num(m.qty)} {m.unit}</span> },
    { key: "kind", header: "Type", render: (m) => <Badge tone={m.kind === "purchase" ? "good" : m.kind === "adjustment" ? "accent" : "neutral"}>{m.kind}</Badge> },
    { key: "note", header: "Note, supplier, reference", render: (m) => <span className="text-xs text-slate-600">{[m.note, m.supplier, m.reference].filter(Boolean).join(" · ") || "None"}</span> },
    { key: "by", header: "Operator", render: (m) => <span className="text-[13px]">{m.byName ?? "Unknown"}</span> },
    { key: "at", header: "When", render: (m) => <span className="whitespace-nowrap text-xs text-slate-500">{dateTime(m.createdAt)}</span> },
  ];
  const maintCols: Col<MaintRow>[] = [
    { key: "printer", header: "Printer", primary: true, render: (m) => <span className="text-[13px] font-medium">{m.printerName} <span className="font-normal text-slate-400">{m.printerId}</span></span> },
    { key: "type", header: "Type", secondary: true, render: (m) => <Badge tone={m.type === "paper_refill" ? "info" : "neutral"}>{MAINTENANCE_TYPES[m.type] ?? m.type}</Badge> },
    { key: "note", header: "Note", render: (m) => <span className="text-xs text-slate-600">{m.note || "None"}</span> },
    { key: "by", header: "Operator", render: (m) => <span className="text-[13px]">{m.performedBy}</span> },
    { key: "at", header: "Timestamp", render: (m) => <span className="whitespace-nowrap text-xs text-slate-600" title={relTime(m.createdAt)}>{dateTime(m.createdAt)}</span> },
  ];

  if (!can("inventory.view") && !can("printers.view")) return <ErrorState error={Object.assign(new Error("Requires inventory.view or printers.view"), { status: 403 }) as never} />;

  return (
    <div className="space-y-4">
      <PageHeader title="Inventory and maintenance" subtitle="Paper trays, consumable stock, refills and maintenance records"
        actions={<>
          {can("inventory.manage") && tab !== "paper" && <Button variant="primary" icon="plus" onClick={() => setMode({ kind: "create" })}>New item</Button>}
          <UpdatedAt updatedAt={inv.updatedAt ?? prn.updatedAt} refreshing={inv.refreshing || prn.refreshing} onRefresh={reloadAll} failed={!!inv.error || !!prn.error} />
        </>} />
      <StaleBanner error={inv.error ?? prn.error} updatedAt={inv.updatedAt ?? prn.updatedAt} retry={reloadAll} />

      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        <Stat label="Trays low or empty" kind={<KindTag kind="estimate" text="Mixed sources" />} value={can("printers.view") ? (prn.data ? paperAlerts.length : "…") : "No access"} tone={paperAlerts.length ? "warn" : "neutral"} note="At or below 10% of 250-sheet capacity" />
        <Stat label="Stock items to reorder" kind={<KindTag kind="current" />} value={can("inventory.view") ? (inv.data ? low.length : "…") : "No access"} tone={low.length ? "bad" : "neutral"} note={low.map((l) => l.name).slice(0, 2).join(", ") || "All above reorder level"} />
        <Stat label="Procurement this month" kind={<KindTag kind="historical" text="month to date" />} value={can("inventory.view") ? inr(monthSpend) : "No access"} note="Recorded purchases" />
        <Stat label="Items tracked" kind={<KindTag kind="current" />} value={can("inventory.view") ? items.length : "No access"} />
      </div>

      <Tabs<Tab> label="Inventory sections" value={tab} onChange={setTab} tabs={[{ value: "paper", label: "Paper and maintenance", badge: paperAlerts.length || undefined }, { value: "stock", label: "Stock", badge: low.length || undefined }, { value: "spend", label: "Procurement" }, { value: "ledger", label: "Audit ledger" }]} />

      {tab === "paper" && (
        <div className="space-y-4">
          {!can("printers.view") ? <Notice tone="neutral" title="Printer data unavailable">Paper trays and maintenance records need the printers.view permission.</Notice> : prn.error && !prn.data ? <ErrorState error={prn.error} retry={prn.reload} /> : !prn.data ? <Skeleton className="h-40" /> : printers.length === 0 ? <Card><EmptyState icon="printer" title="No printers registered" /></Card> : (
            <>
              {paperAlerts.length > 0 && (
                <Notice tone={paperAlerts.some((x) => x.st === "out") ? "bad" : "warn"} title="Paper needs attention">
                  {paperAlerts.map((x) => `${x.p.name} is ${x.st === "out" ? "empty" : "low"} (${x.p.paperRemaining} of ${x.p.paperCapacity}, ${x.p.paperSource})`).join("; ")}. Level sources are labelled on each tray; estimated and manual values may differ from the real tray.
                </Notice>
              )}
              <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-3">
                {printers.map((p) => (
                  <Card key={p.id} title={p.name} subtitle={`${p.id}, ${p.model}`} action={<PrinterBadge s={p.live} />}>
                    <PaperGauge remaining={p.paperRemaining} capacity={p.paperCapacity} source={p.paperSource} />
                    <p className="mt-2 text-xs text-slate-500">Last successful print: {p.lastSuccessfulPrintAt ? relTime(p.lastSuccessfulPrintAt) : "never recorded"}</p>
                    <div className="mt-3 flex gap-2">
                      <Button size="sm" variant="primary" icon="plus" disabled={!can("printers.control")} onClick={() => setOpenPrinter(p.id)}>Refill or add note</Button>
                    </div>
                    {!can("printers.control") && <p className="mt-2 text-xs text-slate-500">Your role cannot change printers (printers.control).</p>}
                  </Card>
                ))}
              </div>
              <Card title="Refill and maintenance history" subtitle="Who did what and when, newest first" padded={false}>
                {hist.error && !hist.rows ? <ErrorState error={new Error(hist.error)} retry={() => void loadHist()} /> : (
                  <DataTable caption="Refill and maintenance history" rows={hist.rows ?? undefined} cols={maintCols} rowKey={(m) => `${m.printerId}-${m.id}`} loading={hist.rows === null} empty={<EmptyState icon="inventory" title="No refills or maintenance recorded" />} />
                )}
              </Card>
              {hist.error && hist.rows && <p className="text-xs text-red-700">History refresh failed: {hist.error}. Showing earlier data.</p>}
            </>
          )}
        </div>
      )}

      {tab !== "paper" && (!can("inventory.view") ? <Notice tone="neutral" title="Unavailable">Requires inventory.view.</Notice> : inv.error && !inv.data ? <ErrorState error={inv.error} retry={inv.reload} /> : (
        <Card padded={false} title={tab === "stock" ? "Stock on hand" : tab === "spend" ? "Procurement" : "Stock movements and manual adjustments"}>
          {tab === "stock" && <DataTable caption="Stock on hand" rows={inv.data?.items} cols={stockCols} rowKey={(i) => i.id} loading={inv.loading} empty={<EmptyState icon="inventory" title="No inventory items" hint="Create an item to start tracking stock." />} />}
          {tab === "spend" && (
            <div className="space-y-4 p-4">
              <MonthlySpend rows={(inv.data?.monthly ?? []) as Row[]} />
              <h3 className="text-sm font-semibold text-slate-900">Purchase history</h3>
              <div className="-mx-4 border-t border-slate-100"><DataTable caption="Purchase history" rows={inv.data?.movements?.filter((m: Row) => m.kind === "purchase")} cols={ledgerCols} rowKey={(m) => m.id} loading={inv.loading} empty={<EmptyState icon="inventory" title="No purchases yet" />} /></div>
            </div>
          )}
          {tab === "ledger" && <DataTable caption="Stock movements" rows={inv.data?.movements} cols={ledgerCols} rowKey={(m) => m.id} loading={inv.loading} empty={<EmptyState icon="inventory" title="No movements recorded" />} />}
        </Card>
      ))}

      <StockModal mode={mode} onClose={() => setMode(null)} onDone={() => { setMode(null); inv.reload(); }} />
      <PrinterDetail id={openPrinter} onClose={() => setOpenPrinter(null)} onChanged={reloadAll} />
    </div>
  );
}

function MonthlySpend({ rows }: { rows: Row[] }) {
  const months = [...new Set(rows.map((m) => m.month as string))].sort().reverse();
  if (!months.length) return <EmptyState icon="inventory" title="No purchases recorded" hint="Record a purchase on the Stock tab." />;
  const cats = Object.keys(INVENTORY_CATEGORIES);
  return (
    <div className="scroll-thin overflow-x-auto rounded-lg border border-slate-200">
      <table className="w-full min-w-[480px] text-left text-[13px]">
        <caption className="sr-only">Monthly procurement spend by category</caption>
        <thead><tr className="border-b border-slate-200 bg-slate-50 text-xs text-slate-500"><th scope="col" className="px-3 py-2 font-medium">Month</th>{cats.map((c) => <th key={c} scope="col" className="px-3 py-2 text-right font-medium">{INVENTORY_CATEGORIES[c]}</th>)}<th scope="col" className="px-3 py-2 text-right font-medium">Total</th></tr></thead>
        <tbody className="divide-y divide-slate-100">
          {months.map((m) => {
            const by = (c: string) => rows.filter((x) => x.month === m && x.category === c).reduce((a, x) => a + x.spendPaise, 0);
            return <tr key={m}><th scope="row" className="px-3 py-2 font-medium text-slate-800">{m}</th>{cats.map((c) => <td key={c} className="px-3 py-2 text-right tabular">{by(c) ? inr(by(c)) : "None"}</td>)}<td className="px-3 py-2 text-right font-medium tabular">{inr(cats.reduce((a, c) => a + by(c), 0))}</td></tr>;
          })}
        </tbody>
      </table>
    </div>
  );
}

function StockModal({ mode, onClose, onDone }: { mode: Mode; onClose: () => void; onDone: () => void }) {
  const [f, setF] = useState<Row>({});
  const [busy, setBusy] = useState(false);
  const { toast, confirm } = useUi();
  const set = (k: string, v: string) => setF((p) => ({ ...p, [k]: v }));
  const k = mode?.kind;
  const it = mode?.item;
  const close = () => { setF({}); onClose(); };
  const adjustNeedsNote = k === "adjust" && !String(f.note ?? "").trim();
  const submit = async () => {
    const body: Row = k === "create" ? { action: "create", ...f } : { action: k, itemId: it?.id, ...f };
    if (k === "threshold" && f.reorderThreshold === undefined) return toast("error", "Enter a reorder level");
    if (!(await confirm({ title: k === "create" ? "Create this item?" : "Save this stock change?", message: k === "create" ? "The item starts with zero stock." : "It is written to the audit ledger under your name and cannot be edited afterwards.", confirmLabel: "Save", tone: "primary" }))) return;
    setBusy(true);
    try {
      const r = await api<Row>("/api/admin/inventory", { method: "POST", body });
      toast("success", r.message);
      setF({});
      onDone();
    } catch (e) { toast("error", (e as Error).message); } finally { setBusy(false); }
  };
  const title = k === "create" ? "New inventory item" : k === "purchase" ? `Record purchase: ${it?.name}` : k === "consume" ? `Record usage: ${it?.name}` : k === "threshold" ? `Reorder level: ${it?.name}` : `Manual stock adjustment: ${it?.name}`;
  return (
    <Modal open={!!mode} onClose={close} title={title} size="md" footer={<><Button onClick={close}>Cancel</Button><Button variant="primary" loading={busy} disabled={adjustNeedsNote} onClick={() => void submit()}>Save</Button></>}>
      <div className="space-y-4">
        {k === "create" && (
          <>
            <Field label="Name"><Input value={f.name ?? ""} onChange={(e) => set("name", e.target.value)} /></Field>
            <div className="grid grid-cols-2 gap-3">
              <Field label="SKU"><Input value={f.sku ?? ""} onChange={(e) => set("sku", e.target.value)} autoCapitalize="characters" /></Field>
              <Field label="Category"><Select value={f.category ?? "paper"} onChange={(e) => set("category", e.target.value)}>{Object.entries(INVENTORY_CATEGORIES).map(([a, b]) => <option key={a} value={a}>{b}</option>)}</Select></Field>
              <Field label="Unit (for example sheets)"><Input value={f.unit ?? ""} onChange={(e) => set("unit", e.target.value)} /></Field>
              <Field label="Reorder threshold"><Input type="number" inputMode="numeric" value={f.reorderThreshold ?? ""} onChange={(e) => set("reorderThreshold", e.target.value)} /></Field>
              <Field label="Unit cost (INR)"><Input type="number" inputMode="decimal" value={f.unitCostRupees ?? ""} onChange={(e) => set("unitCostRupees", e.target.value)} /></Field>
            </div>
          </>
        )}
        {k === "threshold" && <Field label="Reorder when stock falls to" hint={`Currently ${num(it?.reorderThreshold)} ${it?.unit}`}><Input type="number" inputMode="numeric" min={0} value={f.reorderThreshold ?? ""} onChange={(e) => set("reorderThreshold", e.target.value)} /></Field>}
        {(k === "purchase" || k === "consume" || k === "adjust") && (
          <>
            <p className="rounded-md bg-slate-50 px-3 py-2 text-[13px] text-slate-600">Current stock: <b>{num(it?.stock)} {it?.unit}</b></p>
            <Field label={k === "adjust" ? "Change (negative to reduce)" : "Quantity"} hint={k === "adjust" ? "For example -120 for damaged stock, +50 after a recount" : undefined}><Input type="number" inputMode="numeric" value={f.qty ?? ""} onChange={(e) => set("qty", e.target.value)} /></Field>
            {k === "purchase" && (
              <div className="grid grid-cols-2 gap-3">
                <Field label="Unit cost (INR)"><Input type="number" inputMode="decimal" step="0.01" value={f.unitCostRupees ?? String((it?.unitCostPaise ?? 0) / 100)} onChange={(e) => set("unitCostRupees", e.target.value)} /></Field>
                <Field label="Supplier"><Input value={f.supplier ?? ""} onChange={(e) => set("supplier", e.target.value)} /></Field>
                <Field label="Invoice or reference"><Input value={f.reference ?? ""} onChange={(e) => set("reference", e.target.value)} /></Field>
              </div>
            )}
            <Field label={k === "adjust" ? "Reason (required, audited)" : "Note"}><Textarea value={f.note ?? ""} onChange={(e) => set("note", e.target.value)} rows={2} /></Field>
          </>
        )}
        <p className="text-xs text-slate-500">Every change is written to the audit ledger with your name and the time.</p>
      </div>
    </Modal>
  );
}
