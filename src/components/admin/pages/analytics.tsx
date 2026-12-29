"use client";

import Link from "next/link";
import { useState } from "react";
import { qs, useApi, useCan } from "@/lib/client";
import { dateOnly, inr, num, pct } from "@/lib/format";
import { Legend, SERIES, ShareBar, TrendChart } from "../charts";
import type { Row } from "../domain";
import { Button, Card, cx, EmptyState, ErrorState, FOCUS, Icon, Notice, PageHeader, presetRange, RangePicker, Segmented, Skeleton, Stat, StaleBanner, UpdatedAt, type Range } from "../ui";

const rupees = (n: number) => "₹" + Math.round(n).toLocaleString("en-IN");
const axisRupees = (n: number) => "₹" + (n >= 1000 ? Math.round(n / 100) / 10 + "k" : String(Math.round(n)));
const shortDate = (s: string) => new Date(s + "T00:00:00+05:30").toLocaleDateString("en-IN", { day: "2-digit", month: "short", timeZone: "Asia/Kolkata" });
type Gran = "auto" | "day" | "week" | "month";

export default function Analytics() {
  const can = useCan();
  const [range, setRange] = useState<Range>(presetRange("30d"));
  const [g, setG] = useState<Gran>("auto");
  const { data, error, loading, refreshing, updatedAt, reload } = useApi<Row>(`/api/admin/analytics${qs({ from: range.from, to: range.to, g: g === "auto" ? "" : g })}`, { interval: 60000 });

  // Real names for the printers and kiosks; the report itself carries only their codes.
  const pr = useApi<Row>(can("printers.view") ? "/api/admin/printers" : null);
  const names: Record<string, string> = Object.fromEntries([...(pr.data?.printers ?? []), ...(pr.data?.kiosks ?? [])].map((x: Row) => [x.id, x.name]));

  const s = data?.summary;
  const series: Row[] = data?.series ?? [];
  const gran: string = data?.range?.granularity ?? "day";
  const label = (b: string) => (gran === "month" ? new Date(b + "T00:00:00+05:30").toLocaleDateString("en-IN", { month: "short", year: "2-digit", timeZone: "Asia/Kolkata" }) : gran === "week" ? shortDate(b) : shortDate(b));
  const labels = series.map((r) => label(r.bucket));
  const col = (k: string, div = 1) => series.map((r) => (r[k] as number) / div);
  const printers: Row[] = data?.printers ?? [];
  const uptime = Object.entries((data?.uptime ?? {}) as Record<string, number | null>);
  const split = s ? s.bwRevenuePaise + s.colorRevenuePaise : 0;

  // Each line is a distinct measure computed by the API; "total" rows are subtotals, never added again.
  const pl: { label: string; value: number; kind: "plus" | "minus" | "total"; hint: string }[] = s ? [
    { label: "Customers paid", value: s.grossRevenuePaise, kind: "plus", hint: `${num(s.completed)} orders printed` },
    { label: "Money you returned", value: s.refundsPaise, kind: "minus", hint: "Refunds to customers" },
    { label: "Cashfree fee", value: s.gatewayFeesPaise, kind: "minus", hint: "For handling the payments" },
    { label: "Paper and ink you bought", value: s.consumablesPaise, kind: "minus", hint: "From the purchases you saved in Paper and ink" },
    { label: "Rent, electricity and other fixed costs", value: s.fixedCostsPaise, kind: "minus", hint: s.fixedCostsConfigured ? "Monthly amount from Settings, for these days" : "Not entered yet" },
    { label: s.netProfitPaise < 0 ? "Loss" : "You keep", value: s.netProfitPaise, kind: "total", hint: "What is left after all of the above" },
  ] : [];
  const costs = s ? s.gatewayFeesPaise + s.consumablesPaise + s.fixedCostsPaise : 0;

  return (
    <div className="space-y-6">
      <div className="hidden print:block"><h1 className="text-xl font-bold">PrintBar business report</h1><p className="text-[16px] text-ink/70">{dateOnly(range.from)} to {dateOnly(range.to)}</p></div>
      <div className="space-y-5 print:hidden">
        <PageHeader title="Reports" subtitle="How much came in, how much it cost and what you keep."
          actions={<UpdatedAt updatedAt={updatedAt} refreshing={refreshing} onRefresh={reload} failed={!!error} />} />
        <RangePicker value={range} onChange={setRange} />
      </div>

      <StaleBanner error={data ? error : null} updatedAt={updatedAt} retry={reload} />
      {error && !data ? <Card><ErrorState error={error} retry={reload} /></Card> : loading && !data ? (
        <div className="grid gap-3 md:grid-cols-3 md:gap-5" aria-busy="true">{Array.from({ length: 3 }).map((_, i) => <Skeleton key={i} className="h-32 rounded-[22px]" />)}</div>
      ) : s && (
        <>
          <div className="grid gap-3 md:grid-cols-3 md:gap-5">
            <Stat label="Money received" value={inr(s.netRevenuePaise)} note={s.refundsPaise > 0 ? `After returning ${inr(s.refundsPaise)}` : "Nothing was returned"} />
            <Stat label="Costs" value={inr(costs)} note={`Cashfree fee, paper and ink${s.fixedCostsConfigured ? ", rent and electricity" : ""}`} />
            <Stat label={s.netProfitPaise < 0 ? "Loss" : "You keep"} value={inr(Math.abs(s.netProfitPaise))} tone={s.netProfitPaise < 0 ? "bad" : "neutral"} note={s.fixedCostsConfigured ? "Your profit" : "Rent and electricity are not taken off yet"} />
          </div>
          {!s.fixedCostsConfigured && <Notice tone="warn" title="Add your rent and electricity">Without them the profit looks higher than it is. {can("settings.manage") ? <Link href="/admin/settings?tab=operations" className="font-semibold text-ink underline underline-offset-2">Add them in Settings</Link> : "Ask an admin to add them in Settings."}</Notice>}

          <div className="grid gap-5 lg:grid-cols-2">
            <Card title="Where the money went">
              <table className="w-full text-[15.5px]">
                <caption className="sr-only">Money in, costs and what is left</caption>
                <thead className="sr-only"><tr><th scope="col">Line</th><th scope="col">Amount</th></tr></thead>
                <tbody className="divide-y divide-line/70">
                  {pl.map((r) => (
                    <tr key={r.label}>
                      <th scope="row" className="py-3.5 pr-3 text-left font-normal">
                        <span className={r.kind === "total" ? "text-[19px] font-semibold text-ink" : "font-medium text-ink"}>{r.label}</span>
                        <span className="block text-[14px] text-mute">{r.hint}</span>
                      </th>
                      <td className={`whitespace-nowrap py-3.5 text-right font-semibold tabular ${r.kind === "total" ? "text-[24px]" : ""} ${r.kind === "total" && r.value < 0 ? "text-bad" : "text-ink"}`}>
                        {r.kind === "minus" && r.value > 0 ? "− " : ""}{inr(Math.abs(r.value))}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </Card>
            <Card title={`Money from customers ${gran === "day" ? "each day" : gran === "week" ? "each week" : "each month"}`} action={<Segmented<Gran> label="Show by" value={g} onChange={setG} options={[{ value: "auto", label: "Auto" }, { value: "day", label: "Day" }, { value: "week", label: "Week" }, { value: "month", label: "Month" }]} />}>
              {series.length === 0 ? <EmptyState icon="analytics" title="No orders on these days" /> : (
                <TrendChart title="Money from customers" height={300} labels={labels} series={[{ name: "Paid", color: SERIES.ink, values: col("revenuePaise", 100) }]} fmt={rupees} axisFmt={axisRupees} />
              )}
            </Card>
            <Card title="Pages printed" subtitle={`${num(s.pages)} pages: ${num(s.bwPages)} black & white, ${num(s.colorPages)} colour`}>
              {series.length === 0 ? <EmptyState icon="printer" title="No pages on these days" /> : (
                <>
                  <TrendChart title="Pages printed" labels={labels} fmt={num} series={[{ name: "Black & white", color: SERIES.ink, values: col("bwPages") }, { name: "Colour", color: SERIES.signal, values: col("colorPages") }]} />
                  <Legend items={[{ name: "Black & white", color: SERIES.ink }, { name: "Colour", color: SERIES.signal }]} />
                </>
              )}
            </Card>
            <Card title="Which prints earn more">
              {split === 0 ? <EmptyState icon="rupee" title="No money on these days" /> : (
                <ul className="space-y-6">
                  <ShareBar label="Black & white" pct={(100 * s.bwRevenuePaise) / split} text={`${inr(s.bwRevenuePaise)}, ${pct(s.bwRevenuePaise, split)}`} />
                  <ShareBar label="Colour" tone="signal" pct={(100 * s.colorRevenuePaise) / split} text={`${inr(s.colorRevenuePaise)}, ${pct(s.colorRevenuePaise, split)}`} />
                </ul>
              )}
              <p className="mt-6 border-t border-line/70 pt-4 text-[15px] text-ink/70">One page costs you about <b className="font-semibold text-ink">{s.costPerPagePaise == null ? "not known yet" : "₹" + (s.costPerPagePaise / 100).toFixed(2)}</b> in paper, ink and Cashfree fee. This is an estimate from what you bought.</p>
            </Card>
            <Card title="Work done by each printer">
              {printers.length === 0 ? <EmptyState icon="printer" title="No printing on these days" /> : (
                <ul className="space-y-6">
                  {printers.map((p) => <ShareBar key={p.printerId} label={names[p.printerId] ?? p.printerId} pct={p.sharePct} text={`${num(p.pages)} pages`} note={`${num(p.jobs)} orders, ${num(p.failed)} not printed or returned`} />)}
                </ul>
              )}
            </Card>
            <Card title="Time the kiosk was connected">
              {uptime.length === 0 ? <EmptyState icon="kiosk" title="No kiosk yet" /> : (
                <ul className="space-y-6">
                  {uptime.map(([id, v]) => v == null
                    ? <li key={id} className="flex items-center justify-between gap-3 text-[15px]"><span className="font-medium text-ink">{names[id] ?? id}</span><span className="text-mute">Not known yet</span></li>
                    : <ShareBar key={id} label={names[id] ?? id} pct={v} text={`${v.toFixed(1)}%`} tone={v < 95 ? "warn" : "good"} />)}
                </ul>
              )}
            </Card>
          </div>

          {can("reports.export") && (
            <Card title="Download" subtitle="For your accountant. Excel opens these files. Each holds up to the latest 20,000 rows." className="print:hidden">
              <div className="flex flex-wrap gap-2">
                {([["jobs", "Orders"], ["payments", "Payments"], ["refunds", "Money returned"]] as const).map(([t, l]) => (
                  <a key={t} href={`/api/admin/reports/export${qs({ type: t, from: range.from, to: range.to })}`} download
                    className={cx("inline-flex min-h-11 items-center gap-2 rounded-full border border-ink/15 bg-white px-4 text-[14.5px] font-semibold text-ink hover:border-ink/35", FOCUS)}>
                    <Icon name="download" className="h-4 w-4" />{l}
                  </a>
                ))}
                <Button size="sm" icon="file" onClick={() => window.print()}>Save this page as PDF</Button>
              </div>
            </Card>
          )}
        </>
      )}
    </div>
  );
}
