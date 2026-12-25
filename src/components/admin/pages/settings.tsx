"use client";

import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { useState, type ReactNode } from "react";
import { api, useApi, useCan, useMe } from "@/lib/client";
import { dateTime, relTime } from "@/lib/format";
import { PERMISSIONS, ROLES, type Permission, type Role } from "@/lib/rbac";
import type { Row } from "../domain";
import { useInstall } from "../shell";
import { Badge, Button, Card, EmptyState, ErrorState, Field, FOCUS, Icon, Input, KV, Modal, Notice, PageHeader, Select, Skeleton, StaleBanner, Tabs, Toggle, UpdatedAt, cx, useUi } from "../ui";
import { NotificationPrefs } from "./notifications";

type Tab = "system" | "operations" | "team" | "security" | "profile" | "notifications";

export default function Settings() {
  const sp = useSearchParams();
  const can = useCan();
  const all: { value: Tab; label: string; show: boolean }[] = [
    { value: "system", label: "System health", show: can("settings.view") },
    { value: "operations", label: "Operations", show: can("settings.view") },
    { value: "team", label: "Team and roles", show: can("users.manage") },
    { value: "security", label: "Security and sessions", show: true },
    { value: "notifications", label: "Notifications", show: true },
    { value: "profile", label: "My profile", show: true },
  ];
  const tabs = all.filter((t) => t.show);
  const want = sp.get("tab") as Tab | null;
  const [tab, setTab] = useState<Tab>(want && tabs.some((t) => t.value === want) ? want : tabs[0].value);
  // The tab list can shrink while permissions load; fall back to the first tab that is visible.
  const shown = tabs.some((t) => t.value === tab) ? tab : tabs[0].value;
  return (
    <div className="space-y-4">
      <PageHeader title="Settings" subtitle="System control, access management and your account" />
      <Tabs<Tab> label="Settings sections" tabs={tabs} value={shown} onChange={setTab} />
      {shown === "system" && <System />}
      {shown === "operations" && <Operations />}
      {shown === "team" && <Team />}
      {shown === "security" && <Security />}
      {shown === "notifications" && <NotificationPrefs />}
      {shown === "profile" && <Profile />}
    </div>
  );
}

/* ───────── system health ───────── */
function Health({ ok, label, detail, warn }: { ok: boolean; label: string; detail: ReactNode; warn?: boolean }) {
  return (
    <div className="flex items-start gap-3 rounded-lg border border-slate-200 bg-white p-4">
      <span className={cx("mt-0.5 grid h-8 w-8 shrink-0 place-items-center rounded-full", ok ? "bg-emerald-50 text-emerald-700" : warn ? "bg-amber-50 text-amber-700" : "bg-red-50 text-red-700")}><Icon name={ok ? "check" : "alert"} className="h-4 w-4" /></span>
      <div className="min-w-0"><p className="text-[13px] font-medium text-slate-900">{label} <span className="sr-only">{ok ? "OK" : warn ? "Needs attention" : "Failing"}</span></p><p className="mt-0.5 text-[13px] text-slate-500">{detail}</p></div>
    </div>
  );
}

function System() {
  const { data, error, loading, refreshing, updatedAt, reload } = useApi<Row>("/api/admin/settings", { interval: 30000 });
  const can = useCan();
  const { toast, confirm } = useUi();
  const [busy, setBusy] = useState<string | null>(null);
  const install = useInstall();
  if (error && !data) return <Card><ErrorState error={error} retry={reload} /></Card>;
  if (loading || !data) return <div aria-busy="true"><Skeleton className="h-96" /></div>;
  const h = data.health;
  const demo = async (action: "load" | "clear") => {
    const ok = await confirm(action === "clear"
      ? { title: "Remove all operational data?", message: "Deletes kiosks, printers, jobs, payments, refunds, alerts and inventory. Admin accounts, pricing and the audit log are kept. This cannot be undone.", confirmLabel: "Delete data", tone: "danger", requireText: "DELETE" }
      : { title: "Load the demo dataset?", message: "Replaces all current kiosks, jobs, payments and inventory with sample data. This cannot be undone.", confirmLabel: "Replace with demo data", tone: "danger", requireText: "REPLACE" });
    if (!ok) return;
    setBusy(action);
    try { const r = await api<Row>("/api/admin/demo", { method: "POST", body: { action, confirm: true } }); toast("success", r.message); reload(); } catch (e) { toast("error", (e as Error).message); } finally { setBusy(null); }
  };
  return (
    <div className="space-y-4">
      <div className="flex justify-end"><UpdatedAt updatedAt={updatedAt} refreshing={refreshing} onRefresh={reload} failed={!!error} /></div>
      <StaleBanner error={error} updatedAt={updatedAt} retry={reload} />
      <div className="grid gap-3 md:grid-cols-2">
        <Health ok={h.database.ok} label="Database" detail={h.database.ok ? `PostgreSQL reachable, ${h.database.latencyMs} ms` : "Database unreachable"} />
        <Health ok label="Backend" detail={`Node ${h.node}, up ${Math.round(h.uptimeSec / 60)} min, pricing v${h.pricingVersion}`} />
        <Health ok={h.cashfree.configured} warn label={`Cashfree payments${h.cashfree.configured ? ` (${h.cashfree.environment})` : ""}`}
          detail={h.cashfree.configured ? <>Secret key {h.cashfree.secretSet ? "set (hidden)" : "missing"}, webhook secret {h.cashfree.webhookSecretSet ? "set (hidden)" : "missing"}</> : "Not configured. Refunds stay Requested until CASHFREE_APP_ID, CASHFREE_SECRET_KEY and CASHFREE_ENV are set."} />
        <Health ok={h.agentAuthConfigured} warn label="Kiosk agent API" detail={h.agentAuthConfigured ? `Shared secret configured, ${h.queuedCommands} command(s) queued` : "KIOSK_AGENT_SECRET is not set, so kiosks cannot send heartbeats or fetch commands."} />
        <Health ok={h.push.vapidPublic && h.push.vapidPrivate} warn label="Web push sender" detail={h.push.vapidPublic && h.push.vapidPrivate ? "VAPID keys configured" : "VAPID keys not configured. Mobile push is inactive; in-dashboard notifications still work."} />
        <Health ok={h.kiosks > 0} warn label="Fleet" detail={`${h.kiosks} kiosk(s) and ${h.printers} printer(s) registered`} />
      </div>
      {can("settings.manage") && <CleanupCard />}
      <Notice tone="info" title="Secrets are never displayed">API credentials live only in server environment variables. This page shows whether each is set, never its value.</Notice>

      <Card title="Mobile app (PWA)">
        <p className="text-[13px] text-slate-600">{install.installed ? "Running as an installed app." : install.canInstall ? "Install PrintBar Admin on this device for one-tap access." : "To install, open the browser menu and choose Add to Home Screen or Install. Your browser has not offered an install prompt for this session."}</p>
        {install.canInstall && <Button className="mt-3" variant="primary" icon="phone" onClick={install.install}>Install app</Button>}
      </Card>

      {can("users.manage") && (
        <Card title="Demo data" subtitle={h.demo ? "A sample dataset is currently loaded (kiosk heartbeats are simulated)." : "No demo data loaded."}>
          <div className="flex flex-col gap-2 sm:flex-row">
            <Button loading={busy === "load"} onClick={() => demo("load")} icon="refresh">Reload demo dataset</Button>
            <Button variant="danger" loading={busy === "clear"} onClick={() => demo("clear")} icon="ban">Clear all operational data</Button>
          </div>
          <p className="mt-2 text-xs text-slate-500">Use Clear before connecting real kiosks. Admin accounts, pricing history and audit logs are kept. Both actions ask you to type a word to confirm.</p>
        </Card>
      )}
    </div>
  );
}

function CleanupCard() {
  const { data, error, loading, reload } = useApi<Row>("/api/admin/cleanup");
  const x = (data?.summary ?? null) as Row | null;
  return (
    <Card title="Document cleanup" subtitle="Counts from the orders table">
      {error ? <ErrorState error={error} retry={reload} /> : loading || !x ? <Skeleton className="h-10" /> : (
        <dl className="grid grid-cols-2 gap-4 md:grid-cols-5">
          <KV label="Deleted and verified">{x.cleaned}</KV>
          <KV label="Waiting">{x.pending}</KV>
          <KV label="Failed, retrying">{x.failed}</KV>
          <KV label="Kept for active prints">{x.heldActive}</KV>
          <KV label="Kept for manual review">{x.heldReview}</KV>
          <KV label="Last deletion">{x.lastCleanedAt ? relTime(x.lastCleanedAt) : "None yet"}</KV>
        </dl>
      )}
    </Card>
  );
}

/* ───────── operations settings ───────── */
type FieldSpec = { key: string; label: string; type: "number" | "text" | "toggle" | "list" | "rupees"; hint?: string; suffix?: string };
const GROUPS: { group: string; title: string; desc: string; fields: FieldSpec[] }[] = [
  { group: "general", title: "General kiosk settings", desc: "Shown to customers on kiosks and receipts", fields: [{ key: "businessName", label: "Business name", type: "text" }, { key: "supportPhone", label: "Support phone", type: "text" }, { key: "supportEmail", label: "Support email", type: "text" }] },
  { group: "upload", title: "File upload limits", desc: "Enforced by the customer app and backend", fields: [{ key: "maxFileMB", label: "Max file size", type: "number", suffix: "MB" }, { key: "maxPagesPerJob", label: "Max pages per job", type: "number" }, { key: "allowedTypes", label: "Allowed file types", type: "list", hint: "Comma separated, for example pdf, docx, jpg" }] },
  { group: "processing", title: "Print processing and timeouts", desc: "How jobs are retried and timed out", fields: [{ key: "jobTimeoutSec", label: "Job timeout", type: "number", suffix: "seconds", hint: "Attempts older than this count as stuck" }, { key: "maxRetries", label: "Max admin retries per job", type: "number" }, { key: "autoFailover", label: "Automatic failover to backup printer", type: "toggle" }, { key: "defaultPaperCapacity", label: "Default paper tray capacity", type: "number", suffix: "sheets" }] },
  { group: "cleanup", title: "Automatic cleanup", desc: "Retention policy. Admins cannot override document deletion.", fields: [{ key: "deleteDocumentsAfterMin", label: "Delete customer documents after processing", type: "number", suffix: "minutes" }, { key: "purgeLogsAfterDays", label: "Purge operational logs after", type: "number", suffix: "days" }] },
  { group: "network", title: "Network and heartbeat", desc: "Offline detection thresholds", fields: [{ key: "heartbeatIntervalSec", label: "Agent heartbeat interval", type: "number", suffix: "seconds" }, { key: "staleAfterSec", label: "Mark kiosk offline after", type: "number", suffix: "seconds", hint: "Must exceed the heartbeat interval" }] },
  { group: "finance", title: "Finance", desc: "Used to separate contribution from net profit in reports", fields: [{ key: "monthlyFixedCostsPaise", label: "Monthly fixed costs", type: "rupees", hint: "Rent share, electricity, connectivity. Prorated in reports." }, { key: "fixedCostsNote", label: "Note", type: "text" }] },
];

function Operations() {
  const { data, error, loading, refreshing, updatedAt, reload } = useApi<Row>("/api/admin/settings");
  if (error && !data) return <Card><ErrorState error={error} retry={reload} /></Card>;
  if (loading || !data) return <div aria-busy="true"><Skeleton className="h-96" /></div>;
  const link = "flex min-h-14 items-center gap-3 rounded-lg border border-slate-200 bg-white p-4 hover:border-slate-300 " + FOCUS;
  return (
    <div className="space-y-4">
      <div className="flex justify-end"><UpdatedAt updatedAt={updatedAt} refreshing={refreshing} onRefresh={reload} failed={!!error} /></div>
      <div className="grid gap-3 sm:grid-cols-3">
        <Link href="/admin/pricing" className={link}><Icon name="pricing" className="text-blue-700" /><span className="text-[13px] font-medium">Pricing configuration</span><Icon name="chevronRight" className="ml-auto h-4 w-4 text-slate-400" /></Link>
        <Link href="/admin/printers" className={link}><Icon name="printer" className="text-blue-700" /><span className="text-[13px] font-medium">Printer configuration</span><Icon name="chevronRight" className="ml-auto h-4 w-4 text-slate-400" /></Link>
        <Link href="/admin/notifications?tab=prefs" className={link}><Icon name="bell" className="text-blue-700" /><span className="text-[13px] font-medium">Notification preferences</span><Icon name="chevronRight" className="ml-auto h-4 w-4 text-slate-400" /></Link>
      </div>
      <div className="grid gap-4 lg:grid-cols-2">
        {GROUPS.map((g) => <GroupForm key={g.group + JSON.stringify(data.groups[g.group])} spec={g} values={data.groups[g.group]} onSaved={reload} />)}
      </div>
    </div>
  );
}

const display = (f: FieldSpec, v: unknown): string => (f.type === "list" ? ((v as string[]) ?? []).join(", ") : f.type === "rupees" ? String(Number(v) / 100) : f.type === "toggle" ? (v ? "On" : "Off") : String(v ?? ""));

function GroupForm({ spec, values, onSaved }: { spec: (typeof GROUPS)[number]; values: Row; onSaved: () => void }) {
  const can = useCan();
  const { toast, confirm } = useUi();
  const init = (): Row => Object.fromEntries(spec.fields.map((f) => [f.key, f.type === "toggle" ? !!values[f.key] : display(f, values[f.key])]));
  const [v, setV] = useState<Row>(init);
  const [busy, setBusy] = useState(false);
  const base = init();
  const changed = spec.fields.filter((f) => v[f.key] !== base[f.key]);
  const errors: Record<string, string> = {};
  for (const f of spec.fields) {
    if ((f.type === "number") && !Number.isInteger(Number(v[f.key])) ) errors[f.key] = "Enter a whole number";
    if (f.type === "rupees" && (!Number.isFinite(Number(v[f.key])) || Number(v[f.key]) < 0)) errors[f.key] = "Enter an amount of 0 or more";
    if (f.type === "list" && !String(v[f.key]).split(",").some((s) => s.trim())) errors[f.key] = "At least one value is required";
  }
  const save = async () => {
    const ok = await confirm({
      title: `Save ${spec.title.toLowerCase()}?`,
      message: <ul className="space-y-1">{changed.map((f) => <li key={f.key}><span className="text-slate-500">{f.label}:</span> <span className="line-through">{base[f.key] === "" ? "empty" : String(f.type === "toggle" ? (base[f.key] ? "On" : "Off") : base[f.key])}</span> to <b>{v[f.key] === "" ? "empty" : String(f.type === "toggle" ? (v[f.key] ? "On" : "Off") : v[f.key])}</b></li>)}<li className="pt-1 text-xs text-slate-500">Kiosk agents receive updated values with their next heartbeat.</li></ul>,
      confirmLabel: "Save changes", tone: "primary",
    });
    if (!ok) return;
    setBusy(true);
    try {
      const out: Row = {};
      for (const f of spec.fields) out[f.key] = f.type === "rupees" ? Math.round(Number(v[f.key]) * 100) : f.type === "number" ? Number(v[f.key]) : v[f.key];
      const r = await api<Row>("/api/admin/settings", { method: "PATCH", body: { group: spec.group, values: out } });
      toast("success", r.message);
      onSaved();
    } catch (e) { toast("error", (e as Error).message); } finally { setBusy(false); }
  };
  const manage = can("settings.manage");
  return (
    <Card title={spec.title} subtitle={spec.desc}>
      <div className="space-y-3">
        {spec.fields.map((f) => f.type === "toggle" ? (
          <Toggle key={f.key} checked={!!v[f.key]} disabled={!manage} onChange={(x) => setV({ ...v, [f.key]: x })} label={f.label} />
        ) : (
          <Field key={f.key} label={`${f.label}${f.suffix ? ` (${f.suffix})` : f.type === "rupees" ? " (rupees)" : ""}`} hint={f.hint} error={errors[f.key]}>
            <Input type={f.type === "number" || f.type === "rupees" ? "number" : "text"} inputMode={f.type === "text" || f.type === "list" ? undefined : "decimal"} value={String(v[f.key] ?? "")} disabled={!manage} onChange={(e) => setV({ ...v, [f.key]: e.target.value })} aria-invalid={!!errors[f.key]} />
          </Field>
        ))}
      </div>
      {manage
        ? <div className="mt-4 flex gap-2"><Button variant="primary" disabled={!changed.length || Object.keys(errors).length > 0} loading={busy} onClick={save}>Review and save</Button><Button disabled={!changed.length || busy} onClick={() => setV(init())}>Discard</Button></div>
        : <p className="mt-3 text-xs text-slate-500">View only. Your role cannot change settings.</p>}
    </Card>
  );
}

/* ───────── team & roles ───────── */
function Team() {
  const { data, error, loading, reload } = useApi<Row>("/api/admin/users");
  const { me } = useMe();
  const { toast, confirm } = useUi();
  const [add, setAdd] = useState(false);
  const [reset, setReset] = useState<Row | null>(null);
  const [form, setForm] = useState({ name: "", email: "", role: "ops_admin", password: "" });
  const [issued, setIssued] = useState<{ who: string; pw: string } | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [matrix, setMatrix] = useState<Record<string, string[]> | null>(null);
  const [openRole, setOpenRole] = useState<string | null>(null);

  if (error && !data) return <Card><ErrorState error={error} retry={reload} /></Card>;
  if (loading || !data) return <div aria-busy="true"><Skeleton className="h-96" /></div>;
  const m: Record<string, string[]> = matrix ?? data.matrix;

  const patch = async (id: number, body: Row, okMsg?: string) => {
    try { const r = await api<Row>("/api/admin/users", { method: "PATCH", body: { id, ...body } }); toast("success", okMsg ?? r.message); reload(); return true; } catch (e) { toast("error", (e as Error).message); return false; }
  };
  const groups = Object.entries(Object.entries(PERMISSIONS).reduce<Record<string, [string, string][]>>((a, [k, v]) => { (a[v.group] ??= []).push([k, v.label]); return a; }, {}));
  const createAdmin = async () => {
    setBusy("create");
    try {
      const r = await api<Row>("/api/admin/users", { method: "POST", body: form });
      if (r.temporaryPassword) setIssued({ who: form.email, pw: r.temporaryPassword }); else toast("success", r.message);
      setAdd(false); setForm({ name: "", email: "", role: "ops_admin", password: "" }); reload();
    } catch (e) { toast("error", (e as Error).message); } finally { setBusy(null); }
  };
  const doReset = async () => {
    if (!reset) return;
    setBusy("reset");
    try { const r = await api<Row>("/api/admin/users", { method: "PATCH", body: { id: reset.id, resetPassword: true } }); setIssued({ who: reset.email, pw: r.temporaryPassword }); setReset(null); reload(); } catch (e) { toast("error", (e as Error).message); } finally { setBusy(null); }
  };
  const savePerms = async (r: Role) => {
    if (!matrix) return;
    const before = new Set<string>(data.matrix[r]), after = new Set<string>(matrix[r]);
    const added = [...after].filter((p) => !before.has(p)), removed = [...before].filter((p) => !after.has(p));
    const label = (p: string) => PERMISSIONS[p as Permission]?.label ?? p;
    if (!(await confirm({
      title: `Change ${ROLES[r]} permissions?`,
      message: <div className="space-y-2">{added.length > 0 && <p><b>Grant:</b> {added.map(label).join(", ")}</p>}{removed.length > 0 && <p><b>Revoke:</b> {removed.map(label).join(", ")}</p>}<p className="text-xs text-slate-500">Applies to every administrator with this role on their next request.</p></div>,
      confirmLabel: "Save permissions", tone: "danger",
    }))) return;
    setBusy("perm:" + r);
    try { const x = await api<Row>("/api/admin/users", { method: "PUT", body: { role: r, permissions: matrix[r] } }); toast("success", x.message); setMatrix(null); reload(); } catch (e) { toast("error", (e as Error).message); } finally { setBusy(null); }
  };

  return (
    <div className="space-y-4">
      <Card title="Administrators" action={<Button size="sm" variant="primary" icon="plus" onClick={() => setAdd(true)}>Add admin</Button>} padded={false}>
        <ul className="divide-y divide-slate-100">
          {data.users.map((u: Row) => (
            <li key={u.id} className="space-y-3 px-4 py-4">
              <div className="flex items-start justify-between gap-3">
                <div className="min-w-0"><p className="truncate text-[13px] font-medium text-slate-900">{u.name} {u.id === me?.user.id && <Badge tone="info">You</Badge>}</p><p className="truncate text-xs text-slate-500">{u.email}</p></div>
                <div className="flex shrink-0 flex-wrap justify-end gap-1.5">{!u.active && <Badge>Inactive</Badge>}{u.locked && <Badge tone="bad">Locked</Badge>}{u.defaultPassword && <Badge tone="warn">Temporary password</Badge>}</div>
              </div>
              <div className="grid items-center gap-3 sm:grid-cols-[1fr_auto_auto_auto]">
                <Select aria-label={`Role for ${u.name}`} value={u.role} disabled={u.id === me?.user.id}
                  onChange={async (e) => { const role = e.target.value as Role; if (await confirm({ title: "Change role?", message: `${u.name} will be signed out and will get ${ROLES[role]} access.`, confirmLabel: "Change role", tone: "danger" })) void patch(u.id, { role }); }}>
                  {Object.entries(ROLES).map(([k, l]) => <option key={k} value={k}>{l}</option>)}
                </Select>
                <Button size="sm" onClick={() => setReset(u)}>Reset password</Button>
                {u.locked ? <Button size="sm" onClick={async () => { if (await confirm({ title: `Unlock ${u.name}?`, message: "Clears the failed-sign-in lockout so they can try again now.", confirmLabel: "Unlock", tone: "primary" })) void patch(u.id, { unlock: true }, "Account unlocked"); }}>Unlock</Button> : <span />}
                <Button size="sm" variant={u.active ? "secondary" : "primary"} disabled={u.id === me?.user.id}
                  onClick={async () => { if (!u.active || (await confirm({ title: `Deactivate ${u.name}?`, message: "They will be signed out everywhere immediately.", confirmLabel: "Deactivate", tone: "danger" }))) void patch(u.id, { active: !u.active }); }}>{u.active ? "Deactivate" : "Activate"}</Button>
              </div>
              <p className="text-xs text-slate-500">Last sign-in {u.lastLoginAt ? relTime(u.lastLoginAt) : "never"}</p>
            </li>
          ))}
        </ul>
      </Card>

      <Card title="Roles and permissions" subtitle="Toggle what each role can do. Changes apply on the next request and are audited." padded={false}>
        <ul className="divide-y divide-slate-100">
          {(Object.keys(ROLES) as Role[]).map((r) => {
            const open = openRole === r;
            const edited = r !== "super_admin" && !!matrix && JSON.stringify(matrix[r]) !== JSON.stringify(data.matrix[r]);
            return (
              <li key={r}>
                <button type="button" onClick={() => setOpenRole(open ? null : r)} className={cx("flex min-h-14 w-full items-center justify-between gap-3 px-4 text-left", FOCUS)} aria-expanded={open}>
                  <span><span className="block text-[13px] font-medium text-slate-900">{ROLES[r]}</span><span className="text-xs text-slate-500">{m[r].length} of {Object.keys(PERMISSIONS).length} permissions{edited ? ", unsaved changes" : ""}</span></span>
                  <Icon name={open ? "chevronUp" : "chevronDown"} className="h-4 w-4 text-slate-400" />
                </button>
                {open && (
                  <div className="space-y-4 bg-slate-50 px-4 pb-4 pt-1">
                    {r === "super_admin" && <p className="text-xs text-slate-500">Super Admin always has every permission.</p>}
                    {groups.map(([gname, perms]) => (
                      <div key={gname}>
                        <p className="mb-1 text-[11px] font-semibold uppercase tracking-wide text-slate-500">{gname}</p>
                        {perms.map(([k, label]) => <Toggle key={k} label={label} checked={m[r].includes(k)} disabled={r === "super_admin"} onChange={(on) => setMatrix({ ...m, [r]: on ? [...m[r], k] : m[r].filter((x) => x !== k) })} />)}
                      </div>
                    ))}
                    {edited && <div className="flex gap-2"><Button variant="primary" loading={busy === "perm:" + r} onClick={() => savePerms(r)}>Review and save {ROLES[r]} permissions</Button><Button onClick={() => setMatrix(null)}>Discard</Button></div>}
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      </Card>

      <Modal open={add} onClose={() => setAdd(false)} title="Add administrator" size="sm" footer={<><Button onClick={() => setAdd(false)}>Cancel</Button><Button variant="primary" loading={busy === "create"} disabled={!form.name.trim() || !form.email.trim()} onClick={createAdmin}>Create</Button></>}>
        <div className="space-y-3">
          <Field label="Full name"><Input value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} /></Field>
          <Field label="Email"><Input type="email" value={form.email} onChange={(e) => setForm({ ...form, email: e.target.value })} autoCapitalize="off" /></Field>
          <Field label="Role"><Select value={form.role} onChange={(e) => setForm({ ...form, role: e.target.value })}>{Object.entries(ROLES).map(([k, l]) => <option key={k} value={k}>{l}</option>)}</Select></Field>
          <Field label="Temporary password (optional)" hint="Leave blank to generate one. 12 or more characters with upper case, lower case, a number and a symbol."><Input type="text" value={form.password} onChange={(e) => setForm({ ...form, password: e.target.value })} autoComplete="off" /></Field>
        </div>
      </Modal>
      <Modal open={!!reset} onClose={() => setReset(null)} title={`Reset password for ${reset?.name ?? ""}`} size="sm" footer={<><Button onClick={() => setReset(null)}>Cancel</Button><Button variant="danger" loading={busy === "reset"} onClick={doReset}>Generate temporary password</Button></>}>
        <p className="text-[13px] text-slate-600">A one-time temporary password is generated and shown once. {reset?.name} is signed out everywhere and must change it at next sign-in.</p>
      </Modal>
      <Modal open={!!issued} onClose={() => setIssued(null)} title="Temporary password" size="sm" footer={<Button variant="primary" onClick={() => setIssued(null)}>I have copied it</Button>}>
        <p className="text-[13px] text-slate-600">For {issued?.who}. It is shown only once; pass it to them privately.</p>
        <p className="mt-3 select-all break-all rounded-md bg-slate-100 p-3 font-mono text-sm text-slate-900">{issued?.pw}</p>
      </Modal>
    </div>
  );
}

/* ───────── security & sessions ───────── */
const device = (ua: string | null) => (!ua ? "Unknown device" : /iPhone|iPad/.test(ua) ? "iOS device" : /Android/.test(ua) ? "Android device" : /Windows/.test(ua) ? "Windows PC" : /Mac/.test(ua) ? "Mac" : /Linux/.test(ua) ? "Linux" : "Browser");

function Security() {
  const can = useCan();
  const [all, setAll] = useState(false);
  const { data, error, loading, reload } = useApi<Row>(`/api/admin/sessions${all ? "?all=1" : ""}`);
  const { toast, confirm } = useUi();
  const revoke = async (body: Row, c: Parameters<typeof confirm>[0], okMsg?: string) => {
    if (!(await confirm(c))) return;
    try { const r = await api<Row>("/api/admin/sessions", { method: "DELETE", body }); toast("success", okMsg ?? r.message); reload(); } catch (e) { toast("error", (e as Error).message); }
  };
  return (
    <div className="space-y-4">
      <Card title="Active sessions" subtitle={all ? "All administrators" : "Your signed-in devices"} action={can("users.manage") ? <Button size="sm" onClick={() => setAll(!all)}>{all ? "Only mine" : "Show everyone"}</Button> : undefined} padded={false}>
        {error && !data ? <ErrorState error={error} retry={reload} /> : loading && !data ? <div className="p-4" aria-busy="true"><Skeleton className="h-24" /></div> : !data?.sessions.length ? <EmptyState icon="lock" title="No active sessions" /> : (
          <ul className="divide-y divide-slate-100">
            {data.sessions.map((s: Row) => (
              <li key={s.id} className="flex items-center gap-3 px-4 py-3">
                <span className="grid h-10 w-10 shrink-0 place-items-center rounded-md bg-slate-100 text-slate-500"><Icon name={/iOS|Android/.test(device(s.userAgent)) ? "phone" : "kiosk"} /></span>
                <div className="min-w-0 flex-1"><p className="truncate text-[13px] font-medium text-slate-900">{device(s.userAgent)} {s.current && <Badge tone="good">This device</Badge>}</p><p className="truncate text-xs text-slate-500">{all ? `${s.userName}, ` : ""}{s.ip ?? "unknown IP"}, active {relTime(s.lastSeenAt)}, expires {dateTime(s.expiresAt)}</p></div>
                {!s.current && <Button size="sm" onClick={() => revoke({ id: s.id }, { title: "Revoke this session?", message: `${device(s.userAgent)}${all ? ` for ${s.userName}` : ""} will be signed out immediately.`, confirmLabel: "Revoke", tone: "danger" }, "Session revoked")}>Revoke</Button>}
              </li>
            ))}
          </ul>
        )}
        <div className="flex flex-wrap gap-2 border-t border-slate-100 p-4">
          <Button icon="logout" onClick={() => revoke({ scope: "others" }, { title: "Sign out of all other devices?", message: "Every session of yours except this one ends immediately.", confirmLabel: "Sign out others", tone: "danger" })}>Sign out other devices</Button>
          {can("users.manage") && <Button icon="logout" onClick={() => revoke({ scope: "all" }, { title: "Sign every administrator out?", message: "All other administrators are signed out immediately. Your own current session is kept. Super Admin only.", confirmLabel: "Revoke all sessions", tone: "danger", requireText: "SIGN OUT" })}>Revoke all sessions</Button>}
        </div>
      </Card>
      <Card title="Security policy" subtitle="Stated by the application design; not live measurements">
        <ul className="space-y-2 text-[13px] text-slate-600">
          {["Passwords are salted and hashed with scrypt; never stored or logged in plain text.", "5 failed sign-ins lock the account for 15 minutes.", "Sessions use HttpOnly, SameSite cookies and expire after 7 days without use, or 30 days after sign-in.", "State-changing requests require a JSON body and a valid session; permissions are checked on the server for every action.", "Refunds, pricing, printer, kiosk, role and settings changes are written to the append-only audit log.", "Payment gateway credentials exist only in server environment variables."].map((t) => <li key={t} className="flex gap-2"><Icon name="check" className="mt-0.5 h-4 w-4 text-emerald-600" />{t}</li>)}
        </ul>
      </Card>
    </div>
  );
}

/* ───────── profile ───────── */
function Profile() {
  const { me, reloadMe } = useMe();
  const { toast } = useUi();
  const [name, setName] = useState(me?.user.name ?? "");
  const [pw, setPw] = useState({ current: "", next: "", confirm: "" });
  const [busy, setBusy] = useState<string | null>(null);
  if (!me) return <Skeleton className="h-64" />;
  const perms = me.permissions as Permission[];
  const groups = Object.entries(Object.entries(PERMISSIONS).reduce<Record<string, [string, string][]>>((a, [k, v]) => { (a[v.group] ??= []).push([k, v.label]); return a; }, {}));
  return (
    <div className="grid gap-4 lg:grid-cols-2">
      <div className="space-y-4">
        <Card title="Profile">
          <dl className="mb-4 grid grid-cols-2 gap-4"><KV label="Email">{me.user.email}</KV><KV label="Role"><Badge tone="info">{ROLES[me.user.role as Role]}</Badge></KV></dl>
          <Field label="Display name"><Input value={name} onChange={(e) => setName(e.target.value)} /></Field>
          <Button className="mt-3" variant="primary" disabled={name.trim() === me.user.name || name.trim().length < 2} loading={busy === "name"}
            onClick={async () => { setBusy("name"); try { const r = await api<Row>("/api/admin/profile", { method: "PATCH", body: { name } }); toast("success", r.message); reloadMe(); } catch (e) { toast("error", (e as Error).message); } finally { setBusy(null); } }}>Save name</Button>
        </Card>
        <Card title="Change password">
          {me.mustChangePassword && <div className="mb-3"><Notice tone="warn" title="Password change required">You are using a temporary password. Set a new one before continuing.</Notice></div>}
          <div className="space-y-3">
            <Field label="Current password"><Input type="password" autoComplete="current-password" value={pw.current} onChange={(e) => setPw({ ...pw, current: e.target.value })} /></Field>
            <Field label="New password" hint="12 or more characters with upper case, lower case, a number and a symbol"><Input type="password" autoComplete="new-password" value={pw.next} onChange={(e) => setPw({ ...pw, next: e.target.value })} /></Field>
            <Field label="Confirm new password" error={pw.confirm && pw.confirm !== pw.next ? "Passwords do not match" : undefined}><Input type="password" autoComplete="new-password" value={pw.confirm} onChange={(e) => setPw({ ...pw, confirm: e.target.value })} /></Field>
          </div>
          <Button className="mt-3" variant="primary" disabled={!pw.current || !pw.next || pw.next !== pw.confirm} loading={busy === "pw"}
            onClick={async () => { setBusy("pw"); try { const r = await api<Row>("/api/admin/profile", { method: "POST", body: { current: pw.current, next: pw.next } }); toast("success", r.message); setPw({ current: "", next: "", confirm: "" }); reloadMe(); } catch (e) { toast("error", (e as Error).message); } finally { setBusy(null); } }}>Update password</Button>
        </Card>
      </div>
      <Card title="My permissions" subtitle={`${perms.length} granted to ${ROLES[me.user.role as Role]}`}>
        <div className="space-y-3">
          {groups.map(([g, list]) => (
            <div key={g}>
              <p className="mb-1 text-[11px] font-semibold uppercase tracking-wide text-slate-500">{g}</p>
              <ul className="space-y-1">{list.map(([k, l]) => { const has = perms.includes(k as Permission); return <li key={k} className={cx("flex items-center gap-2 text-[13px]", has ? "text-slate-800" : "text-slate-500")}><Icon name={has ? "check" : "x"} className={cx("h-3.5 w-3.5", has ? "text-emerald-600" : "text-slate-400")} />{l}<span className="sr-only">{has ? " granted" : " not granted"}</span></li>; })}</ul>
            </div>
          ))}
        </div>
      </Card>
    </div>
  );
}
