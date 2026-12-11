"use client";

import { useMemo, useState } from "react";
import { api, useApi, useCan } from "@/lib/client";
import { dateTime, relTime } from "@/lib/format";
import { KioskBadge, PrinterBadge, type Row } from "../domain";
import { classifyFreshness, extractThermal } from "../logic";
import { Badge, Button, Card, DataTable, EmptyState, ErrorState, Field, Freshness, Input, KV, Modal, Notice, PageHeader, Skeleton, StaleBanner, Tabs, Toggle, UpdatedAt, useNow, useUi, type Col } from "../ui";

const UNAVAILABLE = <span className="text-slate-400">Unavailable</span>;

export default function Kiosks() {
  const can = useCan();
  const { data, error, loading, refreshing, updatedAt, reload } = useApi<Row>("/api/admin/kiosks", { interval: 15000 });
  // Open alerts grouped by kiosk (overview.view); null when the role cannot read them.
  const alertsApi = useApi<Row>(can("overview.view") ? "/api/admin/alerts?size=100" : null, { interval: 30000 });
  const [openId, setOpenId] = useState<string | null>(null);
  const alertsByKiosk = useMemo(() => {
    const m: Record<string, number> = {};
    for (const a of (alertsApi.data?.rows ?? []) as Row[]) if (a.kioskId) m[a.kioskId] = (m[a.kioskId] ?? 0) + 1;
    return m;
  }, [alertsApi.data]);
  const now = useNow();
  if (error && !data) return <ErrorState error={error} retry={reload} />;

  const cols: Col<Row>[] = [
    { key: "kiosk", header: "Kiosk", primary: true, render: (k) => <div className="min-w-0"><p className="truncate text-[13px] font-medium text-slate-900">{k.name}</p><p className="truncate font-mono text-xs text-slate-500">{k.id}</p></div> },
    { key: "status", header: "Status", secondary: true, render: (k) => <KioskBadge s={k.status} /> },
    { key: "hb", header: "Last heartbeat", render: (k) => <Freshness at={k.lastHeartbeat} nowMs={now} serverOnline={k.online} /> },
    { key: "ver", header: "Agent version", render: (k) => (k.softwareVersion ? `v${k.softwareVersion}` : UNAVAILABLE) },
    { key: "temp", header: "CPU temp", render: (k) => (k.piTempC == null ? UNAVAILABLE : <span className="tabular">{k.piTempC}°C</span>) },
    { key: "fan", header: "Fan / cooling", hideBelow: "lg", render: (k) => (extractThermal(k)?.fanState ?? UNAVAILABLE) },
    { key: "printers", header: "Printers", hideBelow: "lg", render: (k) => <div className="flex flex-wrap gap-1">{(k.printers as Row[]).map((p) => <PrinterBadge key={p.id} s={p.live} />)}</div> },
    { key: "alerts", header: "Open alerts", render: (k) => (can("overview.view") ? (alertsByKiosk[k.id] ? <Badge tone="bad">{alertsByKiosk[k.id]}</Badge> : "None") : UNAVAILABLE) },
    { key: "cmd", header: "Queued commands", hideBelow: "xl", render: (k) => (k.pendingCommands ? <Badge tone="warn">{k.pendingCommands}</Badge> : "None") },
  ];

  return (
    <div className="space-y-4">
      <PageHeader title="Kiosks" subtitle="Connectivity, telemetry and remote controls for each Raspberry Pi kiosk" actions={<UpdatedAt updatedAt={updatedAt} refreshing={refreshing} onRefresh={() => { reload(); alertsApi.reload(); }} failed={!!error} />} />
      <StaleBanner error={error} updatedAt={updatedAt} retry={reload} />
      <Card padded={false}>
        {loading && !data ? <div className="p-4"><Skeleton className="h-40" /></div> : (
          <DataTable caption="Kiosks" rows={data?.kiosks} cols={cols} rowKey={(k) => k.id} onRowClick={(k) => setOpenId(k.id)} rowLabel={(k) => `Manage kiosk ${k.name}`} empty={<EmptyState icon="kiosk" title="No kiosks registered" hint="Kiosks appear once a device is paired and its agent sends a heartbeat." />} />
        )}
      </Card>
      <KioskDetail id={openId} onClose={() => setOpenId(null)} onChanged={reload} />
    </div>
  );
}

type Tab = "health" | "controls" | "logs" | "connectivity";
type Code = { deviceId: string; code: string; expiresAt: string; message: string };

function KioskDetail({ id, onClose, onChanged }: { id: string | null; onClose: () => void; onChanged: () => void }) {
  const { data, error, reload } = useApi<Row>(id ? `/api/admin/kiosks/${id}` : null, { interval: id ? 10000 : undefined });
  const [tab, setTab] = useState<Tab>("health");
  const [busy, setBusy] = useState<string | null>(null);
  const [form, setForm] = useState<{ name: string; location: string } | null>(null);
  const [code, setCode] = useState<Code | null>(null);
  const { toast, confirm } = useUi();
  const can = useCan();
  const k = data?.kiosk;
  const thermal = extractThermal(k);
  const now = useNow();

  const done = async (r: Row) => { toast("success", r.message); await reload(); onChanged(); };
  const patch = async (body: Row, key: string) => {
    setBusy(key);
    try { await done(await api<Row>(`/api/admin/kiosks/${id}`, { method: "PATCH", body })); } catch (e) { toast("error", (e as Error).message); } finally { setBusy(null); }
  };
  const cmd = async (command: string, opts: { title: string; message: string; danger?: boolean }, needsServerConfirm: boolean) => {
    if (!(await confirm({ title: opts.title, message: opts.message, confirmLabel: "Send command", tone: opts.danger ? "danger" : "primary" }))) return;
    setBusy(command);
    try { await done(await api<Row>(`/api/admin/kiosks/${id}`, { method: "POST", body: { command, confirm: needsServerConfirm } })); } catch (e) { toast("error", (e as Error).message); } finally { setBusy(null); }
  };
  const credential = async (kind: "pair" | "rotate" | "revoke") => {
    const meta = {
      pair: { title: "Issue a pairing code?", message: "Creates a single-use code valid for 15 minutes. It is shown once; run pair.py on the Pi with it.", label: "Issue code", danger: false },
      rotate: { title: "Rotate this device credential?", message: "Issues a fresh pairing code. The current credential keeps working until the Pi redeems the new code.", label: "Rotate credential", danger: true },
      revoke: { title: `Revoke ${k.name}?`, message: "The device is rejected immediately and its kiosk sessions end. Customers cannot print here until a new pairing code is issued and redeemed.", label: "Revoke device", danger: true },
    }[kind];
    if (!(await confirm({ title: meta.title, message: meta.message, confirmLabel: meta.label, tone: meta.danger ? "danger" : "primary", requireText: kind === "revoke" ? k.id : undefined }))) return;
    setBusy(kind);
    try {
      if (kind === "pair") setCode(await api<Code>("/api/admin/kiosks/pairing-codes", { method: "POST", body: { deviceId: k.id } }));
      else if (kind === "rotate") setCode(await api<Code>(`/api/admin/kiosks/${id}/rotate`, { method: "POST", body: { confirm: true } }));
      else toast("success", (await api<Row>(`/api/admin/kiosks/${id}/revoke`, { method: "POST", body: { confirm: true } })).message);
      await reload();
      onChanged();
    } catch (e) { toast("error", (e as Error).message); } finally { setBusy(null); }
  };

  const f = k ? classifyFreshness(k.lastHeartbeat, now) : null;

  return (
    <>
      <Modal open={!!id} onClose={onClose} title={k ? `${k.name} (${k.id})` : "Kiosk"} size="lg">
        {error && !data ? <ErrorState error={error} retry={reload} /> : !k ? <Skeleton className="h-64" /> : (
          <div>
            <div className="mb-4 flex flex-wrap items-center gap-2"><KioskBadge s={k.status} /><Freshness at={k.lastHeartbeat} nowMs={now} serverOnline={k.online} /><span className="text-xs text-slate-500">{k.location}</span></div>
            {!k.online && k.enabled && <div className="mb-4"><Notice tone="bad" title="Kiosk is not reporting">Commands are queued and delivered when the agent reconnects. Power, network and Raspberry Pi failures cannot be told apart remotely. Values below are last known.</Notice></div>}
            <Tabs<Tab> label="Kiosk sections" value={tab} onChange={setTab} tabs={[{ value: "health", label: "Health" }, { value: "controls", label: "Controls" }, { value: "logs", label: "Logs" }, { value: "connectivity", label: "Connectivity" }]} />

            {tab === "health" && (
              <div className="space-y-5">
                <dl className="grid grid-cols-2 gap-x-4 gap-y-3 rounded-lg border border-slate-200 p-3 md:grid-cols-3">
                  <KV label="Agent version">{k.softwareVersion ? `v${k.softwareVersion}` : UNAVAILABLE}</KV>
                  <KV label="Last heartbeat">{k.lastHeartbeat ? `${dateTime(k.lastHeartbeat)} (${relTime(k.lastHeartbeat)})` : "Never"}</KV>
                  <KV label="Telemetry state">{f?.state === "stale" ? <Badge tone="bad">Stale</Badge> : f?.state === "current" ? <Badge tone="good">Current</Badge> : UNAVAILABLE}</KV>
                  <KV label="CPU temperature">{k.piTempC != null ? `${k.piTempC}°C` : UNAVAILABLE}</KV>
                  <KV label="CPU load">{k.piCpuPct != null ? `${k.piCpuPct}%` : UNAVAILABLE}</KV>
                  <KV label="Memory used">{k.piMemPct != null ? `${k.piMemPct}%` : UNAVAILABLE}</KV>
                  <KV label="Disk used">{k.diskPct != null ? `${k.diskPct}%` : UNAVAILABLE}</KV>
                  <KV label="UPS / power">{k.upsStatus ? String(k.upsStatus).replace(/_/g, " ") : UNAVAILABLE}</KV>
                  <KV label="Network">{k.networkType ? String(k.networkType).toUpperCase() : UNAVAILABLE} {k.ipAddress && <span className="text-slate-400">{k.ipAddress}</span>}</KV>
                  <KV label="30-day uptime">{data.uptime30d == null ? UNAVAILABLE : `${data.uptime30d.toFixed(1)}%`}</KV>
                </dl>

                <section aria-label="Thermal and cooling">
                  <h3 className="mb-2 text-sm font-semibold text-slate-900">Thermal and cooling</h3>
                  {thermal ? (
                    <dl className="grid grid-cols-2 gap-x-4 gap-y-3 rounded-lg border border-slate-200 p-3 md:grid-cols-3">
                      <KV label="CPU temperature">{thermal.cpuTempC != null ? `${thermal.cpuTempC}°C` : UNAVAILABLE}</KV>
                      <KV label="Fan state">{thermal.fanState ?? UNAVAILABLE}</KV>
                      <KV label="Control mode">{thermal.controlMode ?? UNAVAILABLE}</KV>
                      <KV label="Last transition">{thermal.lastTransitionAt ? `${dateTime(thermal.lastTransitionAt)}${thermal.lastTransitionReason ? `: ${thermal.lastTransitionReason}` : ""}` : UNAVAILABLE}</KV>
                      <KV label="Active job">{thermal.activeJob ?? "None reported"}</KV>
                      <KV label="Cooling fault">{thermal.fault ?? "None reported"}</KV>
                      <KV label="Thermal telemetry time">{thermal.telemetryAt ? `${dateTime(thermal.telemetryAt)} (${relTime(thermal.telemetryAt)})` : UNAVAILABLE}</KV>
                    </dl>
                  ) : (
                    <Notice tone="neutral" title="Fan and cooling telemetry unavailable">
                      The backend does not store or return the heartbeat <code>thermal</code> block yet, so fan state, control mode, last transition, cooling faults and thermal telemetry time cannot be shown. Only the CPU temperature above is reported.
                    </Notice>
                  )}
                </section>

                <section aria-label="Pairing and current job">
                  <h3 className="mb-2 text-sm font-semibold text-slate-900">Pairing and activity</h3>
                  <dl className="grid grid-cols-2 gap-x-4 gap-y-3 rounded-lg border border-slate-200 p-3 md:grid-cols-3">
                    <KV label="Pairing state">{UNAVAILABLE}</KV>
                    <KV label="Current job">{UNAVAILABLE}</KV>
                    <KV label="Queued commands">{data.commands.filter((c: Row) => c.status === "queued").length}</KV>
                  </dl>
                  <p className="mt-1 text-xs text-slate-500">Pairing state and the job currently printing are not exposed by the kiosk API. Printer queues are on the Printers page.</p>
                </section>

                <section aria-label="Printers">
                  <h3 className="mb-2 text-sm font-semibold text-slate-900">Printers on this kiosk</h3>
                  <ul className="space-y-2">{data.printers.map((p: Row) => <li key={p.id} className="flex items-center justify-between rounded-md border border-slate-200 p-3 text-[13px]"><span>{p.name} <span className="text-slate-400">{p.id}{p.ip ? `, ${p.ip}` : ""}</span></span><PrinterBadge s={p.live} /></li>)}</ul>
                </section>
              </div>
            )}

            {tab === "controls" && (
              <div className="space-y-5">
                <Card>
                  <Toggle checked={k.enabled} disabled={!can("kiosks.configure") || busy === "enabled"} label="Kiosk enabled" hint="Disabled kiosks take no jobs and are excluded from offline alerts"
                    onChange={async (v) => { if (!v && !(await confirm({ title: `Disable ${k.name}?`, message: "Customers cannot print here until it is re-enabled.", confirmLabel: "Disable kiosk", tone: "danger", requireText: k.id }))) return; void patch({ enabled: v, confirm: true }, "enabled"); }} />
                  <Toggle checked={k.maintenance} disabled={!can("kiosks.control") || busy === "maintenance"} label="Maintenance mode" hint="Customers see a maintenance screen and new jobs are blocked"
                    onChange={async (v) => { if (!(await confirm({ title: v ? "Enable maintenance mode?" : "Disable maintenance mode?", message: v ? "New jobs are blocked on this kiosk." : "This kiosk returns to service.", confirmLabel: v ? "Enable" : "Disable", tone: v ? "danger" : "primary" }))) return; void patch({ maintenance: v, confirm: true }, "maintenance"); }} />
                  <Toggle checked={k.printingPaused} disabled={!can("kiosks.control") || busy === "printingPaused"} label="Pause printing" hint="Keeps the kiosk online but stops printing"
                    onChange={async (v) => { if (!(await confirm({ title: v ? "Pause printing on this kiosk?" : "Resume printing on this kiosk?", confirmLabel: v ? "Pause" : "Resume", tone: v ? "danger" : "primary" }))) return; void patch({ printingPaused: v }, "printingPaused"); }} />
                  {(!can("kiosks.configure") || !can("kiosks.control")) && <p className="mt-2 text-xs text-slate-500">Some switches are disabled because your role lacks {!can("kiosks.configure") && "kiosks.configure"}{!can("kiosks.configure") && !can("kiosks.control") && " and "}{!can("kiosks.control") && "kiosks.control"}.</p>}
                </Card>

                <section aria-label="Remote commands">
                  <h3 className="mb-2 text-sm font-semibold text-slate-900">Remote commands</h3>
                  <div className="grid gap-2 sm:grid-cols-2">
                    <Button icon="power" variant="danger" disabled={!can("kiosks.control")} loading={busy === "restart_agent"} onClick={() => void cmd("restart_agent", { title: "Restart kiosk agent?", message: "The agent restarts in a few seconds. A print in progress may fail.", danger: true }, true)}>Restart kiosk agent</Button>
                    <Button icon="printer" variant="danger" disabled={!can("kiosks.control")} loading={busy === "restart_print_service"} onClick={() => void cmd("restart_print_service", { title: "Restart the printing service (CUPS)?", message: "Active print jobs on this kiosk may fail and need a refund.", danger: true }, true)}>Restart printing service</Button>
                    <Button icon="cpu" disabled={!can("kiosks.control")} loading={busy === "run_diagnostics"} onClick={() => void cmd("run_diagnostics", { title: "Run diagnostics?", message: "Asks the agent to run its self-check and report back. Read-only." }, false)}>Run diagnostics</Button>
                    <Button icon="terminal" disabled title="The kiosk agent does not implement log collection yet">Collect system logs</Button>
                  </div>
                  <p className="mt-2 text-xs text-slate-500">Commands are queued and run only when the agent next polls. Status under Command history comes from the agent, never assumed. Log collection is disabled: the agent replies &quot;Unsupported command&quot; to it.</p>
                </section>

                {can("kiosks.configure") && (
                  <Card title="Device credential" subtitle="Pairing codes are single-use, valid for 15 minutes, and shown only once.">
                    <div className="flex flex-wrap gap-2">
                      <Button loading={busy === "pair"} onClick={() => void credential("pair")}>Issue pairing code</Button>
                      <Button variant="danger" loading={busy === "rotate"} onClick={() => void credential("rotate")}>Rotate credential</Button>
                      <Button variant="danger" loading={busy === "revoke"} onClick={() => void credential("revoke")}>Revoke device</Button>
                    </div>
                  </Card>
                )}

                {can("kiosks.configure") && (
                  <Card title="Name and location">
                    <div className="grid gap-3 sm:grid-cols-2">
                      <Field label="Display name"><Input value={form?.name ?? k.name} onChange={(e) => setForm({ name: e.target.value, location: form?.location ?? k.location })} /></Field>
                      <Field label="Location"><Input value={form?.location ?? k.location} onChange={(e) => setForm({ name: form?.name ?? k.name, location: e.target.value })} /></Field>
                    </div>
                    <Button className="mt-3" variant="primary" disabled={!form} loading={busy === "cfg"} onClick={async () => { if (await confirm({ title: "Save name and location?", message: "Shown to customers and in reports.", confirmLabel: "Save", tone: "primary" })) { await patch(form!, "cfg"); setForm(null); } }}>Save</Button>
                  </Card>
                )}

                <section aria-label="Command history">
                  <h3 className="mb-2 text-sm font-semibold text-slate-900">Command history</h3>
                  {data.commands.length === 0 ? <p className="text-[13px] text-slate-500">No commands sent.</p> : (
                    <ul className="space-y-2">{data.commands.map((c: Row) => <li key={c.id} className="rounded-md border border-slate-200 p-3 text-[13px]"><div className="flex items-center justify-between gap-2"><span className="font-medium">{String(c.command).replace(/_/g, " ")}{c.printerId ? ` (${c.printerId})` : ""}</span><Badge tone={c.status === "succeeded" ? "good" : c.status === "failed" ? "bad" : c.status === "queued" ? "warn" : "info"} dot>{c.status === "queued" ? "Queued, awaiting agent" : c.status}</Badge></div><p className="text-xs text-slate-500">{c.requestedBy}, {relTime(c.createdAt)}{c.result ? `. ${c.result}` : ""}</p></li>)}</ul>
                  )}
                </section>
              </div>
            )}

            {tab === "logs" && (
              <div className="scroll-thin max-h-[50vh] overflow-y-auto rounded-lg border border-slate-200 bg-slate-50 p-3 font-mono text-xs leading-relaxed" tabIndex={0} aria-label="Kiosk log output">
                {data.logs.length === 0 ? <span className="text-slate-500">No logs received from this kiosk.</span> : data.logs.map((l: Row) => (
                  <div key={l.id} className={l.level === "error" ? "text-red-700" : l.level === "warn" ? "text-amber-800" : "text-slate-700"}><span className="text-slate-400">{dateTime(l.createdAt)}</span> [{l.level}] {l.message}</div>
                ))}
              </div>
            )}

            {tab === "connectivity" && (
              data.events.length === 0 ? <p className="text-[13px] text-slate-500">No connectivity events recorded.</p> : (
                <ul className="divide-y divide-slate-100 rounded-lg border border-slate-200">
                  {data.events.map((e: Row) => <li key={e.id} className="flex items-center justify-between gap-3 px-3 py-2.5 text-[13px]"><span className="flex items-center gap-2"><Badge tone={e.kind === "online" ? "good" : "bad"} dot>{e.kind === "online" ? "Came online" : "Went offline"}</Badge><span className="text-slate-400">{e.detail}</span></span><span className="text-xs text-slate-500">{dateTime(e.createdAt)}</span></li>)}
                </ul>
              )
            )}
          </div>
        )}
      </Modal>

      <Modal open={!!code} onClose={() => setCode(null)} title="Pairing code" size="sm" footer={<Button variant="primary" onClick={() => setCode(null)}>I have copied it</Button>}>
        {code && (
          <div className="space-y-3 text-[13px] text-slate-700">
            <p>Device <b className="font-mono">{code.deviceId}</b>. This code is shown once and expires {dateTime(code.expiresAt)}.</p>
            <p className="select-all rounded-md border border-slate-300 bg-slate-50 px-3 py-3 text-center font-mono text-lg tracking-widest text-slate-900">{code.code}</p>
            <p className="text-xs text-slate-500">{code.message}</p>
          </div>
        )}
      </Modal>
    </>
  );
}
