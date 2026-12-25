"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { presetRange } from "../ui";
import { qs, useApi, useCan } from "@/lib/client";
import { dateTime, inr, num, relTime } from "@/lib/format";
import { AlertRow, JobBadge, KioskBadge, PaperGauge, PrinterBadge, type Row } from "../domain";
import { classifyFreshness, resolveManualReview, LIVE_JOB_STATUSES, paperState, sumStatuses, toMs } from "../logic";
import { Badge, Card, DataTable, EmptyState, ErrorState, Freshness, KindTag, Notice, PageHeader, Segmented, Skeleton, Stat, StaleBanner, UpdatedAt, useNow, type Col, type DataKind } from "../ui";

const UNAVAILABLE = <span className="text-slate-400">Unavailable</span>;

export default function Overview() {
  const router = useRouter();
  const can = useCan();
  const clock = useNow(15000);
  const [preset, setPreset] = useState<"today" | "7d" | "30d">("today");
  const range = presetRange(preset);
  const rangeKind: DataKind = preset === "today" ? "today" : "historical";
  const rangeText = preset === "today" ? "today" : preset === "7d" ? "last 7 days" : "last 30 days";

  const ov = useApi<Row>(`/api/admin/overview${qs({ from: range.from, to: range.to })}`, { interval: 30000 });
  // Jobs: one call for live status counts, one for the number created in the selected range (size=1: only totals are used).
  const jobsLive = useApi<Row>(can("jobs.view") ? "/api/admin/jobs?size=1" : null, { interval: 30000 });
  const jobsRange = useApi<Row>(can("jobs.view") ? `/api/admin/jobs${qs({ from: range.from, to: range.to, size: 1 })}` : null, { interval: 30000 });
  const recentJobs = useApi<Row>(can("jobs.view") ? "/api/admin/jobs?size=8&sort=created&dir=desc" : null, { interval: 30000 });
  // Only needed as a fallback when the overview does not return kpis.manualReviewCount.
  const needOrdersFallback = !!ov.data && typeof ov.data.kpis?.manualReviewCount !== "number";
  const orders = useApi<Row>(can("jobs.view") && needOrdersFallback ? "/api/admin/orders?limit=100" : null, { interval: 60000 });
  const audit = useApi<Row>(can("audit.view") ? "/api/admin/audit?size=8" : null, { interval: 60000 });

  if (ov.error && !ov.data) return <ErrorState error={ov.error} retry={ov.reload} />;
  const k = ov.data?.kpis;
  // Reference clock = the server's own generation time, so a wrong browser clock cannot fake staleness.
  const serverNow = toMs(ov.data?.generatedAt) ?? clock;
  const kiosks: Row[] = ov.data?.kiosks ?? [];
  const printers: Row[] = kiosks.flatMap((ks) => (ks.printers as Row[]).map((p) => ({ ...p, kioskName: ks.name, kioskOnline: ks.online })));
  const printersAvail = printers.filter((p) => p.live === "idle" || p.live === "printing").length;
  const paperProblems = printers.filter((p) => ["out", "low"].includes(paperState(p.paperRemaining, p.paperCapacity))).length;
  const criticalAlerts: Row[] = (ov.data?.alerts ?? []).filter((a: Row) => a.severity === "critical");
  const sc = jobsLive.data?.statusCounts as Record<string, number> | undefined;
  const activeJobs = sc ? sumStatuses(sc, LIVE_JOB_STATUSES) : null;
  const ordersList: Row[] = orders.data?.orders ?? [];
  // Exact server count when the overview returns kpis.manualReviewCount; otherwise the old latest-100-orders count.
  const mr = resolveManualReview(k, orders.data ? (ordersList as { status: string }[]) : null);
  const manualReview = mr.count;
  const refreshing = ov.refreshing || jobsLive.refreshing;
  const reloadAll = () => { ov.reload(); jobsLive.reload(); jobsRange.reload(); recentJobs.reload(); orders.reload(); audit.reload(); };
  const failedNow = sc ? sumStatuses(sc, ["failed", "partially_completed"]) : null;

  const jobCols: Col<Row>[] = [
    { key: "id", header: "Job", primary: true, render: (j) => <span className="font-mono text-xs font-medium text-slate-900">{j.id}</span> },
    { key: "status", header: "Status", secondary: true, render: (j) => <JobBadge s={j.status} /> },
    { key: "amount", header: "Amount", align: "right", render: (j) => <span className="tabular">{inr(j.amountPaise)}</span> },
    { key: "created", header: "Created", render: (j) => <span className="whitespace-nowrap text-xs text-slate-500" title={dateTime(j.createdAt)}>{relTime(j.createdAt)}</span> },
  ];

  return (
    <div className="space-y-6">
      <PageHeader
        title="Overview"
        subtitle="Operational summary. Every figure is labelled as current, for the selected period, historical, an estimate or unavailable."
        actions={<>
          <Segmented label="Period" value={preset} onChange={setPreset} options={[{ value: "today", label: "Today" }, { value: "7d", label: "7 days" }, { value: "30d", label: "30 days" }]} />
          <UpdatedAt updatedAt={ov.updatedAt} refreshing={refreshing} onRefresh={reloadAll} failed={!!ov.error} />
        </>}
      />
      <StaleBanner error={ov.error} updatedAt={ov.updatedAt} retry={ov.reload} />

      {ov.data && (criticalAlerts.length > 0 || (manualReview ?? 0) > 0 || (k?.failedNeedingAction ?? 0) > 0 || (k?.refundsPendingCount ?? 0) > 0) && (
        <Card title="Needs attention" action={<Link href="/admin/notifications?tab=alerts" className="text-[13px] font-medium text-blue-700 underline-offset-2 hover:underline">All alerts</Link>}>
          <div className="space-y-2">
            {criticalAlerts.slice(0, 3).map((a) => <AlertRow key={a.id} a={a} />)}
            <ul className="grid gap-2 sm:grid-cols-3">
              {(k?.failedNeedingAction ?? 0) > 0 && can("jobs.view") && <li><Link href="/admin/jobs?status=failed" className="block rounded-md border border-slate-200 px-3 py-2 text-[13px] hover:bg-slate-50">{k.failedNeedingAction} failed job{k.failedNeedingAction > 1 ? "s" : ""} to review</Link></li>}
              {(manualReview ?? 0) > 0 && <li><Link href="/admin/jobs?tab=manual" className="block rounded-md border border-slate-200 px-3 py-2 text-[13px] hover:bg-slate-50">{manualReview} order{manualReview! > 1 ? "s" : ""} need manual review</Link></li>}
              {(k?.refundsPendingCount ?? 0) > 0 && can("payments.view") && <li><Link href="/admin/payments?tab=refunds" className="block rounded-md border border-slate-200 px-3 py-2 text-[13px] hover:bg-slate-50">{k.refundsPendingCount} refund{k.refundsPendingCount > 1 ? "s" : ""} in flight ({inr(k.refundsPendingPaise)})</Link></li>}
            </ul>
          </div>
        </Card>
      )}

      <section aria-labelledby="ov-jobs">
        <h2 id="ov-jobs" className="mb-2 text-xs font-semibold uppercase tracking-wide text-slate-500">Jobs</h2>
        <div className="grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-5">
          {!k ? Array.from({ length: 5 }).map((_, i) => <Skeleton key={i} className="h-[88px]" />) : (
            <>
              <Stat label="Orders created" kind={<KindTag kind={rangeKind} text={rangeText} />} value={can("jobs.view") ? (jobsRange.data ? num(jobsRange.data.total) : jobsRange.error ? "Unavailable" : "…") : "No access"} note="Print jobs created in the period" href={can("jobs.view") ? "/admin/jobs" : undefined} />
              <Stat label="Active jobs" kind={<KindTag kind="current" />} value={activeJobs === null ? (jobsLive.error ? "Unavailable" : "…") : num(activeJobs)} note="Created through printing, not yet finished" href={can("jobs.view") ? "/admin/jobs" : undefined} />
              <Stat label="Completed" kind={<KindTag kind={rangeKind} text={rangeText} />} value={num(k.completed)} note="Jobs created in the period that completed" href={can("jobs.view") ? "/admin/jobs?status=completed" : undefined} />
              <Stat label="Failed" kind={<KindTag kind={rangeKind} text={rangeText} />} value={num(k.failed)} tone={k.failed > 0 ? "bad" : "neutral"} note={failedNow === null ? "Includes partial and refund states" : `${num(failedNow)} failed or partial right now`} href={can("jobs.view") ? "/admin/jobs?status=failed" : undefined} />
              <Stat label="Manual review" kind={mr.exact ? <KindTag kind="current" /> : <KindTag kind="partial" text="latest 100 orders" title="The server did not return an exact count; counted from the 100 most recent orders" />} value={manualReview === null ? (orders.error ? "Unavailable" : can("jobs.view") ? "…" : "No access") : num(manualReview)} tone={(manualReview ?? 0) > 0 ? "warn" : "neutral"} note="Orders awaiting a human decision" href={can("jobs.view") ? "/admin/jobs?tab=manual" : undefined} />
            </>
          )}
        </div>
      </section>

      <section aria-labelledby="ov-money">
        <h2 id="ov-money" className="mb-2 text-xs font-semibold uppercase tracking-wide text-slate-500">Payments</h2>
        <div className="grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-5">
          {!k ? Array.from({ length: 5 }).map((_, i) => <Skeleton key={i} className="h-[88px]" />) : (
            <>
              <Stat label="Confirmed revenue" kind={<KindTag kind={rangeKind} text={rangeText} />} value={inr(k.revenuePaise)} note={`${k.payments.ok} gateway-confirmed payment${k.payments.ok === 1 ? "" : "s"}; before refunds`} href={can("payments.view") ? "/admin/payments" : undefined} />
              <Stat label="Refunds" kind={<KindTag kind={rangeKind} text={rangeText} />} value={inr(k.refundsPaise)} note={`${num(k.refundsCount)} refund${k.refundsCount === 1 ? "" : "s"}, confirmed or in progress`} href={can("payments.view") ? "/admin/payments?tab=refunds" : undefined} />
              <Stat label="Net revenue" kind={<KindTag kind={rangeKind} text={rangeText} />} value={inr(k.netRevenuePaise)} note="Confirmed revenue minus refunds" />
              <Stat label="Pending payments" kind={<KindTag kind={rangeKind} text={rangeText} />} value={num(k.payments.pending)} tone={k.payments.pending > 0 ? "warn" : "neutral"} note="Created in the period and not yet confirmed" href={can("payments.view") ? "/admin/payments?status=pending" : undefined} />
              <Stat label="Refunds pending" kind={<KindTag kind="current" />} value={num(k.refundsPendingCount)} tone={k.refundsPendingCount > 0 ? "warn" : "neutral"} note={`${inr(k.refundsPendingPaise)} requested or processing`} href={can("payments.view") ? "/admin/payments?tab=refunds" : undefined} />
            </>
          )}
        </div>
      </section>

      <section aria-labelledby="ov-fleet">
        <h2 id="ov-fleet" className="mb-2 text-xs font-semibold uppercase tracking-wide text-slate-500">Fleet</h2>
        <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
          {!k ? Array.from({ length: 4 }).map((_, i) => <Skeleton key={i} className="h-[88px]" />) : (
            <>
              <Stat label="Kiosks available" kind={<KindTag kind="current" />} value={`${k.activeKiosks} / ${k.totalKiosks}`} tone={k.activeKiosks < k.totalKiosks ? "warn" : "neutral"} note="Reporting a fresh heartbeat" href={can("kiosks.view") ? "/admin/kiosks" : undefined} />
              <Stat label="Printers available" kind={<KindTag kind="current" />} value={`${printersAvail} / ${printers.length}`} tone={printersAvail < printers.length ? "warn" : "neutral"} note="Idle or printing, kiosk online" href={can("printers.view") ? "/admin/printers" : undefined} />
              <Stat label="Paper low or empty" kind={<KindTag kind="estimate" text="Mixed sources" title="Each printer is labelled Measured, Estimated or Manual below" />} value={num(paperProblems)} tone={paperProblems > 0 ? "warn" : "neutral"} note="Trays at or below 10% of capacity" href={can("inventory.view") ? "/admin/inventory" : undefined} />
              <Stat label="Critical alerts" kind={<KindTag kind="current" />} value={num(criticalAlerts.length)} tone={criticalAlerts.length > 0 ? "bad" : "neutral"} note="Open, from the most recent 30 alerts" href="/admin/notifications?tab=alerts&severity=critical" />
            </>
          )}
        </div>
      </section>

      <Card title="Kiosks and printers" subtitle={`Heartbeat age is measured against server time (${kiosks.length ? new Date(serverNow).toLocaleTimeString("en-IN") : "n/a"}). Offline kiosks show last known values.`} action={<Link href="/admin/kiosks" className="text-[13px] font-medium text-blue-700 hover:underline">Manage</Link>}>
        {!ov.data ? <Skeleton className="h-40" /> : kiosks.length === 0 ? (
          <EmptyState icon="kiosk" title="No kiosks registered" hint="Kiosks appear after they are added and their agent sends a heartbeat." />
        ) : (
          <ul className="divide-y divide-slate-100">
            {kiosks.map((ks) => {
              const f = classifyFreshness(ks.lastHeartbeat, serverNow);
              return (
                <li key={ks.id} className="py-3 first:pt-0 last:pb-0">
                  <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                    <p className="text-[13px] font-semibold text-slate-900">{ks.name} <span className="font-normal text-slate-400">{ks.id}</span></p>
                    <KioskBadge s={ks.status} />
                    <Freshness at={ks.lastHeartbeat} nowMs={serverNow} serverOnline={ks.online} />
                    <span className="text-xs text-slate-500">Uptime {ks.uptimePct == null ? UNAVAILABLE : `${ks.uptimePct.toFixed(1)}%`} <KindTag kind="historical" text={rangeText} /></span>
                  </div>
                  {f.state !== "current" && ks.enabled && <p className="mt-1 text-xs text-red-700">Telemetry is stale. Printer and paper values below were last reported {ks.lastHeartbeat ? relTime(ks.lastHeartbeat, serverNow) : "never"}.</p>}
                  <div className={`mt-2 grid gap-2 md:grid-cols-2 ${f.state !== "current" ? "opacity-70" : ""}`}>
                    {(ks.printers as Row[]).map((p) => (
                      <div key={p.id} className="rounded-md border border-slate-200 p-3">
                        <div className="mb-2 flex items-start justify-between gap-2">
                          <div className="min-w-0"><p className="truncate text-[13px] font-medium text-slate-900">{p.name}</p><p className="truncate text-xs text-slate-500">{p.model}</p></div>
                          <PrinterBadge s={p.live} />
                        </div>
                        <PaperGauge remaining={p.paperRemaining} capacity={p.paperCapacity} source={p.paperSource} />
                      </div>
                    ))}
                    {(ks.printers as Row[]).length === 0 && <p className="text-xs text-slate-500">No printers registered on this kiosk.</p>}
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </Card>

      <div className="grid gap-4 lg:grid-cols-2">
        <Card title="Recent jobs" subtitle="Latest print jobs" padded={false} action={can("jobs.view") ? <Link href="/admin/jobs" className="text-[13px] font-medium text-blue-700 hover:underline">All jobs</Link> : undefined}>
          {!can("jobs.view") ? <EmptyState title="Unavailable" hint="Requires the jobs.view permission." /> : (
            <DataTable caption="Recent print jobs" rows={recentJobs.data?.rows} cols={jobCols} rowKey={(j) => j.id} loading={recentJobs.loading} error={recentJobs.error} retry={recentJobs.reload} onRowClick={(j) => router.push(`/admin/jobs?job=${encodeURIComponent(j.id)}`)} rowLabel={(j) => `Open job ${j.id}`} empty={<EmptyState icon="jobs" title="No jobs yet" />} />
          )}
        </Card>
        <Card title="Recent admin activity" subtitle="From the audit log" padded={false} action={can("audit.view") ? <Link href="/admin/audit" className="text-[13px] font-medium text-blue-700 hover:underline">Audit log</Link> : undefined}>
          {!can("audit.view") ? <EmptyState title="Unavailable" hint="Requires the audit.view permission." /> : audit.error && !audit.data ? <ErrorState error={audit.error} retry={audit.reload} /> : !audit.data ? <div className="p-4"><Skeleton className="h-32" /></div> : audit.data.rows.length === 0 ? <EmptyState icon="audit" title="No activity recorded" /> : (
            <ul className="divide-y divide-slate-100">
              {audit.data.rows.map((a: Row) => (
                <li key={a.id} className="flex items-start justify-between gap-3 px-4 py-2.5 text-[13px]">
                  <div className="min-w-0"><p className="truncate font-medium text-slate-900">{a.action}</p><p className="truncate text-xs text-slate-500">{a.userName}{a.entityId ? ` · ${a.entity} ${a.entityId}` : ""}</p></div>
                  <span className="shrink-0 text-xs text-slate-400" title={dateTime(a.createdAt)}>{relTime(a.createdAt)}</span>
                </li>
              ))}
            </ul>
          )}
        </Card>
      </div>

      {k && (
        <Notice tone="info" title="Reading these numbers">
          <Badge tone="good">Current</Badge> is read live at refresh time. Period figures follow the selector above (IST days). <Badge tone="warn">Estimate</Badge> and Manual paper levels are not sensor readings. Per-kiosk uptime comes from heartbeat history. Confirmed revenue counts every collected payment, refunded or not; net revenue takes refunds off, on the day they were made.
        </Notice>
      )}
    </div>
  );
}
