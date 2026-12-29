"use client";

import { useRouter, useSearchParams } from "next/navigation";
import { useEffect, useState } from "react";
import { ALERT_TYPES, NOTIFICATION_TYPES, SEVERITY, type Severity } from "@/lib/constants";
import { api, qs, useApi, useCan, useDebounced, useMe } from "@/lib/client";
import { pushRegistration, subscribeDevice, withTimeout } from "@/lib/push-client";
import { relTime } from "@/lib/format";
import { AlertRow, type Row } from "../domain";
import { Badge, Button, Card, EmptyState, ErrorState, Field, FOCUS, Icon, Input, Modal, Notice, PageHeader, Pagination, SearchInput, Segmented, Select, Skeleton, StaleBanner, Tabs, Toggle, UpdatedAt, cx, usePage, useUi } from "../ui";

type Tab = "alerts" | "inbox" | "prefs";

export default function Notifications() {
  const sp = useSearchParams();
  const want = sp.get("tab");
  const [tab, setTab] = useState<Tab>(want === "inbox" || want === "prefs" ? want : "alerts");
  const { me } = useMe();
  return (
    <div className="space-y-6">
      <PageHeader title="Alerts" subtitle="Problems at your kiosk, and messages about your orders." />
      <Tabs<Tab> label="Sections" value={tab} onChange={setTab} tabs={[{ value: "alerts", label: "Problems", badge: me?.alerts.total || undefined }, { value: "inbox", label: "Messages", badge: me?.unread || undefined }, { value: "prefs", label: "Choose alerts" }]} />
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
    <div className="space-y-5">
      <StaleBanner error={data ? error : null} updatedAt={updatedAt} retry={reload} />
      <div className="flex flex-col gap-3 md:flex-row md:items-center">
        <Segmented label="Show" value={status} onChange={setStatus} options={[{ value: "active", label: "Now" }, { value: "resolved", label: "Fixed" }, { value: "all", label: "All" }]} />
        <SearchInput value={q} onChange={setQ} placeholder="Search alerts" />
        <Select aria-label="How serious" value={severity} onChange={(e) => setSeverity(e.target.value)} className="md:w-60">
          <option value="">All levels</option>
          {(["critical", "warning", "info"] as Severity[]).map((s) => <option key={s} value={s}>{SEVERITY[s].label} ({count(s)} now)</option>)}
        </Select>
        <div className="md:ml-auto"><UpdatedAt updatedAt={updatedAt} refreshing={refreshing} onRefresh={reload} failed={!!error} /></div>
      </div>
      {loading && !data ? <Skeleton className="h-40 rounded-[24px]" /> : !data?.rows.length ? (
        <Card><EmptyState icon="checkCircle" title={status === "active" ? "Everything is fine" : "No alerts here"} hint={status === "active" ? "There is nothing to fix right now." : undefined} /></Card>
      ) : (
        <ul className="space-y-4">
          {data.rows.map((a: Row) => (
            <li key={a.id}><Card>
              <AlertRow a={a}>
                {a.status !== "resolved" && (ALERT_TYPES[a.type]?.action ?? a.suggestedAction) && <p className="mt-4 rounded-2xl bg-paper px-4 py-3 text-[15.5px] leading-relaxed text-ink"><b className="font-semibold">What to do: </b>{ALERT_TYPES[a.type]?.action ?? a.suggestedAction}</p>}
                {a.status === "resolved" && <p className="mt-2 text-[14.5px] text-mute">Fixed by {a.resolvedBy}, {relTime(a.resolvedAt)}{a.resolutionNote ? `. ${a.resolutionNote}` : ""}</p>}
                {a.status === "acknowledged" && <p className="mt-2 text-[14.5px] text-mute">{a.acknowledgedBy} is on it, since {relTime(a.acknowledgedAt)}</p>}
                {can("alerts.manage") && (
                  <div className="mt-4 flex flex-wrap gap-2">
                    {a.status !== "resolved" && <Button size="sm" variant="primary" onClick={() => { setResolving(a); setNote(""); }}>It is fixed</Button>}
                    {a.status === "open" && <Button size="sm" loading={busy === a.id} onClick={() => act(a, "acknowledge")}>I am on it</Button>}
                    {a.status === "resolved" && <Button size="sm" loading={busy === a.id} onClick={() => act(a, "reopen")}>Not fixed yet</Button>}
                  </div>
                )}
              </AlertRow>
            </Card></li>
          ))}
        </ul>
      )}
      {data && data.total > data.size && <Pagination page={data.page} size={data.size} total={data.total} onPage={setPage} />}
      <Modal open={!!resolving} onClose={() => setResolving(null)} title="Is it fixed?" size="sm"
        footer={<><Button onClick={() => setResolving(null)}>Not yet</Button><Button variant="primary" loading={busy === resolving?.id} onClick={() => resolving && act(resolving, "resolve", note)}>Yes, it is fixed</Button></>}>
        <p className="mb-4 text-[16px] font-semibold text-ink">{resolving?.title}</p>
        <Field label="What did you do? (optional)"><Input value={note} onChange={(e) => setNote(e.target.value)} maxLength={200} placeholder="For example: removed the stuck paper" /></Field>
        <p className="mt-3 text-[14.5px] text-mute">If the problem is still there, the alert comes back by itself.</p>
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
    if (!(await confirm({ title: "Mark all messages as read?", message: "This also covers older messages on other pages.", confirmLabel: "Mark all as read", tone: "primary" }))) return;
    setBusy(true);
    try { await api("/api/admin/notifications", { method: "POST", body: { action: "read_all" } }); toast("success", "All messages marked as read"); reload(); reloadMe(); } catch (e) { toast("error", (e as Error).message); } finally { setBusy(false); }
  };

  if (error && !data) return <Card><ErrorState error={error} retry={reload} /></Card>;
  return (
    <div className="space-y-4">
      <StaleBanner error={data ? error : null} updatedAt={updatedAt} retry={reload} />
      <Card padded={false}>
        <div className="flex flex-col gap-2 border-b border-line/70 p-4 sm:flex-row sm:items-center">
          <Segmented label="Show" value={unread ? "unread" : "all"} onChange={(v) => setUnread(v === "unread")} options={[{ value: "all", label: "All" }, { value: "unread", label: "Unread" }]} />
          <Select aria-label="About" value={type} onChange={(e) => setType(e.target.value)} className="sm:w-56"><option value="">About anything</option>{Object.entries(NOTIFICATION_TYPES).map(([k, v]) => <option key={k} value={k}>{v}</option>)}</Select>
          <div className="flex items-center gap-2 sm:ml-auto">
            <UpdatedAt updatedAt={updatedAt} refreshing={refreshing} onRefresh={reload} failed={!!error} />
            <Button size="sm" icon="check" loading={busy} onClick={readAll}>Mark all as read</Button>
          </div>
        </div>
        {loading && !data ? <div className="p-4" aria-busy="true"><Skeleton className="h-16" /></div> : !data?.rows.length ? <EmptyState icon="bell" title={unread ? "No new messages" : "No messages yet"} /> : (
          <ul className="divide-y divide-line/70">
            {data.rows.map((n: Row) => (
              <li key={n.id}>
                <button type="button" aria-label={`${n.read ? "" : "Unread: "}${n.title}${n.link ? ". Opens the related page" : ""}`}
                  onClick={async () => { await markRead(n); if (typeof n.link === "string" && n.link.startsWith("/admin")) router.push(n.link); }}
                  className={cx("flex min-h-16 w-full items-start gap-4 px-5 py-4 text-left md:px-6 hover:bg-paper", FOCUS)}>
                  <span className={cx("grid h-10 w-10 shrink-0 place-items-center rounded-2xl", n.read ? "bg-paper-2 text-mute" : "bg-ink text-white")} aria-hidden><Icon name="bell" className="h-[18px] w-[18px]" /></span>
                  <span className="min-w-0 flex-1">
                    <span className={cx("block text-[16px] text-ink", !n.read && "font-semibold")}>{n.title}</span>
                    {n.body && <span className="mt-0.5 block text-[15px] text-ink/70">{n.body}</span>}
                    <span className="mt-0.5 block text-[13.5px] text-mute">{relTime(n.createdAt)}</span>
                  </span>
                  {n.link && <Icon name="chevronRight" className="mt-1 h-4 w-4 text-mute" />}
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
      if (!data?.vapidPublicKey) throw new Error("Phone alerts are not set up on the server yet.");
      const p = await Notification.requestPermission();
      setSt((s) => ({ ...s, perm: p }));
      if (p !== "granted") throw new Error("Your phone did not allow it. Allow notifications for PrintBar in your browser settings.");
      const sub = await subscribeDevice(data.vapidPublicKey);
      await api("/api/admin/push", { method: "POST", body: { subscription: sub.toJSON() } });
      setSt((s) => ({ ...s, endpoint: sub.endpoint }));
      toast("success", "Alerts are on for this device");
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
      toast("info", "Alerts are off on this device");
      reload();
    } catch (e) { toast("error", (e as Error).message); } finally { setBusy(false); }
  };

  const sendTest = async () => {
    setTesting(true);
    try { const r = await withTimeout(api<Row>("/api/admin/push", { method: "POST", body: { action: "test" } }), 30_000, "The server did not answer. Try again."); toast("success", r.message); } catch (e) { toast("error", (e as Error).message); reload(); } finally { setTesting(false); }
  };

  const active = subscribed && data?.backendConfigured && perm === "granted";
  const steps: [string, boolean, string][] = [
    ["This browser can show alerts", perm !== "unsupported", perm === "unsupported" ? "Not here. On iPhone, first add PrintBar to the Home Screen, then open it from there." : "Yes"],
    ["The server can send alerts", !!data?.backendConfigured, data ? (data.backendConfigured ? "Yes" : "Not set up yet. Ask PrintBar support.") : error ? "Could not check" : "Checking"],
    ["You allowed alerts", perm === "granted", perm === "granted" ? "Yes" : perm === "denied" ? "Blocked in your browser settings" : "Not asked yet"],
    ["Turned on for this device", !!subscribed, subscribed === null ? "Checking" : subscribed ? "Yes" : "Not yet"],
  ];
  return (
    <Card title="Alerts on this device" action={active ? <Badge tone="good" status>On</Badge> : <Badge>Off</Badge>}>
      <p className="mb-5 text-[15.5px] text-ink/75">Get a message on your phone or computer when something needs you, even when this page is closed.</p>
      <ul className="space-y-2.5">
        {steps.map(([t, ok, d]) => (
          <li key={t} className="flex items-start gap-3 text-[15px]">
            <Icon name={ok ? "checkCircle" : "xCircle"} className={cx("mt-0.5 h-4 w-4", ok ? "text-ok" : "text-mute")} />
            <div><p className="font-medium text-ink">{t}</p><p className="text-mute">{d}</p></div>
          </li>
        ))}
      </ul>
      {subscribed && data && !data.backendConfigured && <div className="mt-3"><Notice tone="warn" title="Alerts cannot reach you yet">The server is not set up to send them. Ask PrintBar support.</Notice></div>}
      <div className="mt-4">
        {!subscribed
          ? <Button variant="primary" icon="bell" loading={busy} disabled={perm === "unsupported" || perm === "denied" || !data?.backendConfigured} onClick={enable}>Turn on alerts</Button>
          : <div className="flex flex-wrap gap-2">
              <Button variant="primary" icon="bell" loading={testing} disabled={!data?.backendConfigured} onClick={sendTest}>Send a test alert</Button>
              <Button loading={busy} onClick={disable}>Turn off</Button>
            </div>}
      </div>
      <p className="mt-3 text-[14.5px] text-mute">Alerts are on for {data?.deviceCount ?? 0} {data?.deviceCount === 1 ? "device" : "devices"} of yours.</p>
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
    <div className="grid gap-5 lg:grid-cols-2 lg:items-start">
      <div className="space-y-4">
        <Card title="How to tell you">
          <Toggle checked={p.inApp} onChange={(v) => setP({ ...p, inApp: v })} label="Show messages here" hint="At the bell on top of the page" />
          <Toggle checked={p.push} onChange={(v) => setP({ ...p, push: v })} label="Send to my phone" hint="Alerts must also be turned on for that device" />
          <div className="mt-2"><Field label="Which ones"><Select value={p.minSeverity} onChange={(e) => setP({ ...p, minSeverity: e.target.value })}><option value="info">Everything</option><option value="warning">Problems only</option><option value="critical">Only urgent problems</option></Select></Field></div>
        </Card>
        <Card title="Tell me about">
          <div className="divide-y divide-line/70">
            {Object.entries(NOTIFICATION_TYPES).map(([k, label]) => <Toggle key={k} checked={!!p.types[k]} onChange={(v) => setP({ ...p, types: { ...p.types, [k]: v } })} label={label} />)}
          </div>
        </Card>
        <div className="flex gap-2">
          <Button variant="primary" loading={busy} disabled={!dirty} onClick={save}>Save</Button>
          <Button disabled={!dirty || busy} onClick={() => setP(saved)}>Undo</Button>
        </div>
      </div>
      <PushCard onRegistered={onRegistered} />
    </div>
  );
}
