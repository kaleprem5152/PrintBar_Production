"use client";

import { useRouter, useSearchParams } from "next/navigation";
import { useEffect, useState } from "react";
import { NOTIFICATION_TYPES, SEVERITY, type Severity } from "@/lib/constants";
import { api, qs, useApi, useCan, useDebounced, useMe } from "@/lib/client";
import { pushRegistration, subscribeDevice, withTimeout } from "@/lib/push-client";
import { dateTime, relTime } from "@/lib/format";
import { AlertRow, type Row } from "../domain";
import { Badge, Button, Card, EmptyState, ErrorState, Field, FOCUS, Icon, Input, Modal, Notice, PageHeader, Pagination, SearchInput, Segmented, Select, Skeleton, StaleBanner, Tabs, Toggle, UpdatedAt, cx, toTone, usePage, useUi } from "../ui";

type Tab = "alerts" | "inbox" | "prefs";

export default function Notifications() {
  const sp = useSearchParams();
  const want = sp.get("tab");
  const [tab, setTab] = useState<Tab>(want === "inbox" || want === "prefs" ? want : "alerts");
  const { me } = useMe();
  return (
    <div className="space-y-4">
      <PageHeader title="Notifications and alerts" subtitle="Hardware alerts, event notifications and your delivery preferences" />
      <Tabs<Tab> label="Notification views" value={tab} onChange={setTab} tabs={[{ value: "alerts", label: "Hardware alerts", badge: me?.alerts.total || undefined }, { value: "inbox", label: "Notification centre", badge: me?.unread || undefined }, { value: "prefs", label: "Preferences" }]} />
      {tab === "alerts" && <Alerts initialSeverity={sp.get("severity") ?? ""} />}
      {tab === "inbox" && <Inbox />}
      {tab === "prefs" && <NotificationPrefs />}
    </div>
  );
}

function Alerts({ initialSeverity }: { initialSeverity: string }) {
  const [status, setStatus] = useState("active");
  const [severity, setSeverity] = useState(initialSeverity);
  const [q, setQ] = useState("");
  const dq = useDebounced(q);
  const [page, setPage] = usePage(JSON.stringify([status, severity, dq]));
  const { data, error, loading, refreshing, updatedAt, reload } = useApi<Row>(`/api/admin/alerts${qs({ status, severity, q: dq, page })}`, { interval: 10000 });
  const { reloadMe } = useMe();
  const can = useCan();
  const { toast } = useUi();
  const [resolving, setResolving] = useState<Row | null>(null);
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState<number | null>(null);
  const [open, setOpen] = useState<number | null>(null);

  const act = async (a: Row, action: string, n?: string) => {
    setBusy(a.id);
    try {
      const r = await api<Row>(`/api/admin/alerts/${a.id}`, { method: "POST", body: { action, note: n } });
      toast("success", r.message); setResolving(null); setNote(""); reload(); reloadMe();
    } catch (e) { toast("error", (e as Error).message); } finally { setBusy(null); }
  };
  const count = (sev: string) => (data?.counts ?? []).filter((c: Row) => c.status !== "resolved" && c.severity === sev).reduce((a: number, c: Row) => a + c.n, 0);

  if (error && !data) return <Card><ErrorState error={error} retry={reload} /></Card>;
  return (
    <div className="space-y-3">
      <div className="grid grid-cols-3 gap-3">
        {(["critical", "warning", "info"] as Severity[]).map((s) => (
          <button key={s} type="button" aria-pressed={severity === s} onClick={() => setSeverity(severity === s ? "" : s)}
            className={cx("rounded-lg border bg-white p-3 text-left", FOCUS, severity === s ? "border-blue-600 ring-2 ring-blue-600/20" : "border-slate-200 hover:border-slate-300")}>
            <p className="text-xs font-medium text-slate-500">{SEVERITY[s].label} (open)</p>
            <p className={cx("mt-1 text-xl font-semibold tabular", s === "critical" && count(s) > 0 ? "text-red-700" : "text-slate-900")}>{count(s)}</p>
          </button>
        ))}
      </div>
      <StaleBanner error={data ? error : null} updatedAt={updatedAt} retry={reload} />
      <Card padded={false}>
        <div className="flex flex-col gap-2 border-b border-slate-100 p-4 md:flex-row md:items-center">
          <Segmented label="Alert status" value={status} onChange={setStatus} options={[{ value: "active", label: "Active" }, { value: "resolved", label: "History" }, { value: "all", label: "All" }]} />
          <SearchInput value={q} onChange={setQ} placeholder="Search printer, kiosk or text" />
          <div className="md:ml-auto"><UpdatedAt updatedAt={updatedAt} refreshing={refreshing} onRefresh={reload} failed={!!error} /></div>
        </div>
        <div className="space-y-3 p-4">
          {loading && !data ? <div aria-busy="true"><Skeleton className="h-24" /></div> : !data?.rows.length ? (
            <EmptyState icon="checkCircle" title={status === "active" ? "No active alerts" : "No alerts found"} hint={status === "active" ? "No hardware condition is currently raised." : undefined} />
          ) : data.rows.map((a: Row) => (
            <AlertRow key={a.id} a={a}>
              {a.status === "resolved" && <p className="mt-1 text-xs text-slate-500">Resolved by {a.resolvedBy}, {relTime(a.resolvedAt)}{a.resolutionNote ? `: ${a.resolutionNote}` : ""}</p>}
              {a.status === "acknowledged" && <p className="mt-1 text-xs text-slate-500">Acknowledged by {a.acknowledgedBy}, {relTime(a.acknowledgedAt)}</p>}
              <button type="button" aria-expanded={open === a.id} onClick={() => setOpen(open === a.id ? null : a.id)} className={cx("mt-2 inline-flex min-h-9 items-center gap-1 rounded text-[13px] font-medium text-blue-700", FOCUS)}>
                {open === a.id ? "Hide" : "Suggested action"} <Icon name={open === a.id ? "chevronUp" : "chevronDown"} className="h-3.5 w-3.5" />
              </button>
              {open === a.id && (
                <div className="mt-1 rounded-md bg-white p-3 text-[13px] text-slate-700 ring-1 ring-slate-200">
                  <p className="font-medium text-slate-900">What to do</p>
                  <p className="mt-0.5">{a.suggestedAction ?? "No suggestion recorded."}</p>
                  <p className="mt-2 text-xs text-slate-500">Raised {dateTime(a.createdAt)}, source {a.source ?? "unknown"}{a.printerId ? `, printer ${a.printerId}` : ""}{a.kioskId ? `, kiosk ${a.kioskId}` : ""}</p>
                </div>
              )}
              {can("alerts.manage") && a.status !== "resolved" && (
                <div className="mt-3 flex flex-wrap gap-2">
                  {a.status === "open" && <Button size="sm" icon="check" loading={busy === a.id} onClick={() => act(a, "acknowledge")}>Acknowledge</Button>}
                  <Button size="sm" variant="primary" onClick={() => { setResolving(a); setNote(""); }}>Resolve</Button>
                </div>
              )}
              {can("alerts.manage") && a.status === "resolved" && <Button size="sm" className="mt-2" loading={busy === a.id} onClick={() => act(a, "reopen")}>Reopen</Button>}
            </AlertRow>
          ))}
        </div>
        {data && <Pagination page={data.page} size={data.size} total={data.total} onPage={setPage} />}
      </Card>
      <Modal open={!!resolving} onClose={() => setResolving(null)} title="Resolve alert" size="sm"
        footer={<><Button onClick={() => setResolving(null)}>Cancel</Button><Button variant="primary" loading={busy === resolving?.id} onClick={() => resolving && act(resolving, "resolve", note)}>Mark resolved</Button></>}>
        <p className="mb-3 text-[13px] text-slate-600">{resolving?.title}</p>
        <Field label="Resolution note" hint="Optional. Recorded in the alert history and the audit log."><Input value={note} onChange={(e) => setNote(e.target.value)} maxLength={200} placeholder="For example: cleared jam, test print OK" /></Field>
        <p className="mt-3 text-xs text-slate-500">If the hardware condition is still present, the next kiosk report raises the alert again.</p>
      </Modal>
    </div>
  );
}

function Inbox() {
  const [unread, setUnread] = useState(false);
  const [type, setType] = useState("");
  const [page, setPage] = usePage(JSON.stringify([unread, type]));
  const { data, error, loading, refreshing, updatedAt, reload } = useApi<Row>(`/api/admin/notifications${qs({ unread: unread ? 1 : "", type, page })}`, { interval: 15000 });
  const { reloadMe } = useMe();
  const router = useRouter();
  const { toast, confirm } = useUi();
  const [busy, setBusy] = useState(false);

  const markRead = async (n: Row) => {
    if (n.read) return;
    try { await api("/api/admin/notifications", { method: "POST", body: { action: "read", id: n.id } }); reload(); reloadMe(); } catch (e) { toast("error", (e as Error).message); }
  };
  const readAll = async () => {
    if (!(await confirm({ title: "Mark all notifications as read?", message: "Every unread notification on your account is marked read, including ones not shown on this page.", confirmLabel: "Mark all read", tone: "primary" }))) return;
    setBusy(true);
    try { await api("/api/admin/notifications", { method: "POST", body: { action: "read_all" } }); toast("success", "All notifications marked as read"); reload(); reloadMe(); } catch (e) { toast("error", (e as Error).message); } finally { setBusy(false); }
  };

  if (error && !data) return <Card><ErrorState error={error} retry={reload} /></Card>;
  return (
    <div className="space-y-3">
      <StaleBanner error={data ? error : null} updatedAt={updatedAt} retry={reload} />
      <Card padded={false}>
        <div className="flex flex-col gap-2 border-b border-slate-100 p-4 sm:flex-row sm:items-center">
          <Segmented label="Read state" value={unread ? "unread" : "all"} onChange={(v) => setUnread(v === "unread")} options={[{ value: "all", label: "All" }, { value: "unread", label: "Unread" }]} />
          <Select aria-label="Type" value={type} onChange={(e) => setType(e.target.value)} className="sm:w-56"><option value="">All types</option>{Object.entries(NOTIFICATION_TYPES).map(([k, v]) => <option key={k} value={k}>{v}</option>)}</Select>
          <div className="flex items-center gap-2 sm:ml-auto">
            <UpdatedAt updatedAt={updatedAt} refreshing={refreshing} onRefresh={reload} failed={!!error} />
            <Button size="sm" icon="check" loading={busy} onClick={readAll}>Mark all read</Button>
          </div>
        </div>
        {loading && !data ? <div className="p-4" aria-busy="true"><Skeleton className="h-16" /></div> : !data?.rows.length ? <EmptyState icon="bell" title={unread ? "You are all caught up" : "No notifications"} /> : (
          <ul className="divide-y divide-slate-100">
            {data.rows.map((n: Row) => (
              <li key={n.id}>
                <button type="button" aria-label={`${n.read ? "" : "Unread: "}${n.title}${n.link ? ". Opens the related page" : ""}`}
                  onClick={async () => { await markRead(n); if (typeof n.link === "string" && n.link.startsWith("/admin")) router.push(n.link); }}
                  className={cx("flex min-h-16 w-full items-start gap-3 px-4 py-3 text-left hover:bg-slate-50", FOCUS, !n.read && "bg-blue-50/50")}>
                  <span className={cx("mt-1.5 h-2 w-2 shrink-0 rounded-full", n.read ? "bg-transparent" : "bg-blue-600")} aria-hidden />
                  <span className="min-w-0 flex-1">
                    <span className="flex flex-wrap items-center gap-2"><span className={cx("text-[13px] text-slate-900", !n.read && "font-semibold")}>{n.title}</span><Badge tone={toTone(SEVERITY[n.severity as Severity]?.tone)}>{NOTIFICATION_TYPES[n.type] ?? n.type}</Badge></span>
                    {n.body && <span className="mt-0.5 block text-[13px] text-slate-600">{n.body}</span>}
                    <span className="mt-0.5 block text-xs text-slate-500">{relTime(n.createdAt)}</span>
                  </span>
                  {n.link && <Icon name="chevronRight" className="mt-1 h-4 w-4 text-slate-400" />}
                </button>
              </li>
            ))}
          </ul>
        )}
        {data && <Pagination page={data.page} size={data.size} total={data.total} onPage={setPage} />}
      </Card>
    </div>
  );
}

type PushSupport = { perm: NotificationPermission | "unsupported"; endpoint: string | null | undefined };

function PushCard({ onRegistered }: { onRegistered: () => void }) {
  const { data, error, reload } = useApi<Row>("/api/admin/push");
  const { toast } = useUi();
  const [st, setSt] = useState<PushSupport>({ perm: "default", endpoint: undefined });
  const [busy, setBusy] = useState(false);
  const [testing, setTesting] = useState(false);

  useEffect(() => {
    let alive = true;
    const done = (s: PushSupport) => { if (alive) setSt(s); };
    if (!("Notification" in window) || !("serviceWorker" in navigator) || !("PushManager" in window)) { done({ perm: "unsupported", endpoint: null }); return; }
    const perm = Notification.permission;
    pushRegistration().then((r) => r.pushManager.getSubscription()).then((s) => done({ perm, endpoint: s?.endpoint ?? null })).catch(() => done({ perm, endpoint: null }));
    return () => { alive = false; };
  }, []);
  const { perm, endpoint } = st;
  // Registered means both sides know it: the browser can hold a subscription the server never stored or has dropped.
  const subscribed = endpoint === undefined || (endpoint && !data) ? null : !!endpoint && data!.endpoints.includes(endpoint);

  const enable = async () => {
    setBusy(true);
    try {
      if (!data?.vapidPublicKey) throw new Error("The backend has no VAPID keys configured, so push cannot be enabled yet.");
      const p = await Notification.requestPermission();
      setSt((s) => ({ ...s, perm: p }));
      if (p !== "granted") throw new Error("Permission was not granted. Allow notifications in your browser settings.");
      const sub = await subscribeDevice(data.vapidPublicKey);
      await api("/api/admin/push", { method: "POST", body: { subscription: sub.toJSON() } });
      setSt((s) => ({ ...s, endpoint: sub.endpoint }));
      toast("success", "This device is registered for push");
      reload();
      onRegistered();
    } catch (e) { toast("error", (e as Error).message); } finally { setBusy(false); }
  };
  const disable = async () => {
    setBusy(true);
    try {
      const reg = await pushRegistration();
      const sub = await reg.pushManager.getSubscription();
      if (sub) { await api("/api/admin/push", { method: "DELETE", body: { endpoint: sub.endpoint } }); await sub.unsubscribe(); }
      setSt((s) => ({ ...s, endpoint: null }));
      toast("info", "Push disabled on this device");
      reload();
    } catch (e) { toast("error", (e as Error).message); } finally { setBusy(false); }
  };

  const sendTest = async () => {
    setTesting(true);
    try { const r = await withTimeout(api<Row>("/api/admin/push", { method: "POST", body: { action: "test" } }), 30_000, "The server did not answer. Try again."); toast("success", r.message); } catch (e) { toast("error", (e as Error).message); reload(); } finally { setTesting(false); }
  };

  const active = subscribed && data?.backendConfigured && perm === "granted";
  const steps: [string, boolean, string][] = [
    ["Browser supports push", perm !== "unsupported", perm === "unsupported" ? "Not supported here. On iPhone, add PrintBar Admin to the Home Screen first (iOS 16.4 or later)." : "Supported"],
    ["Backend push sender configured", !!data?.backendConfigured, data ? (data.backendConfigured ? "VAPID keys present" : "Needs VAPID_PUBLIC_KEY and VAPID_PRIVATE_KEY on the server") : error ? "Could not check" : "Checking"],
    ["Notification permission", perm === "granted", perm === "granted" ? "Granted" : perm === "denied" ? "Blocked in browser settings" : "Not requested yet"],
    ["This device registered", !!subscribed, subscribed === null ? "Checking" : subscribed ? "Registered" : "Not registered"],
  ];
  return (
    <Card title="Mobile push notifications" action={active ? <Badge tone="good" dot>Active</Badge> : <Badge>Not active</Badge>}>
      <ul className="space-y-2.5">
        {steps.map(([t, ok, d]) => (
          <li key={t} className="flex items-start gap-3 text-[13px]">
            <Icon name={ok ? "checkCircle" : "xCircle"} className={cx("mt-0.5 h-4 w-4", ok ? "text-emerald-600" : "text-slate-400")} />
            <div><p className="font-medium text-slate-800">{t}</p><p className="text-slate-500">{d}</p></div>
          </li>
        ))}
      </ul>
      {subscribed && data && !data.backendConfigured && <div className="mt-3"><Notice tone="warn" title="Registered, but not delivering">Push stays inactive until the server has its VAPID keys. No notifications will arrive yet.</Notice></div>}
      <div className="mt-4">
        {!subscribed
          ? <Button variant="primary" icon="bell" loading={busy} disabled={perm === "unsupported" || perm === "denied" || !data?.backendConfigured} onClick={enable}>Enable push on this device</Button>
          : <div className="flex flex-wrap gap-2">
              <Button variant="primary" icon="bell" loading={testing} disabled={!data?.backendConfigured} onClick={sendTest}>Send a test</Button>
              <Button loading={busy} onClick={disable}>Disable on this device</Button>
            </div>}
      </div>
      <p className="mt-2 text-xs text-slate-500">{data?.deviceCount ?? 0} device(s) registered on your account.</p>
    </Card>
  );
}

export function NotificationPrefs() {
  const { data, error, reload } = useApi<Row>("/api/admin/notifications?size=1");
  if (error && !data) return <Card><ErrorState error={error} retry={reload} /></Card>;
  if (!data) return <Skeleton className="h-64" />;
  // Keyed by the saved values so a reload after saving resets the draft to what the server stored.
  return <PrefsForm key={JSON.stringify(data.prefs)} saved={data.prefs} reload={reload} />;
}

function PrefsForm({ saved, reload }: { saved: Row; reload: () => void }) {
  const [p, setP] = useState<Row>(saved);
  const [busy, setBusy] = useState(false);
  const { toast } = useUi();
  const dirty = JSON.stringify(p) !== JSON.stringify(saved);
  const save = async () => {
    setBusy(true);
    try { const r = await api<Row>("/api/admin/notifications", { method: "POST", body: { action: "save_prefs", prefs: p } }); toast("success", r.message); reload(); } catch (e) { toast("error", (e as Error).message); } finally { setBusy(false); }
  };
  // The server turns the push preference on with the device. Unsaved edits stay in the form instead of being reloaded away.
  const onRegistered = () => { if (dirty) setP((d) => ({ ...d, push: true })); else reload(); };
  return (
    <div className="grid gap-4 lg:grid-cols-2">
      <div className="space-y-4">
        <Card title="Delivery">
          <Toggle checked={p.inApp} onChange={(v) => setP({ ...p, inApp: v })} label="In-dashboard notifications" hint="Bell icon, notification centre and unread badges" />
          <Toggle checked={p.push} onChange={(v) => setP({ ...p, push: v })} label="Mobile push notifications" hint="Wanted on my devices (needs the push card to show Active)" />
          <div className="mt-2"><Field label="Minimum severity"><Select value={p.minSeverity} onChange={(e) => setP({ ...p, minSeverity: e.target.value })}><option value="info">Everything</option><option value="warning">Warnings and critical</option><option value="critical">Critical only</option></Select></Field></div>
        </Card>
        <Card title="Notify me about">
          <div className="divide-y divide-slate-100">
            {Object.entries(NOTIFICATION_TYPES).map(([k, label]) => <Toggle key={k} checked={!!p.types[k]} onChange={(v) => setP({ ...p, types: { ...p.types, [k]: v } })} label={label} />)}
          </div>
        </Card>
        <div className="flex gap-2">
          <Button variant="primary" loading={busy} disabled={!dirty} onClick={save}>Save preferences</Button>
          <Button disabled={!dirty || busy} onClick={() => setP(saved)}>Discard</Button>
        </div>
      </div>
      <PushCard onRegistered={onRegistered} />
    </div>
  );
}
