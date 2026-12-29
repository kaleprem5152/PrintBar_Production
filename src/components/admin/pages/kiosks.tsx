"use client";

import Link from "next/link";
import { useMemo, useState } from "react";
import { api, useApi, useCan } from "@/lib/client";
import { dateTime, relTime } from "@/lib/format";
import { CommandList, KioskBadge, PrinterBadge, type Row } from "../domain";
import { buildFanOverrideBody, classifyFreshness, extractThermal, FAN_OVERRIDE_MINUTES } from "../logic";
import { Badge, Button, Card, cx, EmptyState, ErrorState, Field, Freshness, Input, KV, Modal, MoreDetails, Notice, PageHeader, Select, Skeleton, StaleBanner, Tabs, Toggle, UpdatedAt, useNow, useUi } from "../ui";

const UNAVAILABLE = <span className="text-mute">Not known</span>;
/** Thermal reports ride the heartbeat; older than this (about 3 missed beats) is shown as stale, using the report's own telemetryAt. */
const THERMAL_STALE_MS = 90_000;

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

  return (
    <div className="space-y-6">
      <PageHeader title="Kiosks" subtitle="See if each kiosk is working. You can stop it, close it for repair or check it from here." actions={<UpdatedAt updatedAt={updatedAt} refreshing={refreshing} onRefresh={() => { reload(); alertsApi.reload(); }} failed={!!error} />} />
      <StaleBanner error={error} updatedAt={updatedAt} retry={reload} />
      {loading && !data ? <Skeleton className="h-72 rounded-[24px]" /> : !data?.kiosks.length ? (
        <Card><EmptyState icon="kiosk" title="No kiosk yet" hint="It appears here once your kiosk is installed and connected." /></Card>
      ) : (
        <div className={cx("grid gap-5", data.kiosks.length > 1 && "lg:grid-cols-2")}>
          {(data.kiosks as Row[]).map((k) => {
            const t = extractThermal(k);
            const temp = t?.cabinetTempC ?? k.piTempC;
            return (
              <Card key={k.id}>
                <div className="flex flex-wrap items-start justify-between gap-x-4 gap-y-2">
                  <div className="min-w-0">
                    <h2 className="text-[24px] font-semibold leading-tight tracking-tight text-ink">{k.name}</h2>
                    <p className="mt-1 text-[15.5px] text-mute">{k.location}</p>
                  </div>
                  <KioskBadge s={k.status} />
                </div>
                {!k.online && k.enabled && <div className="mt-4"><Notice tone="bad" title="This kiosk is not connected">Check that it has power and internet. It connects again on its own.</Notice></div>}
                {t?.fault && <div className="mt-4"><Notice tone="bad" title="Cooling problem">{t.fault.replace(/_/g, " ")}</Notice></div>}
                <dl className="mt-6 grid grid-cols-2 gap-x-4 gap-y-5 sm:grid-cols-4">
                  <KV label="Last seen"><Freshness at={k.lastHeartbeat} nowMs={now} serverOnline={k.online} /></KV>
                  <KV label="Temperature inside">{temp == null ? "Not known" : `${temp}°C`}</KV>
                  <KV label="Fan">{fanWord(t?.fanState)}</KV>
                  {can("overview.view") && <KV label="Alerts">{alertsByKiosk[k.id] ? <Link href="/admin/notifications" className="font-semibold text-bad underline underline-offset-2">{alertsByKiosk[k.id]} open</Link> : "None"}</KV>}
                </dl>
                {(k.printers as Row[]).length > 0 && (
                  <ul className="mt-6 divide-y divide-line/70 border-t border-line/70">
                    {(k.printers as Row[]).map((p) => <li key={p.id} className="flex items-center justify-between gap-3 py-3.5 text-[15.5px]"><span className="min-w-0 font-medium">{p.name}</span><PrinterBadge s={p.live} /></li>)}
                  </ul>
                )}
                <Button className="mt-5" variant="primary" onClick={() => setOpenId(k.id)}>Open controls</Button>
              </Card>
            );
          })}
        </div>
      )}
      <KioskDetail id={openId} listRow={openId ? (data?.kiosks as Row[] | undefined)?.find((x) => x.id === openId) : undefined} onClose={() => setOpenId(null)} onChanged={reload} />
    </div>
  );
}

const fanWord = (f: string | null | undefined) => (f === "on" ? "Running" : f === "off" ? "Resting" : f ?? "Not known");

type Tab = "controls" | "health" | "history" | "advanced";
type Code = { deviceId: string; code: string; expiresAt: string; message: string };

function KioskDetail({ id, listRow, onClose, onChanged }: { id: string | null; listRow?: Row; onClose: () => void; onChanged: () => void }) {
  const { data, error, reload } = useApi<Row>(id ? `/api/admin/kiosks/${id}` : null, { interval: id ? 10000 : undefined });
  const [tab, setTab] = useState<Tab>("controls");
  const [busy, setBusy] = useState<string | null>(null);
  const [form, setForm] = useState<{ name: string; location: string } | null>(null);
  const [code, setCode] = useState<Code | null>(null);
  const { toast, confirm } = useUi();
  const can = useCan();
  const k = data?.kiosk;
  const now = useNow();
  // GET /api/admin/kiosks/[id] returns kiosk.thermal (same shape as the list endpoint); the list row is only a fallback while it loads.
  const thermal = extractThermal(k) ?? extractThermal(listRow);
  const thermalFresh = thermal ? classifyFreshness(thermal.telemetryAt, now, THERMAL_STALE_MS) : null;
  const [fanForm, setFanForm] = useState<{ state: "on" | "off"; minutes: number } | null>(null);
  const queuedFan = ((data?.commands ?? []) as Row[]).filter((c) => c.status === "queued" && (c.command === "fan_override" || c.command === "fan_auto"));

  const done = async (r: Row) => { toast("success", r.message); await reload(); onChanged(); };
  const patch = async (body: Row, key: string) => {
    setBusy(key);
    try { await done(await api<Row>(`/api/admin/kiosks/${id}`, { method: "PATCH", body })); } catch (e) { toast("error", (e as Error).message); } finally { setBusy(null); }
  };
  const cmd = async (command: string, opts: { title: string; message: string; danger?: boolean }, needsServerConfirm: boolean) => {
    if (!(await confirm({ title: opts.title, message: opts.message, confirmLabel: "Yes, do it", tone: opts.danger ? "danger" : "primary" }))) return;
    setBusy(command);
    try { await done(await api<Row>(`/api/admin/kiosks/${id}`, { method: "POST", body: { command, confirm: needsServerConfirm } })); } catch (e) { toast("error", (e as Error).message); } finally { setBusy(null); }
  };
  const fanOverride = async () => {
    if (!fanForm) return;
    const body = buildFanOverrideBody(fanForm.state, fanForm.minutes);
    if (!body) { toast("error", "Choose on or off, and 1 to 30 minutes."); return; }
    const off = body.state === "off";
    const ok = await confirm({
      title: off ? `Turn the fan off for ${fanForm.minutes} min?` : `Turn the fan on for ${fanForm.minutes} min?`,
      message: (
        <div className="space-y-2">
          <p>After {fanForm.minutes} minute{fanForm.minutes > 1 ? "s" : ""} the fan goes back to automatic. It also turns on by itself if an order is printing or the computer reaches 65°C.</p>
          <p>It starts when the kiosk next checks in.</p>
          {off && <p className="font-medium text-bad">With the fan off, the kiosk can get too hot.</p>}
        </div>
      ),
      confirmLabel: off ? "Turn fan off" : "Turn fan on",
      tone: off ? "danger" : "primary",
      requireText: off ? "off" : undefined,
    });
    if (!ok) return;
    setBusy("fan_override");
    try { await done(await api<Row>(`/api/admin/kiosks/${id}`, { method: "POST", body })); setFanForm(null); } catch (e) { toast("error", (e as Error).message); } finally { setBusy(null); }
  };
  const fanAuto = async () => {
    if (!(await confirm({ title: "Fan back to automatic?", message: "The kiosk decides again when the fan runs.", confirmLabel: "Yes, automatic", tone: "primary" }))) return;
    setBusy("fan_auto");
    try { await done(await api<Row>(`/api/admin/kiosks/${id}`, { method: "POST", body: { command: "fan_auto" } })); } catch (e) { toast("error", (e as Error).message); } finally { setBusy(null); }
  };
  const credential = async (kind: "pair" | "rotate" | "revoke") => {
    const meta = {
      pair: { title: "Make a connection code?", message: "The code works once, for 15 minutes, and is shown only once. Type it on the kiosk computer.", label: "Make code", danger: false },
      rotate: { title: "Renew the kiosk key?", message: "You get a new code. The kiosk keeps working with the old key until the new code is typed in.", label: "Renew key", danger: true },
      revoke: { title: `Disconnect ${k.name}?`, message: "The kiosk stops working right away. Customers cannot print until you connect it again with a new code.", label: "Disconnect kiosk", danger: true },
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

  const control = can("kiosks.control");
  const configure = can("kiosks.configure");
  const h3 = "mb-3 text-[17px] font-semibold text-ink";

  return (
    <>
      <Modal open={!!id} onClose={onClose} title={k?.name ?? "Kiosk"} size="lg">
        {error && !data ? <ErrorState error={error} retry={reload} /> : !k ? <Skeleton className="h-64" /> : (
          <div className="pb-2">
            <div className="mb-3 flex flex-wrap items-center gap-x-4 gap-y-1"><KioskBadge s={k.status} /><span className="text-[15px] text-mute">{k.location}</span></div>
            {!k.online && k.enabled && <div className="mb-4"><Notice tone="bad" title="This kiosk is not connected">Anything you change here reaches it when it connects again. The numbers are from the last time it was connected.</Notice></div>}
            <Tabs<Tab> label="Kiosk sections" value={tab} onChange={setTab} tabs={[{ value: "controls", label: "Controls" }, { value: "health", label: "Health" }, { value: "history", label: "Connection" }, { value: "advanced", label: "For technicians" }]} />

            {tab === "controls" && (
              <div className="space-y-7">
                <div className="divide-y divide-line/70">
                  <Toggle checked={!k.printingPaused} disabled={!control || busy === "printingPaused"} label="Printing" hint="When off, the kiosk stays on but does not print"
                    onChange={async (on) => { if (!(await confirm({ title: on ? "Start printing again?" : "Stop printing?", message: on ? undefined : "Customers cannot print here until you start it again.", confirmLabel: on ? "Start printing" : "Stop printing", tone: on ? "primary" : "danger" }))) return; void patch({ printingPaused: !on }, "printingPaused"); }} />
                  <Toggle checked={k.maintenance} disabled={!control || busy === "maintenance"} label="Closed for repair" hint="The screen tells customers and takes no new orders"
                    onChange={async (v) => { if (!(await confirm({ title: v ? "Close for repair?" : "Open again?", message: v ? "The kiosk takes no new orders until you open it again." : "The kiosk takes orders again.", confirmLabel: v ? "Close for repair" : "Open", tone: v ? "danger" : "primary" }))) return; void patch({ maintenance: v, confirm: true }, "maintenance"); }} />
                  <Toggle checked={k.enabled} disabled={!configure || busy === "enabled"} label="Kiosk in use" hint="Switch off only if you are not using this kiosk any more"
                    onChange={async (v) => { if (!v && !(await confirm({ title: `Switch off ${k.name}?`, message: "Customers cannot print here until you switch it on again.", confirmLabel: "Switch off", tone: "danger", requireText: k.id }))) return; void patch({ enabled: v, confirm: true }, "enabled"); }} />
                </div>
                {(!configure || !control) && <p className="text-[15px] text-mute">Some switches are locked for your account. Ask an admin.</p>}

                <section aria-label="Fix a problem">
                  <h3 className={h3}>Fix a problem</h3>
                  <div className="grid gap-2 sm:grid-cols-2">
                    <Button icon="search" disabled={!control} loading={busy === "run_diagnostics"} onClick={() => void cmd("run_diagnostics", { title: "Check for problems?", message: "The kiosk checks itself and sends the result. Nothing changes." }, false)}>Check for problems</Button>
                    <Button icon="refresh" disabled={!control} loading={busy === "restart_print_service"} onClick={() => void cmd("restart_print_service", { title: "Restart printing?", message: "Do this if printers are stuck. An order that is printing now may fail.", danger: true }, true)}>Restart printing</Button>
                    <Button icon="power" disabled={!control} loading={busy === "restart_agent"} onClick={() => void cmd("restart_agent", { title: "Restart the kiosk software?", message: "It takes a few seconds. An order that is printing now may fail.", danger: true }, true)}>Restart kiosk software</Button>
                  </div>
                  <p className="mt-3 text-[14.5px] text-mute">It happens when the kiosk next checks in. The result shows below.</p>
                  <div className="mt-3"><CommandList rows={(data.commands as Row[]).slice(0, 5)} /></div>
                </section>

                {configure && (
                  <section aria-label="Name and place">
                    <h3 className={h3}>Name and place</h3>
                    <div className="grid gap-4 sm:grid-cols-2">
                      <Field label="Kiosk name"><Input value={form?.name ?? k.name} onChange={(e) => setForm({ name: e.target.value, location: form?.location ?? k.location })} /></Field>
                      <Field label="Place"><Input value={form?.location ?? k.location} onChange={(e) => setForm({ name: form?.name ?? k.name, location: e.target.value })} /></Field>
                    </div>
                    <Button className="mt-4" variant="primary" disabled={!form} loading={busy === "cfg"} onClick={async () => { if (await confirm({ title: "Save the name and place?", message: "Customers see these.", confirmLabel: "Save", tone: "primary" })) { await patch(form!, "cfg"); setForm(null); } }}>Save</Button>
                  </section>
                )}
              </div>
            )}

            {tab === "health" && (
              <div className="space-y-7">
                {thermal?.fault && <Notice tone="bad" title="Cooling problem">{thermal.fault.replace(/_/g, " ")}</Notice>}
                {thermal?.board?.fault && thermal.board.fault !== thermal.fault && <Notice tone="bad" title="Paper flap or roller problem">{thermal.board.fault.replace(/_/g, " ")}</Notice>}
                {thermal && thermalFresh?.state !== "current" && <Notice tone="warn" title="Old temperature reading">{thermalFresh?.state === "stale" ? `The last one came ${relTime(thermal.telemetryAt)}.` : "The kiosk did not say when it measured."} The fan and temperature may be different now.</Notice>}
                <dl className="grid grid-cols-2 gap-x-4 gap-y-5 md:grid-cols-3">
                  <KV label="Last seen">{k.lastHeartbeat ? relTime(k.lastHeartbeat, now) : "Never"}</KV>
                  <KV label="Connected, last 30 days">{data.uptime30d == null ? UNAVAILABLE : `${data.uptime30d.toFixed(1)}% of the time`}</KV>
                  <KV label="Internet">{k.networkType ? String(k.networkType).replace(/^wifi$/i, "Wi-Fi").replace(/^ethernet$/i, "Cable") : UNAVAILABLE}</KV>
                  <KV label="Temperature inside">{thermal?.cabinetTempC != null ? `${thermal.cabinetTempC}°C` : UNAVAILABLE}</KV>
                  <KV label="Computer temperature">{(thermal?.cpuTempC ?? k.piTempC ?? null) != null ? `${thermal?.cpuTempC ?? k.piTempC}°C` : UNAVAILABLE}</KV>
                  <KV label="Power backup">{k.upsStatus ? String(k.upsStatus).replace(/_/g, " ") : UNAVAILABLE}</KV>
                </dl>
                <section aria-label="Fan">
                  <h3 className={h3}>Fan</h3>
                  <p className="text-[15.5px] text-ink/80">{fanWord(thermal?.fanState)}{thermal?.controlMode === "override" ? ", set by hand" : thermal?.controlMode === "auto" ? ", automatic" : ""}</p>
                  {queuedFan.length > 0 && <div className="mt-3"><Notice tone="warn" title="Waiting for the kiosk">Your fan change is sent. It starts when the kiosk next checks in.</Notice></div>}
                  {control ? (
                    <div className="mt-4 flex flex-wrap gap-2">
                      <Button size="sm" disabled={busy === "fan_override"} onClick={() => setFanForm({ state: "on", minutes: 5 })}>Set the fan by hand</Button>
                      <Button size="sm" loading={busy === "fan_auto"} onClick={() => void fanAuto()}>Back to automatic</Button>
                    </div>
                  ) : <p className="mt-2 text-[14.5px] text-mute">Your account cannot change the fan.</p>}
                </section>
                <section aria-label="Printers">
                  <h3 className={h3}>Printers in this kiosk</h3>
                  {data.printers.length === 0 ? <p className="text-[15px] text-mute">None connected yet.</p> : <ul className="divide-y divide-line/70">{data.printers.map((p: Row) => <li key={p.id} className="flex items-center justify-between gap-3 py-3 text-[15.5px]"><span className="font-medium">{p.name}</span><PrinterBadge s={p.live} /></li>)}</ul>}
                </section>
              </div>
            )}

            {tab === "history" && (
              data.events.length === 0 ? <p className="text-[15px] text-mute">Nothing recorded yet.</p> : (
                <ul className="divide-y divide-line/70">
                  {data.events.map((e: Row) => <li key={e.id} className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 py-3 text-[15px]"><Badge tone={e.kind === "online" ? "good" : "bad"} status>{e.kind === "online" ? "Connected" : "Lost connection"}</Badge><span className="text-mute">{dateTime(e.createdAt)}</span>{e.detail && <span className="w-full text-[14px] text-mute">{e.detail}</span>}</li>)}
                </ul>
              )
            )}

            {tab === "advanced" && (
              <div className="space-y-6">
                <dl className="grid grid-cols-2 gap-x-4 gap-y-4 md:grid-cols-3">
                  <KV label="Kiosk code" mono>{k.id}</KV>
                  <KV label="Software version">{k.softwareVersion ? `v${k.softwareVersion}` : UNAVAILABLE}</KV>
                  <KV label="Network address" mono>{k.ipAddress ?? "Not known"}</KV>
                  <KV label="CPU load">{k.piCpuPct != null ? `${k.piCpuPct}%` : UNAVAILABLE}</KV>
                  <KV label="Memory used">{k.piMemPct != null ? `${k.piMemPct}%` : UNAVAILABLE}</KV>
                  <KV label="Disk used">{k.diskPct != null ? `${k.diskPct}%` : UNAVAILABLE}</KV>
                </dl>
                {thermal ? (
                  <section aria-label="Cooling details">
                    <h3 className={h3}>Cooling</h3>
                    <dl className="grid grid-cols-2 gap-x-4 gap-y-4 md:grid-cols-3">
                      <KV label="Fan follows">{thermal.tempSource === "cabinet_ds18b20" ? "Cabinet sensor (DS18B20)" : thermal.tempSource === "control_board" ? "Control board" : thermal.tempSource === "cpu" ? "CPU temperature" : UNAVAILABLE}</KV>
                      <KV label="Mode">{thermal.controlMode ?? UNAVAILABLE}</KV>
                      <KV label="Last change">{thermal.lastTransitionAt ? `${dateTime(thermal.lastTransitionAt)}${thermal.lastTransitionReason ? `, ${thermal.lastTransitionReason}` : ""}` : UNAVAILABLE}</KV>
                      <KV label="Printing now">{thermal.activeJob === true ? "Yes" : thermal.activeJob === false ? "No" : thermal.activeJob ?? UNAVAILABLE}</KV>
                      <KV label="Measured">{thermal.telemetryAt ? relTime(thermal.telemetryAt) : UNAVAILABLE}</KV>
                    </dl>
                    <p className="mt-2 text-[14px] text-mute">Fan state is the relay command, not measured airflow.</p>
                  </section>
                ) : <Notice tone="neutral">This kiosk has not sent a cooling report yet.</Notice>}
                {thermal?.board && (
                  <section aria-label="Control board">
                    <h3 className={h3}>Control board</h3>
                    <dl className="grid grid-cols-2 gap-x-4 gap-y-4 md:grid-cols-3">
                      <KV label="Board">{thermal.board.connected ? `Connected${thermal.board.firmware ? ` (firmware ${thermal.board.firmware})` : ""}` : "Not connected"}</KV>
                      <KV label="Printer temperature">{thermal.board.printerTempC != null ? `${thermal.board.printerTempC}°C` : UNAVAILABLE}</KV>
                      <KV label="Humidity">{thermal.board.airHumidityPct != null ? `${thermal.board.airHumidityPct}%` : UNAVAILABLE}</KV>
                      <KV label="Paper flap">{thermal.board.flap ? (thermal.board.flap === "off" ? "Not set up" : thermal.board.flap.replace(/_/g, " ")) : UNAVAILABLE}</KV>
                      <KV label="Paper in the tray">{thermal.board.paper == null ? UNAVAILABLE : thermal.board.paper ? "Yes" : "No"}</KV>
                      <KV label="Roller">{thermal.board.rollerOn == null ? UNAVAILABLE : thermal.board.rollerOn ? "Running" : "Stopped"}</KV>
                    </dl>
                  </section>
                )}
                {configure && (
                  <section aria-label="Kiosk key">
                    <h3 className={h3}>Kiosk key</h3>
                    <p className="mb-3 text-[15px] text-ink/70">Needed only when a kiosk computer is installed or replaced.</p>
                    <div className="flex flex-wrap gap-2">
                      <Button size="sm" loading={busy === "pair"} onClick={() => void credential("pair")}>Make connection code</Button>
                      <Button size="sm" loading={busy === "rotate"} onClick={() => void credential("rotate")}>Renew key</Button>
                      <Button size="sm" className="text-bad" loading={busy === "revoke"} onClick={() => void credential("revoke")}>Disconnect kiosk</Button>
                    </div>
                  </section>
                )}
                <MoreDetails label="Everything sent to this kiosk"><CommandList rows={data.commands} /></MoreDetails>
                <MoreDetails label="Kiosk log">
                  <div className="scroll-thin max-h-[50vh] overflow-y-auto font-mono text-[13.5px] leading-relaxed" tabIndex={0} aria-label="Kiosk log output">
                    {data.logs.length === 0 ? <span className="text-mute">Nothing received yet.</span> : data.logs.map((l: Row) => (
                      <div key={l.id} className={cx("break-words", l.level === "error" ? "text-bad" : l.level === "warn" ? "text-warn-strong" : "text-ink/80")}><span className="text-mute">{dateTime(l.createdAt)}</span> [{l.level}] {l.message}</div>
                    ))}
                  </div>
                </MoreDetails>
              </div>
            )}
          </div>
        )}
      </Modal>

      <Modal open={!!fanForm && !!id} onClose={() => setFanForm(null)} title="Set the fan by hand" size="sm"
        footer={<><Button onClick={() => setFanForm(null)}>Cancel</Button><Button variant={fanForm?.state === "off" ? "danger" : "primary"} loading={busy === "fan_override"} onClick={() => void fanOverride()}>Continue</Button></>}>
        {fanForm && (
          <div className="space-y-3">
            <Field label="Fan"><Select value={fanForm.state} onChange={(e) => setFanForm({ ...fanForm, state: e.target.value === "off" ? "off" : "on" })}><option value="on">On</option><option value="off">Off</option></Select></Field>
            <Field label="For how long"><Select value={fanForm.minutes} onChange={(e) => setFanForm({ ...fanForm, minutes: Number(e.target.value) })}>{FAN_OVERRIDE_MINUTES.map((m) => <option key={m} value={m}>{m} minute{m > 1 ? "s" : ""}</option>)}</Select></Field>
            <p className="text-[14.5px] text-mute">After that it goes back to automatic.</p>
          </div>
        )}
      </Modal>

      <Modal open={!!code} onClose={() => setCode(null)} title="Connection code" size="sm" footer={<Button variant="primary" onClick={() => setCode(null)}>I have copied it</Button>}>
        {code && (
          <div className="space-y-3 text-[15px] text-ink/80">
            <p>For kiosk <b className="font-mono">{code.deviceId}</b>. You see this code only once. It works until {dateTime(code.expiresAt)}.</p>
            <p className="select-all rounded-xl border border-line bg-paper px-3 py-3 text-center font-mono text-lg tracking-widest text-ink">{code.code}</p>
            <p className="text-[13.5px] text-mute">{code.message}</p>
          </div>
        )}
      </Modal>
    </>
  );
}
