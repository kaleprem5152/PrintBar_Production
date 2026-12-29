"use client";

import { useState } from "react";
import { api, useApi, useCan } from "@/lib/client";
import { dateTime, inr } from "@/lib/format";
import { calcQuote, type PricingConfig } from "@/lib/quote";
import type { Row } from "../domain";
import { Badge, Button, Card, ErrorState, Field, FOCUS, Input, Modal, Notice, PageHeader, Segmented, Select, Skeleton, StaleBanner, Toggle, UpdatedAt, cx, useUi } from "../ui";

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
  const bw = rupeesToPaise(f.bw, "bw", 1, 100000, "Black & white price");
  const color = rupeesToPaise(f.color, "color", 1, 100000, "Colour price");
  const min = rupeesToPaise(f.min, "min", 0, 1000000, "Smallest bill");
  const duplex = whole(f.duplex, "duplex", 0, 90, "Discount");
  const maxCopies = whole(f.maxCopies, "maxCopies", 1, 500, "Maximum copies");
  const maxPages = whole(f.maxPages, "maxPages", 1, 2000, "Maximum pages");
  if (!f.pps.length) e.pps = "Choose at least one";
  if (!f.single && !f.double) e.single = "Keep at least one of these on";
  if (Object.keys(e).length) return { errors: e, cfg: null };
  return { errors: e, cfg: { bwPaise: bw, colorPaise: color, duplexDiscountPct: duplex, minTxnPaise: min, config: { pagesPerSheet: f.pps, maxCopies, maxPages, singleSided: f.single, doubleSided: f.double } } };
}
const sides = (c: { singleSided: boolean; doubleSided: boolean }) => [c.singleSided && "one side", c.doubleSided && "both sides"].filter(Boolean).join(" and ");

export default function Pricing() {
  const { data, error, loading, refreshing, updatedAt, reload } = useApi<Row>("/api/admin/pricing");
  if (error && !data) return <div className="space-y-4"><PageHeader title="Prices" /><Card><ErrorState error={error} retry={reload} /></Card></div>;
  if (loading || !data) return <div className="space-y-3" aria-busy="true"><Skeleton className="h-10 w-1/3" /><Skeleton className="h-96" /></div>;
  // Keyed by version so a successful publish remounts the editor with the new live values.
  return (
    <div className="space-y-6">
      <PageHeader title="Prices"
        subtitle={<>What customers pay to print. Last changed {dateTime(data.active.createdAt)}.</>}
        actions={<UpdatedAt updatedAt={updatedAt} refreshing={refreshing} onRefresh={reload} failed={!!error} />} />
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
    ["Black & white, one sheet", inr(active.bwPaise), inr(next.bwPaise)],
    ["Colour, one sheet", inr(active.colorPaise), inr(next.colorPaise)],
    ["Both sides discount", `${active.duplexDiscountPct}%`, `${next.duplexDiscountPct}%`],
    ["Smallest bill", inr(active.minTxnPaise), inr(next.minTxnPaise)],
    ["Pages on one side", active.config.pagesPerSheet.join(", "), next.config.pagesPerSheet.join(", ")],
    ["Sides customers can choose", sides(active.config), sides(next.config)],
    ["Most copies in one order", String(active.config.maxCopies), String(next.config.maxCopies)],
    ["Most pages in one order", String(active.config.maxPages), String(next.config.maxPages)],
  ] : [];
  const changed = diff.filter(([, a, b]) => a !== b);

  const num = (k: "bw" | "color" | "duplex" | "min" | "maxCopies" | "maxPages", mode: "decimal" | "numeric" = "numeric", big = false) => (
    <Input type="number" inputMode={mode} min="0" step={mode === "decimal" ? "0.25" : "1"} value={form[k]} disabled={readonly} onChange={(e) => set(k, e.target.value)} aria-invalid={!!errors[k]} className={big ? "h-16 text-[26px] font-semibold" : undefined} />
  );

  return (
    <>
      <div className="grid gap-5 lg:grid-cols-[1.25fr_1fr] lg:items-start">
        <div className="space-y-5">
          <Card title="Price for one sheet of paper">
            <div className="grid gap-5 sm:grid-cols-2">
              <Field label="Black & white (₹)" error={errors.bw}>{num("bw", "decimal", true)}</Field>
              <Field label="Colour (₹)" error={errors.color}>{num("color", "decimal", true)}</Field>
            </div>
            <p className="mt-4 text-[14.5px] text-mute">Customers pay for each sheet used. 9 pages printed on both sides use 5 sheets.</p>
          </Card>
          <Card title="Discount and smallest bill">
            <div className="grid gap-5 sm:grid-cols-2">
              <Field label="Discount for printing on both sides (%)" hint="Write 0 for no discount" error={errors.duplex}>{num("duplex")}</Field>
              <Field label="Smallest bill (₹)" hint="Write 0 for no limit" error={errors.min}>{num("min", "decimal")}</Field>
            </div>
          </Card>
          <Card title="What customers can choose">
            <div className="divide-y divide-line/70">
              <Toggle checked={form.single} disabled={readonly} onChange={(v) => set("single", v)} label="Print on one side" />
              <Toggle checked={form.double} disabled={readonly} onChange={(v) => set("double", v)} label="Print on both sides" />
            </div>
            {errors.single && <p role="alert" className="mt-1 text-[14px] text-bad">{errors.single}</p>}
            <p id="pps-label" className="mb-2 mt-4 text-[15px] font-medium text-ink">Pages on one side of a sheet</p>
            <div className="flex flex-wrap gap-2" role="group" aria-labelledby="pps-label">
              {[1, 2, 4, 6].map((n) => (
                <button key={n} type="button" disabled={readonly} onClick={() => togglePps(n)} aria-pressed={form.pps.includes(n)}
                  className={cx("min-h-12 min-w-16 rounded-full border px-5 text-[16px] font-semibold tabular disabled:opacity-50", FOCUS, form.pps.includes(n) ? "border-ink bg-ink text-white" : "border-line bg-white text-ink hover:border-ink/35")}>{n}</button>
              ))}
            </div>
            {errors.pps && <p role="alert" className="mt-1 text-[14px] text-bad">{errors.pps}</p>}
            <div className="mt-5 grid gap-5 sm:grid-cols-2">
              <Field label="Most copies in one order" error={errors.maxCopies}>{num("maxCopies")}</Field>
              <Field label="Most pages in one order" error={errors.maxPages}>{num("maxPages")}</Field>
            </div>
          </Card>
          {readonly ? <Notice tone="neutral">Your account can see prices but cannot change them.</Notice> : dirty && (
            <Card title="Save your changes">
              <Field label="Why are you changing it?" hint="A few words for your own record"><Input value={form.note} onChange={(e) => set("note", e.target.value)} maxLength={200} placeholder="For example: ink costs more now" /></Field>
              <div className="mt-4 flex flex-wrap gap-2">
                <Button variant="primary" disabled={!noteOk || !next} onClick={() => setConfirmOpen(true)}>Check and save</Button>
                <Button onClick={() => setForm(toForm(active))}>Undo changes</Button>
              </div>
              {(!next || !noteOk) && <p className="mt-3 text-[14.5px] text-mute">{!next ? "Correct the boxes marked in red first." : "Write why you are changing it to continue."}</p>}
            </Card>
          )}
        </div>

        <Card title="Try a price" subtitle="See what a customer will pay.">
          <div className="grid grid-cols-2 gap-4">
            <Field label="Pages"><Input type="number" inputMode="numeric" min="1" value={pv.pages} onChange={(e) => setPv({ ...pv, pages: e.target.value })} /></Field>
            <Field label="Copies"><Input type="number" inputMode="numeric" min="1" value={pv.copies} onChange={(e) => setPv({ ...pv, copies: e.target.value })} /></Field>
            <Field label="Print in"><Select value={pv.color} onChange={(e) => setPv({ ...pv, color: e.target.value as "bw" | "color" })}><option value="bw">Black & white</option><option value="color">Colour</option></Select></Field>
            <Field label="Pages on a side"><Select value={pv.pps} onChange={(e) => setPv({ ...pv, pps: Number(e.target.value) })}>{[1, 2, 4, 6].map((n) => <option key={n} value={n}>{n}</option>)}</Select></Field>
          </div>
          <div className="mt-4"><Segmented label="Sides" value={pv.sided} onChange={(v) => setPv({ ...pv, sided: v })} options={[{ value: "single", label: "One side" }, { value: "double", label: "Both sides" }]} /></div>
          <div className="mt-6 border-t border-line/70 pt-5">
            <p className="text-[15px] text-mute">Customer pays</p>
            {qOld.valid ? <><p className="mt-1 text-[44px] font-semibold leading-none tracking-tight tabular">{inr(qOld.totalPaise)}</p><p className="mt-2 text-[15px] text-mute">{qOld.sheets} {qOld.sheets === 1 ? "sheet" : "sheets"} at {inr(qOld.perPagePaise)} each{qOld.minApplied ? ", raised to your smallest bill" : ""}</p></> : <p className="mt-1 text-[15px] text-ink/70">{qOld.errors.join(". ")}</p>}
            {dirty && qNew && (
              <p className="mt-4 text-[16px] text-ink">{qNew.valid ? <>After your change: <b className="font-semibold text-signal-strong">{inr(qNew.totalPaise)}</b></> : qNew.errors.join(". ")}</p>
            )}
          </div>
        </Card>
      </div>

      <Card title="Old prices" subtitle="Every price you have used, newest first." padded={false}>
        <ul className="divide-y divide-line/70">
          {data.history.map((h: Row) => (
            <li key={h.id} className="flex flex-col gap-1 px-5 py-4 text-[15.5px] sm:flex-row sm:items-center sm:justify-between md:px-6">
              <div className="min-w-0">
                <p className="font-semibold text-ink">Black & white {inr(h.bwPaise)}, colour {inr(h.colorPaise)}{h.active && <Badge tone="good" status className="ml-3">In use now</Badge>}</p>
                {h.note && <p className="text-[14.5px] text-mute">{h.note}</p>}
              </div>
              <p className="shrink-0 text-[14.5px] text-mute">{h.publishedBy}, {dateTime(h.createdAt)}</p>
            </li>
          ))}
        </ul>
      </Card>

      <Modal open={confirmOpen} onClose={() => !busy && setConfirmOpen(false)} title="Save these changes?" size="md"
        footer={<><Button disabled={busy} onClick={() => setConfirmOpen(false)}>Go back</Button><Button variant="primary" loading={busy} onClick={publish}>Save new prices</Button></>}>
        <p className="text-[15.5px] text-ink/75">New orders use these from now on. Orders already paid do not change.</p>
        <ul className="mt-4 divide-y divide-line/70 border-y border-line/70 text-[15.5px]">
          {changed.map(([k, a, b]) => (
            <li key={k} className="flex items-center justify-between gap-3 py-3.5">
              <span className="text-ink/75">{k}</span>
              <span className="text-right"><span className="text-mute line-through">{a}</span><span className="sr-only"> changes to </span> <b className="ml-2 text-[17px] font-semibold text-ink">{b}</b></span>
            </li>
          ))}
        </ul>
      </Modal>
    </>
  );
}
