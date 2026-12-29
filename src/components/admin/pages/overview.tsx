"use client";

import Link from "next/link";
import { useState } from "react";
import { qs, useApi, useCan, useMe } from "@/lib/client";
import { inr, num, relTime } from "@/lib/format";
import { TrendChart } from "../charts";
import { JobBadge, KioskBadge, ModeText, pagesText, PaperGauge, PrinterBadge, printerKind, type Row } from "../domain";
import { buildTodos, hourRange, resolveManualReview, toMs, type Todo } from "../logic";
import { Card, cx, EmptyState, ErrorState, FOCUS, Icon, PageHeader, presetRange, Segmented, Skeleton, Stat, StaleBanner, UpdatedAt, useNow } from "../ui";

type Preset = "today" | "7d" | "30d";
const WORDS: Record<Preset, { accent: string; before: string }> = {
  today: { accent: "today", before: "Yesterday" },
  "7d": { accent: "in the last 7 days", before: "The 7 days before" },
  "30d": { accent: "in the last 30 days", before: "The 30 days before" },
};
const shortDay = (key: string) => new Date(key + "T00:00:00+05:30").toLocaleDateString("en-IN", { day: "numeric", month: "short", timeZone: "Asia/Kolkata" });
const rupees = (n: number) => "₹" + Math.round(n).toLocaleString("en-IN");
const axisRupees = (n: number) => "₹" + (n >= 1000 ? `${Math.round(n / 100) / 10}k` : String(Math.round(n)));
const textLink = cx("inline-flex min-h-11 items-center gap-1.5 text-[15px] font-semibold text-ink underline-offset-4 hover:underline", FOCUS);

export default function Overview() {
  const can = useCan();
  const { me } = useMe();
  const clock = useNow(15000);
  const [preset, setPreset] = useState<Preset>("today");
  const range = presetRange(preset);

  const ov = useApi<Row>(`/api/admin/overview${qs({ from: range.from, to: range.to })}`, { interval: 30000 });
  const recent = useApi<Row>(can("jobs.view") ? "/api/admin/jobs?size=6&sort=created&dir=desc" : null, { interval: 30000 });

  if (ov.error && !ov.data) return <ErrorState error={ov.error} retry={ov.reload} />;
  const k = ov.data?.kpis;
  // Reference clock = the server's own generation time, so a wrong browser clock cannot fake a lost connection.
  const serverNow = toMs(ov.data?.generatedAt) ?? clock;
  const kiosks: Row[] = ov.data?.kiosks ?? [];
  const todos = ov.data ? buildTodos({
    kiosks: kiosks as Parameters<typeof buildTodos>[0]["kiosks"], alerts: ov.data.alerts ?? [], failed: k.failedNeedingAction ?? 0,
    review: resolveManualReview(k, null).count ?? 0, nowMs: serverNow, perms: me?.permissions,
  }) : null;
  const w = WORDS[preset];
  const peak = ov.data?.peakHours?.[0] as { hour: number; jobs: number } | undefined;
  const series: Row[] = ov.data?.series ?? [];
  const reloadAll = () => { ov.reload(); recent.reload(); };

  return (
    <div className="space-y-6">
      <PageHeader title="Your business" accent={w.accent}
        actions={<>
          <Segmented<Preset> label="Period" value={preset} onChange={setPreset} options={[{ value: "today", label: "Today" }, { value: "7d", label: "7 days" }, { value: "30d", label: "30 days" }]} />
          <UpdatedAt updatedAt={ov.updatedAt} refreshing={ov.refreshing} onRefresh={reloadAll} failed={!!ov.error} />
        </>}
      />
      <StaleBanner error={ov.error} updatedAt={ov.updatedAt} retry={ov.reload} />

      <div className="grid gap-5 lg:grid-cols-[1.35fr_1fr]">
        <Card>
          {!k ? <Skeleton className="h-80" /> : (
            <>
              <p className="text-[16px] font-medium text-ink/75">Money you received</p>
              <p className="mt-2 text-[56px] font-semibold leading-none tracking-tighter tabular text-ink md:text-[80px]">{inr(k.netRevenuePaise)}</p>
              <p className="mt-4 text-[16px] leading-relaxed text-ink/70">
                Customers paid {inr(k.revenuePaise)}. {k.refundsPaise > 0 ? `You returned ${inr(k.refundsPaise)}.` : "No money was returned."}{" "}
                {w.before}, they paid {inr(k.revenuePrevPaise)}.
              </p>
              <div className="mt-6">
                <TrendChart title="Money paid by customers each day" height={200} highlightLast labels={series.map((s) => shortDay(s.date))} fmt={rupees} axisFmt={axisRupees}
                  series={[{ name: "Paid", color: "#101216", values: series.map((s) => s.revenuePaise / 100) }]} />
                <p className="mt-1 text-[14px] text-mute">Money paid by customers each day. The orange bar is today.</p>
              </div>
              {can("payments.view") && <Link href="/admin/payments" className={cx(textLink, "mt-3")}>See all payments <Icon name="chevronRight" className="h-4 w-4" /></Link>}
            </>
          )}
        </Card>

        <Card title="What to do now" className="self-start">
          {!todos ? <Skeleton className="h-52" /> : todos.length === 0 ? (
            <p className="flex items-start gap-3 text-[16px] leading-relaxed text-ink/75"><Icon name="checkCircle" className="mt-0.5 h-6 w-6 text-ok" />Nothing. Everything is working.</p>
          ) : <TodoList todos={todos} />}
        </Card>
      </div>

      <div className="grid grid-cols-2 gap-3 md:gap-5 lg:grid-cols-4">
        {!k ? Array.from({ length: 4 }).map((_, i) => <Skeleton key={i} className="h-32 rounded-[22px]" />) : (
          <>
            <Stat label="Orders printed" value={num(k.completed)} note={`${w.before}: ${num(k.completedPrev)}`} href={can("jobs.view") ? "/admin/jobs?status=completed" : undefined} />
            <Stat label="Pages printed" value={num(k.pages)} note={`${num(k.bwPages)} black & white, ${num(k.colorPages)} colour`} />
            <Stat label="Problem orders" value={num(k.failed)} tone={k.failed > 0 ? "warn" : "neutral"} note="Not printed, partly printed or money returned" />
            <Stat label="Busiest time" value={<span className="text-[21px] md:text-[25px]">{peak ? hourRange(peak.hour) : "Not known yet"}</span>} note={peak ? "Most orders come then (last 30 days)" : "Shows after the first orders"} />
          </>
        )}
      </div>

      <div className="grid gap-5 lg:grid-cols-2">
        <Card title={kiosks.length > 1 ? "Your kiosks" : "Your kiosk"} action={can("kiosks.view") ? <Link href="/admin/kiosks" className={cx(textLink, "min-h-8")}>Open <Icon name="chevronRight" className="h-4 w-4" /></Link> : undefined}>
          {!ov.data ? <Skeleton className="h-52" /> : kiosks.length === 0 ? (
            <EmptyState icon="kiosk" title="No kiosk yet" hint="It appears here once your kiosk is installed and connected." />
          ) : (
            <ul className="divide-y divide-line/70">
              {kiosks.map((ks) => (
                <li key={ks.id} className="py-5 first:pt-0 last:pb-0">
                  <div className="flex flex-wrap items-start justify-between gap-x-4 gap-y-1">
                    <div className="min-w-0"><p className="text-[17px] font-semibold text-ink">{ks.name}</p><p className="text-[15px] text-mute">{ks.location}</p></div>
                    <KioskBadge s={ks.status} />
                  </div>
                  {!ks.online && ks.lastHeartbeat && <p className="mt-2 text-[14.5px] text-mute">Last seen {relTime(ks.lastHeartbeat, serverNow)}. The figures below are from then.</p>}
                  <ul className="mt-5 space-y-6">
                    {(ks.printers as Row[]).map((p) => (
                      <li key={p.id}>
                        <div className="mb-3 flex items-start justify-between gap-3">
                          <div className="min-w-0"><p className="text-[16px] font-medium text-ink">{p.name}</p><p className="text-[14.5px] text-mute">{printerKind(p)}</p></div>
                          <PrinterBadge s={p.live} />
                        </div>
                        <PaperGauge remaining={p.paperRemaining} capacity={p.paperCapacity} source={p.paperSource} />
                      </li>
                    ))}
                    {(ks.printers as Row[]).length === 0 && <li className="text-[15px] text-mute">No printer connected to this kiosk yet.</li>}
                  </ul>
                </li>
              ))}
            </ul>
          )}
        </Card>

        {can("jobs.view") && (
          <Card title="Latest orders" className="self-start" padded={false} action={<Link href="/admin/jobs" className={cx(textLink, "min-h-8")}>See all <Icon name="chevronRight" className="h-4 w-4" /></Link>}>
            {recent.error && !recent.data ? <ErrorState error={recent.error} retry={recent.reload} /> : !recent.data ? <div className="p-6 pt-0"><Skeleton className="h-52" /></div> : recent.data.rows.length === 0 ? <EmptyState icon="jobs" title="No orders yet" hint="New orders show up here on their own." /> : (
              <ul className="divide-y divide-line/70 border-t border-line/70">
                {(recent.data.rows as Row[]).map((j) => (
                  <li key={j.id}>
                    <Link href={`/admin/jobs?job=${encodeURIComponent(j.id)}`} className={cx("flex items-center justify-between gap-4 px-5 py-3.5 hover:bg-paper md:px-6", FOCUS)}>
                      <span className="min-w-0"><span className="block text-[16px] font-medium text-ink">{pagesText(j.pages * j.copies)}, <ModeText mode={j.colorMode} /></span><span className="block text-[14.5px] text-mute">{relTime(j.createdAt)}</span></span>
                      <span className="shrink-0 text-right"><span className="block text-[16px] font-semibold tabular text-ink">{inr(j.amountPaise)}</span><JobBadge job={j} /></span>
                    </Link>
                  </li>
                ))}
              </ul>
            )}
          </Card>
        )}
      </div>
    </div>
  );
}

const SHOWN = 4;
function TodoList({ todos }: { todos: Todo[] }) {
  const [all, setAll] = useState(false);
  return (
    <>
      <ul className="divide-y divide-line/70">
        {(all ? todos : todos.slice(0, SHOWN)).map((t) => (
          <li key={t.id} className="flex gap-3.5 py-4 first:pt-0 last:pb-0">
            <Icon name="alert" className={cx("mt-0.5 h-[22px] w-[22px]", t.tone === "bad" ? "text-bad" : "text-warn-strong")} />
            <div className="min-w-0 flex-1">
              <p className="text-[16.5px] font-semibold leading-snug text-ink">{t.title}</p>
              <p className="mt-0.5 text-[15px] leading-relaxed text-ink/70">{t.text}</p>
              <Link href={t.href} className={cx("mt-2.5 inline-flex min-h-11 items-center rounded-full border border-ink/15 bg-white px-4 text-[14.5px] font-semibold text-ink hover:border-ink/35", FOCUS)}>{t.action}</Link>
            </div>
          </li>
        ))}
      </ul>
      {todos.length > SHOWN && <button type="button" onClick={() => setAll(!all)} className={cx(textLink, "mt-2")}>{all ? "Show less" : `Show ${todos.length - SHOWN} more`}</button>}
    </>
  );
}
