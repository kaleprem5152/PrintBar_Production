"use client";

import { useState } from "react";
import { api, useApi, useCan } from "@/lib/client";
import { dateTime, inr } from "@/lib/format";
import { calcQuote, type PricingConfig } from "@/lib/quote";
import type { Row } from "../domain";
import { Badge, Button, Card, ErrorState, Field, FOCUS, Icon, Input, Modal, Notice, PageHeader, Segmented, Select, Skeleton, StaleBanner, Toggle, UpdatedAt, cx, useUi } from "../ui";

type Form = { bw: string; color: string; duplex: string; min: string; pps: number[]; single: boolean; double: boolean; maxCopies: string; maxPages: string; note: string };
const toForm = (p: Row): Form => ({ bw: String(p.bwPaise / 100), color: String(p.colorPaise / 100), duplex: String(p.duplexDiscountPct), min: String(p.minTxnPaise / 100), pps: p.config.pagesPerSheet, single: p.config.singleSided, double: p.config.doubleSided, maxCopies: String(p.config.maxCopies), maxPages: String(p.config.maxPages), note: "" });

/** Same limits the server enforces on publish, so errors appear before the request is made. */
function validate(f: Form): { errors: Partial<Record<keyof Form, string>>; cfg: PricingConfig | null } {
  const e: Partial<Record<keyof Form, string>> = {};
  const rupeesToPaise = (v: string, k: keyof Form, min: number, max: number, what: string) => {
    const n = Number(v);
    if (v.trim() === "" || !Number.isFinite(n)) { e[k] = `${what} must be a number`; return 0; }
    const p = Math.round(n * 100);
    if (p < min || p > max) e[k] = `${what} must be between ${inr(min)} and ${inr(max)}`;
    return p;
  };
  const whole = (v: string, k: keyof Form, min: number, max: number, what: string) => {
    const n = Number(v);
    if (v.trim() === "" || !Number.isInteger(n) || n < min || n > max) { e[k] = `${what} must be a whole number from ${min} to ${max}`; return min; }
    return n;
  };
  const bw = rupeesToPaise(f.bw, "bw", 1, 100000, "B&W price");
  const color = rupeesToPaise(f.color, "color", 1, 100000, "Colour price");
  const min = rupeesToPaise(f.min, "min", 0, 1000000, "Minimum transaction");
  const duplex = whole(f.duplex, "duplex", 0, 90, "Discount");
  const maxCopies = whole(f.maxCopies, "maxCopies", 1, 500, "Maximum copies");
  const maxPages = whole(f.maxPages, "maxPages", 1, 2000, "Maximum pages");
  if (!f.pps.length) e.pps = "Offer at least one pages-per-sheet option";
  if (!f.single && !f.double) e.single = "Offer at least one sided option";
  if (Object.keys(e).length) return { errors: e, cfg: null };
  return { errors: e, cfg: { bwPaise: bw, colorPaise: color, duplexDiscountPct: duplex, minTxnPaise: min, config: { pagesPerSheet: f.pps, maxCopies, maxPages, singleSided: f.single, doubleSided: f.double } } };
}
const sides = (c: { singleSided: boolean; doubleSided: boolean }) => [c.singleSided && "single", c.doubleSided && "double"].filter(Boolean).join(" and ");

export default function Pricing() {
  const { data, error, loading, refreshing, updatedAt, reload } = useApi<Row>("/api/admin/pricing");
  if (error && !data) return <div className="space-y-4"><PageHeader title="Pricing" /><Card><ErrorState error={error} retry={reload} /></Card></div>;
  if (loading || !data) return <div className="space-y-3" aria-busy="true"><Skeleton className="h-10 w-1/3" /><Skeleton className="h-96" /></div>;
  // Keyed by version so a successful publish remounts the editor with the new live values.
  return (
    <div className="space-y-4">
      <PageHeader title="Pricing and print options"
        subtitle={<>Live version <b>v{data.active.id}</b>, published {dateTime(data.active.createdAt)} by {data.active.publishedBy}</>}
        actions={<><Badge tone="good" dot>Live in customer app</Badge><UpdatedAt updatedAt={updatedAt} refreshing={refreshing} onRefresh={reload} failed={!!error} /></>} />
      <StaleBanner error={error} updatedAt={updatedAt} retry={reload} />
      <Editor key={data.active.id} data={data} reload={reload} />
    </div>
  );
}

function Editor({ data, reload }: { data: Row; reload: () => void }) {
  const can = useCan();
  const { toast } = useUi();
  const active: Row = data.active;
  const [form, setForm] = useState<Form>(() => toForm(active));
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [pv, setPv] = useState({ pages: "10", color: "bw" as "bw" | "color", sided: "single" as "single" | "double", pps: 1, copies: "1" });

  const readonly = !can("pricing.manage");
  const { errors, cfg: next } = validate(form);
  const base = toForm(active);
  const { note: _n1, ...formNow } = form;
  const { note: _n2, ...formBase } = base;
  void _n1; void _n2;
  const dirty = JSON.stringify(formNow) !== JSON.stringify(formBase);
  const noteOk = form.note.trim().length >= 3;
  const set = <K extends keyof Form>(k: K, v: Form[K]) => setForm((f) => ({ ...f, [k]: v }));
  const togglePps = (n: number) => set("pps", form.pps.includes(n) ? form.pps.filter((x) => x !== n) : [...form.pps, n].sort((a, b) => a - b));

  const activeCfg: PricingConfig = { bwPaise: active.bwPaise, colorPaise: active.colorPaise, duplexDiscountPct: active.duplexDiscountPct, minTxnPaise: active.minTxnPaise, config: active.config };
  const quoteOf = (c: PricingConfig) => calcQuote(c, { pages: Number(pv.pages) || 0, color: pv.color === "color", sided: pv.sided, pagesPerSheet: pv.pps, copies: Number(pv.copies) || 0 });
  const qOld = quoteOf(activeCfg);
  const qNew = next ? quoteOf(next) : null;

  const publish = async () => {
    if (!next) return;
    setBusy(true);
    try {
      const r = await api<Row>("/api/admin/pricing", { method: "POST", body: { bwPaise: next.bwPaise, colorPaise: next.colorPaise, duplexDiscountPct: next.duplexDiscountPct, minTxnPaise: next.minTxnPaise, config: next.config, note: form.note.trim(), confirm: true } });
      toast("success", r.message);
      setConfirmOpen(false);
      reload();
    } catch (e) { toast("error", (e as Error).message); } finally { setBusy(false); }
  };

  const diff: [string, string, string][] = next ? [
    ["B&W per sheet", inr(active.bwPaise), inr(next.bwPaise)],
    ["Colour per sheet", inr(active.colorPaise), inr(next.colorPaise)],
    ["Double-sided discount", `${active.duplexDiscountPct}%`, `${next.duplexDiscountPct}%`],
    ["Minimum transaction", inr(active.minTxnPaise), inr(next.minTxnPaise)],
    ["Pages per sheet", active.config.pagesPerSheet.join(", "), next.config.pagesPerSheet.join(", ")],
    ["Sides offered", sides(active.config), sides(next.config)],
    ["Max copies", String(active.config.maxCopies), String(next.config.maxCopies)],
    ["Max pages per job", String(active.config.maxPages), String(next.config.maxPages)],
  ] : [];
  const changed = diff.filter(([, a, b]) => a !== b);

  return (
    <>
      <div className="grid gap-4 lg:grid-cols-[1.3fr_1fr]">
        <div className="space-y-4">
          <Card title="Per-sheet pricing" subtitle="Billed per physical sheet of paper (9 pages double-sided = 5 sheets)">
            <div className="grid gap-4 sm:grid-cols-2">
              <Field label="B&W price per sheet (rupees)" error={errors.bw}><Input type="number" inputMode="decimal" step="0.25" min="0.01" value={form.bw} disabled={readonly} onChange={(e) => set("bw", e.target.value)} aria-invalid={!!errors.bw} /></Field>
              <Field label="Colour price per sheet (rupees)" error={errors.color}><Input type="number" inputMode="decimal" step="0.25" min="0.01" value={form.color} disabled={readonly} onChange={(e) => set("color", e.target.value)} aria-invalid={!!errors.color} /></Field>
              <Field label="Double-sided discount (%)" hint="Reduces the per-sheet rate when double-sided is chosen" error={errors.duplex}><Input type="number" inputMode="numeric" min="0" max="90" value={form.duplex} disabled={readonly} onChange={(e) => set("duplex", e.target.value)} aria-invalid={!!errors.duplex} /></Field>
              <Field label="Minimum transaction (rupees)" hint="0 means no minimum" error={errors.min}><Input type="number" inputMode="decimal" min="0" step="0.5" value={form.min} disabled={readonly} onChange={(e) => set("min", e.target.value)} aria-invalid={!!errors.min} /></Field>
            </div>
          </Card>
          <Card title="Print options offered to customers">
            <div className="divide-y divide-slate-100">
              <Toggle checked={form.single} disabled={readonly} onChange={(v) => set("single", v)} label="Single-sided printing" />
              <Toggle checked={form.double} disabled={readonly} onChange={(v) => set("double", v)} label="Double-sided printing" />
            </div>
            {errors.single && <p role="alert" className="mt-1 text-xs text-red-700">{errors.single}</p>}
            <p id="pps-label" className="mb-2 mt-3 text-[13px] font-medium text-slate-700">Pages per sheet</p>
            <div className="flex flex-wrap gap-2" role="group" aria-labelledby="pps-label">
              {[1, 2, 4, 6].map((n) => (
                <button key={n} type="button" disabled={readonly} onClick={() => togglePps(n)} aria-pressed={form.pps.includes(n)}
                  className={cx("min-h-10 min-w-16 rounded-md px-4 text-sm font-medium ring-1 ring-inset disabled:opacity-50", FOCUS, form.pps.includes(n) ? "bg-blue-600 text-white ring-blue-600" : "bg-white text-slate-700 ring-slate-300 hover:bg-slate-50")}>{n}-up</button>
              ))}
            </div>
            {errors.pps && <p role="alert" className="mt-1 text-xs text-red-700">{errors.pps}</p>}
            <div className="mt-4 grid gap-4 sm:grid-cols-2">
              <Field label="Maximum copies" error={errors.maxCopies}><Input type="number" inputMode="numeric" min="1" max="500" value={form.maxCopies} disabled={readonly} onChange={(e) => set("maxCopies", e.target.value)} aria-invalid={!!errors.maxCopies} /></Field>
              <Field label="Maximum pages per job" error={errors.maxPages}><Input type="number" inputMode="numeric" min="1" max="2000" value={form.maxPages} disabled={readonly} onChange={(e) => set("maxPages", e.target.value)} aria-invalid={!!errors.maxPages} /></Field>
            </div>
          </Card>
          <Card title="Publish">
            <Field label="Change note" hint="Kept in the version history and the audit log (3 to 200 characters)"><Input value={form.note} disabled={readonly} onChange={(e) => set("note", e.target.value)} maxLength={200} placeholder="For example: colour ink cost increase" /></Field>
            <div className="mt-3 flex flex-col gap-2 sm:flex-row">
              <Button variant="primary" icon="check" disabled={readonly || !dirty || !noteOk || !next} onClick={() => setConfirmOpen(true)}>Review and publish</Button>
              <Button disabled={!dirty && !form.note} onClick={() => setForm(toForm(active))}>Discard changes</Button>
            </div>
            <p className="mt-2 text-xs text-slate-500">
              {readonly ? "Your role can view pricing but not publish changes."
                : !dirty ? "Change a value to enable publishing."
                : !next ? "Fix the highlighted fields to continue."
                : !noteOk ? "Add a change note of at least 3 characters." : "Nothing is published until you confirm on the next screen."}
            </p>
          </Card>
        </div>

        <div className="space-y-4">
          <Card title="Price check" subtitle="Uses the same calculator as the server quote">
            <div className="grid grid-cols-2 gap-3">
              <Field label="Pages"><Input type="number" inputMode="numeric" min="1" value={pv.pages} onChange={(e) => setPv({ ...pv, pages: e.target.value })} /></Field>
              <Field label="Copies"><Input type="number" inputMode="numeric" min="1" value={pv.copies} onChange={(e) => setPv({ ...pv, copies: e.target.value })} /></Field>
              <Field label="Colour"><Select value={pv.color} onChange={(e) => setPv({ ...pv, color: e.target.value as "bw" | "color" })}><option value="bw">B&W</option><option value="color">Colour</option></Select></Field>
              <Field label="Pages per sheet"><Select value={pv.pps} onChange={(e) => setPv({ ...pv, pps: Number(e.target.value) })}>{[1, 2, 4, 6].map((n) => <option key={n} value={n}>{n}</option>)}</Select></Field>
            </div>
            <div className="mt-3"><Segmented label="Sides" value={pv.sided} onChange={(v) => setPv({ ...pv, sided: v })} options={[{ value: "single", label: "Single-sided" }, { value: "double", label: "Double-sided" }]} /></div>
            <div className="mt-4 grid grid-cols-2 gap-3 text-[13px]">
              <div className="rounded-md border border-slate-200 p-3">
                <p className="text-xs text-slate-500">Live price</p>
                {qOld.valid ? <><p className="mt-1 text-xl font-semibold tabular">{inr(qOld.totalPaise)}</p><p className="text-xs text-slate-500">{qOld.sheets} sheets at {inr(qOld.perPagePaise)} per sheet ({qOld.printedPages} pages){qOld.minApplied ? ", minimum applied" : ""}</p></> : <p className="mt-1 text-xs text-slate-600">{qOld.errors.join(". ")}</p>}
              </div>
              <div className={cx("rounded-md border p-3", dirty ? "border-blue-200 bg-blue-50" : "border-slate-200")}>
                <p className="text-xs text-slate-500">{dirty ? "With your changes" : "No changes yet"}</p>
                {!dirty ? <p className="mt-1 text-xs text-slate-500">Edit a value to compare.</p> : !qNew ? <p className="mt-1 text-xs text-slate-600">Fix the form errors to see a price.</p> : qNew.valid ? <>
                  <p className="mt-1 text-xl font-semibold tabular">{inr(qNew.totalPaise)}</p>
                  <p className="text-xs text-slate-500">{qOld.valid ? `${qNew.totalPaise >= qOld.totalPaise ? "Up" : "Down"} ${inr(Math.abs(qNew.totalPaise - qOld.totalPaise))}` : `${qNew.printedPages} pages`}</p>
                </> : <p className="mt-1 text-xs text-slate-600">{qNew.errors.join(". ")}</p>}
              </div>
            </div>
            <p className="mt-3 text-xs text-slate-500">Last 30 days: {data.last30d.jobs} completed jobs averaged {Math.round(data.last30d.avgPages)} pages and {inr(Math.round(data.last30d.avgAmountPaise))}.</p>
          </Card>
          <Notice tone="info" title="How the customer app gets prices">Publishing activates a new version immediately. The customer app and backend read the active price card from <code className="break-all">/api/public/pricing</code>, so quotes and payment amounts follow what you publish here.</Notice>
        </div>
      </div>

      <Card title="Version history" subtitle={`Latest ${data.history.length} versions`} padded={false}>
        <ul className="divide-y divide-slate-100">
          {data.history.map((h: Row) => (
            <li key={h.id} className="flex flex-col gap-1 px-4 py-3 text-[13px] sm:flex-row sm:items-center sm:justify-between">
              <div className="min-w-0">
                <p className="font-medium text-slate-900">v{h.id} {h.active && <Badge tone="good" className="ml-1">Live</Badge>}</p>
                <p className="text-slate-600">B&W {inr(h.bwPaise)}, colour {inr(h.colorPaise)}, double-sided discount {h.duplexDiscountPct}%, minimum {inr(h.minTxnPaise)}</p>
                {h.note && <p className="text-xs text-slate-500">{h.note}</p>}
              </div>
              <p className="shrink-0 text-xs text-slate-500">{h.publishedBy}, {dateTime(h.createdAt)}</p>
            </li>
          ))}
        </ul>
      </Card>

      <Modal open={confirmOpen} onClose={() => !busy && setConfirmOpen(false)} title="Publish these pricing changes?" size="md"
        footer={<><Button disabled={busy} onClick={() => setConfirmOpen(false)}>Back</Button><Button variant="primary" loading={busy} onClick={publish}>Publish now</Button></>}>
        <Notice tone="warn" title="This affects every customer immediately">New jobs and payment amounts use this pricing as soon as it is published. Jobs already paid keep the price they were quoted.</Notice>
        <p className="mb-1 mt-4 text-xs font-medium text-slate-500">{changed.length} {changed.length === 1 ? "setting changes" : "settings change"}. Before, then after:</p>
        <ul className="divide-y divide-slate-100 rounded-lg border border-slate-200 text-[13px]">
          {diff.map(([k, a, b]) => (
            <li key={k} className={cx("flex items-center justify-between gap-3 px-3 py-2.5", a !== b && "bg-amber-50")}>
              <span className="text-slate-600">{k}</span>
              <span className="text-right">
                {a === b ? <span className="text-slate-900">{b} <span className="text-xs text-slate-400">(unchanged)</span></span> : <><span className="text-slate-500 line-through">{a}</span> <Icon name="chevronRight" className="inline h-3 w-3" /><span className="sr-only"> changed to </span> <b className="text-slate-900">{b}</b></>}
              </span>
            </li>
          ))}
        </ul>
        <p className="mt-3 text-xs text-slate-600">Change note: {form.note.trim()}</p>
      </Modal>
    </>
  );
}
