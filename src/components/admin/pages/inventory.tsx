"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { api, useApi, useCan } from "@/lib/client";
import { INVENTORY_CATEGORIES, MAINTENANCE_TYPES } from "@/lib/constants";
import { dateTime, inr, num, relTime } from "@/lib/format";
import { PaperGauge, printerKind, type Row } from "../domain";
import { paperState } from "../logic";
import { Badge, Button, Card, DataTable, EmptyState, ErrorState, Field, Input, Modal, Notice, PageHeader, Select, Skeleton, Stat, StaleBanner, Tabs, Textarea, UpdatedAt, useUi, type Col } from "../ui";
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

  const movementCols: Col<Row>[] = [
    { key: "item", header: "Item", primary: true, render: (m) => <span className="text-[16px] font-semibold text-ink">{m.itemName}</span> },
    { key: "qty", header: "Change", secondary: true, align: "right", render: (m) => <span className={`text-[16px] font-semibold tabular ${m.qty > 0 ? "text-ok" : "text-ink"}`}>{m.qty > 0 ? "+" : ""}{num(m.qty)} {m.unit}</span> },
    { key: "kind", header: "What", render: (m) => KIND[m.kind] ?? m.kind },
    { key: "note", header: "Note", render: (m) => <span className="text-ink/75">{[m.supplier, m.reference, m.note].filter(Boolean).join(", ") || "None"}</span> },
    { key: "by", header: "By", render: (m) => `${m.byName ?? "Not known"}, ${dateTime(m.createdAt)}` },
  ];
  const maintCols: Col<MaintRow>[] = [
    { key: "type", header: "What was done", primary: true, render: (m) => <><p className="text-[16px] font-semibold text-ink">{MAINTENANCE_TYPES[m.type] ?? m.type}</p><p className="text-[14.5px] text-mute">{m.printerName}</p></> },
    { key: "note", header: "Note", render: (m) => <span className="text-ink/75">{m.note || "None"}</span> },
    { key: "by", header: "By", render: (m) => m.performedBy },
    { key: "at", header: "When", secondary: true, render: (m) => <span className="whitespace-nowrap" title={dateTime(m.createdAt)}>{relTime(m.createdAt)}</span> },
  ];

  if (!can("inventory.view") && !can("printers.view")) return <ErrorState error={Object.assign(new Error("Ask an admin to open it for you."), { status: 403 }) as never} />;

  return (
    <div className="space-y-6">
      <PageHeader title="Paper and ink" subtitle="Paper in the printers, and the paper and ink you keep in store."
        actions={<UpdatedAt updatedAt={inv.updatedAt ?? prn.updatedAt} refreshing={inv.refreshing || prn.refreshing} onRefresh={reloadAll} failed={!!inv.error || !!prn.error} />} />
      <StaleBanner error={inv.error ?? prn.error} updatedAt={inv.updatedAt ?? prn.updatedAt} retry={reloadAll} />
      <Tabs<Tab> label="Sections" value={tab} onChange={setTab} tabs={[{ value: "paper", label: "In the printers", badge: paperAlerts.length || undefined }, { value: "stock", label: "In store", badge: low.length || undefined }, { value: "spend", label: "Purchases" }, { value: "ledger", label: "History" }]} />

      {tab === "paper" && (
        !can("printers.view") ? <Notice tone="neutral">Your account cannot see printers.</Notice> : prn.error && !prn.data ? <ErrorState error={prn.error} retry={prn.reload} /> : !prn.data ? <Skeleton className="h-56 rounded-[24px]" /> : printers.length === 0 ? <Card><EmptyState icon="printer" title="No printer yet" /></Card> : (
          <div className="grid gap-5 md:grid-cols-2">
            {printers.map((p) => (
              <Card key={p.id} title={p.name} subtitle={printerKind(p)}>
                <PaperGauge remaining={p.paperRemaining} capacity={p.paperCapacity} source={p.paperSource} />
                {can("printers.control") && <Button className="mt-5" size="sm" variant={paperState(p.paperRemaining, p.paperCapacity) === "ok" ? "secondary" : "primary"} icon="plus" onClick={() => setOpenPrinter(p.id)}>Add paper</Button>}
              </Card>
            ))}
          </div>
        )
      )}

      {tab === "ledger" && can("printers.view") && (
        <Card title="Paper added and repairs" padded={false}>
          {hist.error && !hist.rows ? <ErrorState error={new Error(hist.error)} retry={() => void loadHist()} /> : (
            <DataTable caption="Paper added and repairs" rows={hist.rows ?? undefined} cols={maintCols} rowKey={(m) => `${m.printerId}-${m.id}`} loading={hist.rows === null} empty={<EmptyState icon="wrench" title="Nothing written down yet" />} />
          )}
          {hist.error && hist.rows && <p className="px-6 pb-4 text-[14.5px] text-bad">The latest update did not load: {hist.error}</p>}
        </Card>
      )}

      {tab !== "paper" && (!can("inventory.view") ? <Notice tone="neutral">Your account cannot see the store.</Notice> : inv.error && !inv.data ? <ErrorState error={inv.error} retry={inv.reload} /> : !inv.data ? <Skeleton className="h-56 rounded-[24px]" /> : (
        <>
          {tab === "stock" && (
            <>
              {items.length === 0 ? <Card><EmptyState icon="inventory" title="Nothing in store yet" hint="Add your paper and ink to keep count of them." /></Card> : (
                <ul className="grid gap-5 md:grid-cols-2">
                  {items.map((i) => (
                    <li key={i.id}>
                      <Card className="h-full">
                        <div className="flex items-start justify-between gap-3">
                          <h2 className="min-w-0 text-[17px] font-semibold leading-snug text-ink">{i.name}</h2>
                          {i.low ? <Badge tone="bad" status>Buy more</Badge> : <Badge tone="good" status>Enough</Badge>}
                        </div>
                        <p className="mt-4 text-[32px] font-semibold leading-none tracking-tight tabular">{num(i.stock)} <span className="text-[16px] font-normal tracking-normal text-mute">{i.unit}</span></p>
                        <p className="mt-2 text-[14.5px] text-mute">Buy more when {num(i.reorderThreshold)} are left.{i.daysLeft != null && ` Enough for about ${i.daysLeft} more days.`}</p>
                        {can("inventory.manage") && (
                          <div className="mt-5 flex flex-wrap gap-2">
                            <Button size="sm" variant="primary" onClick={() => setMode({ kind: "purchase", item: i })}>I bought more</Button>
                            <Button size="sm" onClick={() => setMode({ kind: "consume", item: i })}>I used some</Button>
                            <Button size="sm" variant="ghost" onClick={() => setMode({ kind: "adjust", item: i })}>Correct count</Button>
                            <Button size="sm" variant="ghost" onClick={() => setMode({ kind: "threshold", item: i })}>Set reminder</Button>
                          </div>
                        )}
                      </Card>
                    </li>
                  ))}
                </ul>
              )}
              {can("inventory.manage") && <Button icon="plus" onClick={() => setMode({ kind: "create" })}>Add a new item</Button>}
            </>
          )}
          {tab === "spend" && (
            <>
              <div className="grid gap-5 sm:grid-cols-2"><Stat label="Spent this month" value={inr(monthSpend)} note="From the purchases you saved" /></div>
              <Card title="Spent each month"><MonthlySpend rows={(inv.data.monthly ?? []) as Row[]} /></Card>
              <Card title="Everything you bought" padded={false}><DataTable caption="Purchases" rows={inv.data.movements?.filter((m: Row) => m.kind === "purchase")} cols={movementCols} rowKey={(m) => m.id} empty={<EmptyState icon="inventory" title="No purchases yet" />} /></Card>
            </>
          )}
          {tab === "ledger" && <Card title="Changes in the store" padded={false}><DataTable caption="Changes in the store" rows={inv.data.movements} cols={movementCols} rowKey={(m) => m.id} empty={<EmptyState icon="inventory" title="No changes yet" />} /></Card>}
        </>
      ))}

      <StockModal mode={mode} onClose={() => setMode(null)} onDone={() => { setMode(null); inv.reload(); }} />
      <PrinterDetail id={openPrinter} onClose={() => setOpenPrinter(null)} onChanged={reloadAll} />
    </div>
  );
}

const KIND: Record<string, string> = { purchase: "Bought", consumption: "Used", consume: "Used", adjustment: "Count corrected", adjust: "Count corrected" };

function MonthlySpend({ rows }: { rows: Row[] }) {
  const months = [...new Set(rows.map((m) => m.month as string))].sort().reverse();
  if (!months.length) return <EmptyState icon="inventory" title="No purchases yet" hint="Press I bought more on the In store tab." />;
  return (
    <ul className="divide-y divide-line/70">
      {months.map((m) => {
        const of = rows.filter((x) => x.month === m);
        return (
          <li key={m} className="flex items-start justify-between gap-4 py-3.5 first:pt-0 last:pb-0">
            <div><p className="text-[16px] font-semibold text-ink">{new Date(`${m}-01T00:00:00+05:30`).toLocaleDateString("en-IN", { month: "long", year: "numeric", timeZone: "Asia/Kolkata" })}</p>
              <p className="text-[14.5px] text-mute">{of.map((x) => `${INVENTORY_CATEGORIES[x.category] ?? x.category} ${inr(x.spendPaise)}`).join(", ")}</p></div>
            <p className="text-[17px] font-semibold tabular">{inr(of.reduce((a, x) => a + x.spendPaise, 0))}</p>
          </li>
        );
      })}
    </ul>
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
    if (k === "threshold" && f.reorderThreshold === undefined) return toast("error", "Enter a number");
    if (!(await confirm({ title: k === "create" ? "Add this item?" : "Save this change?", message: k === "create" ? "It starts at zero. Then press I bought more to add your stock." : "It is saved in the history with your name.", confirmLabel: "Save", tone: "primary" }))) return;
    setBusy(true);
    try {
      const r = await api<Row>("/api/admin/inventory", { method: "POST", body });
      toast("success", r.message);
      setF({});
      onDone();
    } catch (e) { toast("error", (e as Error).message); } finally { setBusy(false); }
  };
  const title = k === "create" ? "Add a new item" : k === "purchase" ? "I bought more" : k === "consume" ? "I used some" : k === "threshold" ? "Remind me to buy" : "Correct the count";
  return (
    <Modal open={!!mode} onClose={close} title={title} size="md" footer={<><Button onClick={close}>Cancel</Button><Button variant="primary" loading={busy} disabled={adjustNeedsNote} onClick={() => void submit()}>Save</Button></>}>
      <div className="space-y-4">
        {k === "create" && (
          <>
            <Field label="Name"><Input value={f.name ?? ""} onChange={(e) => set("name", e.target.value)} /></Field>
            <div className="grid gap-4 sm:grid-cols-2">
              <Field label="Short code"><Input value={f.sku ?? ""} onChange={(e) => set("sku", e.target.value)} autoCapitalize="characters" /></Field>
              <Field label="Type"><Select value={f.category ?? "paper"} onChange={(e) => set("category", e.target.value)}>{Object.entries(INVENTORY_CATEGORIES).map(([a, b]) => <option key={a} value={a}>{b}</option>)}</Select></Field>
              <Field label="Counted in (sheets, boxes)"><Input value={f.unit ?? ""} onChange={(e) => set("unit", e.target.value)} /></Field>
              <Field label="Remind me when this many are left"><Input type="number" inputMode="numeric" value={f.reorderThreshold ?? ""} onChange={(e) => set("reorderThreshold", e.target.value)} /></Field>
              <Field label="Price of one (₹)"><Input type="number" inputMode="decimal" value={f.unitCostRupees ?? ""} onChange={(e) => set("unitCostRupees", e.target.value)} /></Field>
            </div>
          </>
        )}
        {k === "threshold" && <Field label="Remind me when this many are left" hint={`Now: ${num(it?.reorderThreshold)} ${it?.unit}`}><Input type="number" inputMode="numeric" min={0} value={f.reorderThreshold ?? ""} onChange={(e) => set("reorderThreshold", e.target.value)} /></Field>}
        {(k === "purchase" || k === "consume" || k === "adjust") && (
          <>
            <p className="rounded-2xl bg-paper px-4 py-3 text-[15px] text-ink/70"><b className="font-semibold text-ink">{it?.name}</b><br />You have {num(it?.stock)} {it?.unit} now</p>
            <Field label={k === "adjust" ? "Add or take away" : k === "purchase" ? "How many did you buy" : "How many did you use"} hint={k === "adjust" ? "Write -20 if 20 are missing, or 20 if you found 20 more" : undefined}><Input type="number" inputMode="numeric" value={f.qty ?? ""} onChange={(e) => set("qty", e.target.value)} /></Field>
            {k === "purchase" && (
              <div className="grid gap-4 sm:grid-cols-2">
                <Field label="Price of one (₹)"><Input type="number" inputMode="decimal" step="0.01" value={f.unitCostRupees ?? String((it?.unitCostPaise ?? 0) / 100)} onChange={(e) => set("unitCostRupees", e.target.value)} /></Field>
                <Field label="Shop"><Input value={f.supplier ?? ""} onChange={(e) => set("supplier", e.target.value)} /></Field>
                <Field label="Bill number"><Input value={f.reference ?? ""} onChange={(e) => set("reference", e.target.value)} /></Field>
              </div>
            )}
            <Field label={k === "adjust" ? "Why" : "Note"}><Textarea value={f.note ?? ""} onChange={(e) => set("note", e.target.value)} rows={2} /></Field>
          </>
        )}
      </div>
    </Modal>
  );
}
