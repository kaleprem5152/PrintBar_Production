"use client";

import { useState } from "react";
import { qs, useApi, useCan } from "@/lib/client";
import { dateOnly, inr, num, pct } from "@/lib/format";
import { Legend, SERIES, ShareBar, TrendChart } from "../charts";
import type { Row } from "../domain";
import { Badge, Button, Card, EmptyState, ErrorState, Icon, KindTag, Notice, PageHeader, presetRange, RangePicker, Segmented, Skeleton, Stat, StaleBanner, UpdatedAt, type Range } from "../ui";

const UNAVAILABLE = <span className="text-slate-400">Unavailable</span>;
const rupees = (n: number) => "₹" + Math.round(n).toLocaleString("en-IN");
const axisRupees = (n: number) => (n >= 1000 ? Math.round(n / 100) / 10 + "k" : String(Math.round(n)));
const shortDate = (s: string) => new Date(s + "T00:00:00+05:30").toLocaleDateString("en-IN", { day: "2-digit", month: "short", timeZone: "Asia/Kolkata" });
type Gran = "auto" | "day" | "week" | "month";

export default function Analytics() {
  const can = useCan();
  const [range, setRange] = useState<Range>(presetRange("30d"));
  const [g, setG] = useState<Gran>("auto");
  const { data, error, loading, refreshing, updatedAt, reload } = useApi<Row>(`/api/admin/analytics${qs({ from: range.from, to: range.to, g: g === "auto" ? "" : g })}`, { interval: 60000 });

  const s = data?.summary;
  const series: Row[] = data?.series ?? [];
  const gran: string = data?.range?.granularity ?? "day";
  const label = (b: string) => (gran === "month" ? new Date(b + "T00:00:00+05:30").toLocaleDateString("en-IN", { month: "short", year: "2-digit", timeZone: "Asia/Kolkata" }) : gran === "week" ? "Wk " + shortDate(b) : shortDate(b));
  const labels = series.map((r) => label(r.bucket));
  const col = (k: string, div = 1) => series.map((r) => (r[k] as number) / div);
  const printers: Row[] = data?.printers ?? [];
  const uptime = Object.entries((data?.uptime ?? {}) as Record<string, number | null>);
  const split = s ? s.bwRevenuePaise + s.colorRevenuePaise : 0;

  // Each line is a distinct measure computed by the API; "total" rows are subtotals, never added again.
  const pl: { label: string; value: number; kind: "plus" | "minus" | "total"; hint: string }[] = s ? [
    { label: "Gross revenue", value: s.grossRevenuePaise, kind: "plus", hint: "Successful customer payments" },
    { label: "Refunds", value: -s.refundsPaise, kind: "minus", hint: "Refunds requested, processing or confirmed" },
    { label: "Net revenue", value: s.netRevenuePaise, kind: "total", hint: "Gross revenue minus refunds" },
    { label: "Payment gateway fees", value: -s.gatewayFeesPaise, kind: "minus", hint: "Recorded fees on successful payments" },
    { label: "Consumables purchased", value: -s.consumablesPaise, kind: "minus", hint: "Purchase movements logged in Inventory during the period (cash view, not usage)" },
    { label: "Operating contribution", value: s.contributionPaise, kind: "total", hint: "Net revenue minus gateway fees and consumables" },
    { label: `Fixed costs${s.fixedCostsConfigured ? "" : " (not configured)"}`, value: -s.fixedCostsPaise, kind: "minus", hint: "Monthly fixed costs from Settings, prorated by days in the period" },
    { label: "Net profit", value: s.netProfitPaise, kind: "total", hint: "Contribution minus fixed costs" },
  ] : [];

  return (
    <div className="space-y-4">
      <div className="hidden print:block"><h1 className="text-xl font-bold">PrintBar financial and operations report</h1><p className="text-sm text-slate-600">{dateOnly(range.from)} to {dateOnly(range.to)}</p></div>
      <div className="space-y-4 print:hidden">
        <PageHeader title="Analytics and reports" subtitle="Aggregates computed by the server from payments, refunds, print jobs and inventory purchases."
          actions={<UpdatedAt updatedAt={updatedAt} refreshing={refreshing} onRefresh={reload} failed={!!error} />} />
        <div className="flex flex-col gap-3 md:flex-row md:items-center md:justify-between">
          <RangePicker value={range} onChange={setRange} />
          <Segmented<Gran> label="Chart interval" value={g} onChange={setG} options={[{ value: "auto", label: "Auto" }, { value: "day", label: "Daily" }, { value: "week", label: "Weekly" }, { value: "month", label: "Monthly" }]} />
        </div>
        {can("reports.export") && (
          <div className="flex flex-wrap gap-2">
            {(["jobs", "payments", "refunds"] as const).map((t) => (
              <a key={t} href={`/api/admin/reports/export${qs({ type: t, from: range.from, to: range.to })}`} download
                className="inline-flex min-h-9 items-center gap-2 rounded-md bg-white px-3 text-[13px] font-medium text-slate-800 ring-1 ring-inset ring-slate-300 hover:bg-slate-50 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-600">
                <Icon name="download" className="h-4 w-4" />CSV: {t}
              </a>
            ))}
            <Button size="sm" icon="file" onClick={() => window.print()}>Print or save as PDF</Button>
            <span className="self-center text-xs text-slate-500">CSV exports hold at most the latest 20,000 rows of the selected period.</span>
          </div>
        )}
      </div>

      <StaleBanner error={data ? error : null} updatedAt={updatedAt} retry={reload} />
      {error && !data ? <Card><ErrorState error={error} retry={reload} /></Card> : loading && !data ? (
        <div className="grid grid-cols-2 gap-3 lg:grid-cols-4" aria-busy="true">{Array.from({ length: 8 }).map((_, i) => <Skeleton key={i} className="h-24" />)}</div>
      ) : s && (
        <>
          <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
            <Stat label="Gross revenue" kind={<KindTag kind="historical" text="period" />} value={inr(s.grossRevenuePaise)} note={`${num(s.completed)} completed jobs`} />
            <Stat label="Net revenue" kind={<KindTag kind="historical" text="period" />} value={inr(s.netRevenuePaise)} note={`after ${inr(s.refundsPaise)} refunds`} />
            <Stat label="Operating contribution" kind={<KindTag kind="historical" text="period" />} value={inr(s.contributionPaise)} note={s.netRevenuePaise > 0 ? `${pct(s.contributionPaise, s.netRevenuePaise)} of net revenue` : "No net revenue"} />
            <Stat label="Net profit" kind={<KindTag kind={s.fixedCostsConfigured ? "historical" : "partial"} text={s.fixedCostsConfigured ? "period" : "no fixed costs"} />} value={inr(s.netProfitPaise)} tone={s.netProfitPaise < 0 ? "bad" : "neutral"} note={s.fixedCostsConfigured ? "After fixed costs" : "Fixed costs not set"} />
            <Stat label="Pages printed" kind={<KindTag kind="historical" text="period" />} value={num(s.pages)} note={`${num(s.bwPages)} B&W, ${num(s.colorPages)} colour`} />
            <Stat label="Cost per page" kind={<KindTag kind="estimate" />} value={s.costPerPagePaise == null ? UNAVAILABLE : "₹" + (s.costPerPagePaise / 100).toFixed(2)} note="Consumables purchased plus gateway fees, divided by pages" />
            <Stat label="Gateway fees" kind={<KindTag kind="historical" text="period" />} value={inr(s.gatewayFeesPaise)} note={s.grossRevenuePaise > 0 ? `${pct(s.gatewayFeesPaise, s.grossRevenuePaise, 1)} of gross` : "No revenue"} />
            <Stat label="Machine uptime" kind={<KindTag kind="estimate" title="Derived from gaps between recorded heartbeats" />} value={s.uptimePct == null ? UNAVAILABLE : s.uptimePct.toFixed(2) + "%"} note="All kiosks, from heartbeat gaps" />
          </div>

          {!s.fixedCostsConfigured && <Notice tone="warn" title="Net profit equals contribution">No monthly fixed costs are configured, so rent, power and connectivity are not deducted. Set them in Settings under Operations, Finance.</Notice>}

          <div className="grid gap-4 lg:grid-cols-[1.1fr_1fr]">
            <Card title="Profit and loss" subtitle="Revenue, costs, contribution and net profit are separate measures">
              <table className="w-full text-[13px]">
                <caption className="sr-only">Profit and loss for the selected period</caption>
                <thead className="sr-only"><tr><th scope="col">Line</th><th scope="col">Amount</th></tr></thead>
                <tbody className="divide-y divide-slate-100">
                  {pl.map((r) => (
                    <tr key={r.label} className={r.kind === "total" ? "bg-slate-50" : ""}>
                      <th scope="row" className="px-2 py-2.5 text-left font-normal">
                        <span className={r.kind === "total" ? "font-semibold text-slate-900" : "text-slate-700"}>{r.kind === "minus" ? "Less: " : ""}{r.label}</span>
                        <span className="block text-xs text-slate-500">{r.hint}</span>
                      </th>
                      <td className={`px-2 py-2.5 text-right tabular ${r.kind === "total" ? "font-semibold" : ""} ${r.kind === "total" && r.value < 0 ? "text-red-700" : "text-slate-900"}`}>
                        {inr(Math.abs(r.value))}{r.kind === "total" && r.value < 0 ? " loss" : ""}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </Card>
            <Card title="Revenue by print type" subtitle="Successful payments, joined to the job's colour mode">
              {split === 0 ? <EmptyState icon="rupee" title="No revenue in this period" /> : (
                <ul className="space-y-4">
                  <ShareBar label="B&W revenue" pct={(100 * s.bwRevenuePaise) / split} text={`${inr(s.bwRevenuePaise)} (${pct(s.bwRevenuePaise, split)})`} />
                  <ShareBar label="Colour revenue" pct={(100 * s.colorRevenuePaise) / split} text={`${inr(s.colorRevenuePaise)} (${pct(s.colorRevenuePaise, split)})`} />
                </ul>
              )}
            </Card>
          </div>

          {series.length === 0 ? <Card><EmptyState icon="analytics" title="No activity in this period" hint="Payments, refunds, jobs and purchases will chart here once recorded." /></Card> : (
            <div className="grid gap-4 lg:grid-cols-2">
              <Card title={`${gran === "day" ? "Daily" : gran === "week" ? "Weekly" : "Monthly"} revenue`} subtitle="Successful payments">
                <TrendChart title="Revenue" labels={labels} series={[{ name: "Revenue", color: SERIES.green, values: col("revenuePaise", 100) }]} fmt={rupees} axisFmt={axisRupees} />
              </Card>
              <Card title="Revenue, refunds and costs" subtitle="Gateway fees and consumables purchased">
                <TrendChart type="line" title="Revenue, refunds, gateway fees and consumables" labels={labels} fmt={rupees} axisFmt={axisRupees}
                  series={[{ name: "Revenue", color: SERIES.green, values: col("revenuePaise", 100) }, { name: "Refunds", color: SERIES.red, values: col("refundsPaise", 100) }, { name: "Gateway fees", color: SERIES.amber, values: col("feesPaise", 100) }, { name: "Consumables", color: SERIES.violet, values: col("consumablesPaise", 100) }]} />
                <Legend items={[{ name: "Revenue", color: SERIES.green }, { name: "Refunds", color: SERIES.red }, { name: "Gateway fees", color: SERIES.amber }, { name: "Consumables", color: SERIES.violet }]} />
              </Card>
              <Card title="Printing volume" subtitle="Pages printed, B&W and colour">
                <TrendChart title="Pages printed" labels={labels} fmt={num} series={[{ name: "B&W", color: SERIES.slate, values: col("bwPages") }, { name: "Colour", color: SERIES.blue, values: col("colorPages") }]} />
                <Legend items={[{ name: "B&W", color: SERIES.slate }, { name: "Colour", color: SERIES.blue }]} />
              </Card>
              <Card title="Payment outcomes" subtitle="Successful and failed payments (pending are not charted)">
                <TrendChart title="Payments paid and failed" labels={labels} fmt={num} series={[{ name: "Paid", color: SERIES.green, values: col("paymentsOk") }, { name: "Failed", color: SERIES.red, values: col("paymentsFailed") }]} />
                <Legend items={[{ name: "Paid", color: SERIES.green }, { name: "Failed", color: SERIES.red }]} />
              </Card>
            </div>
          )}

          <div className="grid gap-4 lg:grid-cols-2">
            <Card title="Printer utilisation" subtitle="Share of pages printed in the period">
              {printers.length === 0 ? <EmptyState icon="printer" title="No printing in this period" /> : (
                <ul className="space-y-4">
                  {printers.map((p) => <ShareBar key={p.printerId} label={p.printerId} pct={p.sharePct} text={`${num(p.pages)} pages, ${num(p.jobs)} jobs`} note={`${p.jobs ? pct(p.failed, p.jobs) : "0%"} of jobs failed or were refunded`} tone={p.jobs && p.failed / p.jobs > 0.1 ? "warn" : "blue"} />)}
                </ul>
              )}
            </Card>
            <Card title="Machine uptime by kiosk" subtitle="Derived from gaps between recorded heartbeats">
              {uptime.length === 0 ? <EmptyState icon="kiosk" title="No kiosks reported" /> : (
                <ul className="space-y-4">
                  {uptime.map(([id, v]) => v == null
                    ? <li key={id} className="flex items-center justify-between text-xs"><span className="font-medium text-slate-700">{id}</span><Badge>No data</Badge></li>
                    : <ShareBar key={id} label={id} pct={v} text={`${v.toFixed(2)}%`} tone={v < 95 ? "warn" : "good"} />)}
                </ul>
              )}
            </Card>
          </div>
        </>
      )}
    </div>
  );
}
