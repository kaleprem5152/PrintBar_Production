"use client";

import { useSearchParams } from "next/navigation";
import { useState, type ReactNode } from "react";
import { api, useApi, useCan, useMe } from "@/lib/client";
import { dateTime, relTime } from "@/lib/format";
import { PERMISSIONS, ROLES, type Permission, type Role } from "@/lib/rbac";
import type { Row } from "../domain";
import { useInstall } from "../shell";
import { Badge, Button, Card, EmptyState, ErrorState, Field, FOCUS, Icon, Input, KV, Modal, MoreDetails, Notice, PageHeader, Select, Skeleton, StaleBanner, Tabs, Toggle, UpdatedAt, cx, useUi } from "../ui";
import { NotificationPrefs } from "./notifications";

type Tab = "system" | "operations" | "team" | "security" | "profile" | "notifications";

export default function Settings() {
  const sp = useSearchParams();
  const can = useCan();
  const all: { value: Tab; label: string; show: boolean }[] = [
    { value: "profile", label: "My account", show: true },
    { value: "operations", label: "Shop", show: can("settings.view") },
    { value: "team", label: "Team", show: can("users.manage") },
    { value: "notifications", label: "Alerts", show: true },
    { value: "security", label: "Signed-in devices", show: true },
    { value: "system", label: "System check", show: can("settings.view") },
  ];
  const tabs = all.filter((t) => t.show);
  const want = sp.get("tab") as Tab | null;
  const [tab, setTab] = useState<Tab>(want && tabs.some((t) => t.value === want) ? want : tabs[0].value);
  // The tab list can shrink while permissions load; fall back to the first tab that is visible.
  const shown = tabs.some((t) => t.value === tab) ? tab : tabs[0].value;
  return (
    <div className="space-y-6">
      <PageHeader title="Settings" subtitle="Your account, your shop and your team." />
      <Tabs<Tab> label="Sections" tabs={tabs} value={shown} onChange={setTab} />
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
    <div className="flex items-start gap-3 rounded-[24px] border border-line bg-white p-5">
      <span className={cx("mt-0.5 grid h-10 w-10 shrink-0 place-items-center rounded-full", ok ? "bg-ok-soft text-ok" : warn ? "bg-warn-soft text-warn-strong" : "bg-bad-soft text-bad")}><Icon name={ok ? "check" : "alert"} className="h-4 w-4" /></span>
      <div className="min-w-0"><p className="text-[16.5px] font-semibold text-ink">{label} <span className="sr-only">{ok ? "OK" : warn ? "Needs attention" : "Failing"}</span></p><p className="mt-0.5 text-[15px] text-mute">{detail}</p></div>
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
      ? { title: "Delete all kiosk data?", message: "This deletes every kiosk, printer, order, payment, refund, alert and store item. Team accounts, prices and the activity history stay. You cannot undo this.", confirmLabel: "Delete everything", tone: "danger", requireText: "DELETE" }
      : { title: "Replace your data with sample data?", message: "Your real kiosks, orders, payments and store items are deleted and replaced with made-up ones. You cannot undo this.", confirmLabel: "Replace my data", tone: "danger", requireText: "REPLACE" });
    if (!ok) return;
    setBusy(action);
    try { const r = await api<Row>("/api/admin/demo", { method: "POST", body: { action, confirm: true } }); toast("success", r.message); reload(); } catch (e) { toast("error", (e as Error).message); } finally { setBusy(null); }
  };
  return (
    <div className="space-y-5">
      <div className="flex justify-end"><UpdatedAt updatedAt={updatedAt} refreshing={refreshing} onRefresh={reload} failed={!!error} /></div>
      <StaleBanner error={error} updatedAt={updatedAt} retry={reload} />
      <div className="grid gap-3 md:grid-cols-2">
        <Health ok={h.database.ok} label="Saved data" detail={h.database.ok ? "Working" : "Cannot be reached. Call PrintBar support."} />
        <Health ok label="Website and app" detail="Working" />
        <Health ok={h.cashfree.configured} warn label="Payments (Cashfree)"
          detail={h.cashfree.configured ? "Set up" : "Not set up yet. Money cannot be returned from here until it is."} />
        <Health ok={h.agentAuthConfigured} warn label="Kiosk connection" detail={h.agentAuthConfigured ? (h.queuedCommands > 0 ? `Set up. ${h.queuedCommands} ${h.queuedCommands === 1 ? "instruction is" : "instructions are"} waiting for a kiosk` : "Set up") : "Not set up yet, so kiosks cannot connect."} />
        <Health ok={h.push.vapidPublic && h.push.vapidPrivate} warn label="Phone alerts" detail={h.push.vapidPublic && h.push.vapidPrivate ? "Set up" : "Not set up yet. Messages still show at the bell on this website."} />
        <Health ok={h.kiosks > 0} warn label="Your machines" detail={`${h.kiosks} ${h.kiosks === 1 ? "kiosk" : "kiosks"} and ${h.printers} ${h.printers === 1 ? "printer" : "printers"}`} />
      </div>
      {can("settings.manage") && <CleanupCard />}
      <MoreDetails label="For technicians">
        <dl className="grid grid-cols-2 gap-5 md:grid-cols-3">
          <KV label="Database">{h.database.ok ? `PostgreSQL, ${h.database.latencyMs} ms` : "Unreachable"}</KV>
          <KV label="Server">Node {h.node}, up {Math.round(h.uptimeSec / 60)} min</KV>
          <KV label="Price version">v{h.pricingVersion}</KV>
          <KV label="Cashfree mode">{h.cashfree.environment ?? "Not set"}</KV>
          <KV label="CASHFREE_SECRET_KEY">{h.cashfree.secretSet ? "Set" : "Missing"}</KV>
          <KV label="Cashfree webhook secret">{h.cashfree.webhookSecretSet ? "Set" : "Missing"}</KV>
          <KV label="KIOSK_AGENT_SECRET">{h.agentAuthConfigured ? "Set" : "Missing"}</KV>
          <KV label="VAPID keys">{h.push.vapidPublic && h.push.vapidPrivate ? "Set" : "Missing"}</KV>
          <KV label="Commands waiting">{h.queuedCommands}</KV>
        </dl>
        <p className="mt-4 text-[14.5px] text-mute">The secret values themselves are never shown here.</p>
      </MoreDetails>

      <Card title="PrintBar on your phone">
        <p className="text-[15px] text-ink/70">{install.installed ? "It is installed. You are using the app now." : install.canInstall ? "Put PrintBar on your home screen and open it like any other app." : "Open your browser menu and choose Add to Home Screen."}</p>
        {install.canInstall && <Button className="mt-3" variant="primary" icon="phone" onClick={install.install}>Install app</Button>}
      </Card>

      {can("users.manage") && (
        <MoreDetails label="Sample data and delete everything">
          <p className="mb-4 text-[15px] text-ink/75">{h.demo ? "You are looking at sample data now, not real orders." : "You are looking at real data now."} Both buttons delete what is here. Team accounts, old prices and the activity history stay.</p>
          <div className="flex flex-col gap-2 sm:flex-row">
            <Button loading={busy === "load"} onClick={() => demo("load")} icon="refresh">Load sample data</Button>
            <Button variant="danger" loading={busy === "clear"} onClick={() => demo("clear")} icon="ban">Delete all kiosk data</Button>
          </div>
        </MoreDetails>
      )}
    </div>
  );
}

function CleanupCard() {
  const { data, error, loading, reload } = useApi<Row>("/api/admin/cleanup");
  const x = (data?.summary ?? null) as Row | null;
  return (
    <Card title="Customer files" subtitle="PrintBar deletes customer files by itself after printing.">
      {error ? <ErrorState error={error} retry={reload} /> : loading || !x ? <Skeleton className="h-10" /> : (
        <dl className="grid grid-cols-2 gap-4 md:grid-cols-5">
          <KV label="Deleted">{x.cleaned}</KV>
          <KV label="Waiting">{x.pending}</KV>
          <KV label="Trying again">{x.failed}</KV>
          <KV label="Still printing">{x.heldActive}</KV>
          <KV label="Needs checking">{x.heldReview}</KV>
          <KV label="Last deleted">{x.lastCleanedAt ? relTime(x.lastCleanedAt) : "None yet"}</KV>
        </dl>
      )}
    </Card>
  );
}

/* ───────── operations settings ───────── */
type FieldSpec = { key: string; label: string; type: "number" | "text" | "toggle" | "list" | "rupees"; hint?: string; suffix?: string };
const GROUPS: { group: string; title: string; desc: string; fields: FieldSpec[] }[] = [
  { group: "general", title: "Shop details", desc: "Customers see these on the kiosk and on receipts.", fields: [{ key: "businessName", label: "Business name", type: "text" }, { key: "supportPhone", label: "Help phone number", type: "text" }, { key: "supportEmail", label: "Help email", type: "text" }] },
  { group: "upload", title: "Customer files", desc: "What customers can upload.", fields: [{ key: "maxFileMB", label: "Biggest file", type: "number", suffix: "MB" }, { key: "maxPagesPerJob", label: "Most pages in one order", type: "number" }, { key: "allowedTypes", label: "Allowed file types", type: "list", hint: "Put a comma between them, for example pdf, docx, jpg" }] },
  { group: "processing", title: "Printing", desc: "What to do when a print gets stuck.", fields: [{ key: "jobTimeoutSec", label: "A print is stuck after", type: "number", suffix: "seconds" }, { key: "maxRetries", label: "Times you can print an order again", type: "number" }, { key: "autoFailover", label: "Use the other printer if one stops working", type: "toggle" }, { key: "defaultPaperCapacity", label: "Sheets a full tray holds", type: "number" }] },
  { group: "cleanup", title: "Privacy", desc: "Customer files are always deleted. Nobody can keep them.", fields: [{ key: "deleteDocumentsAfterMin", label: "Delete customer files after", type: "number", suffix: "minutes" }, { key: "purgeLogsAfterDays", label: "Delete old machine records after", type: "number", suffix: "days" }] },
  { group: "network", title: "Kiosk connection", desc: "When to say that a kiosk is not connected.", fields: [{ key: "heartbeatIntervalSec", label: "Kiosk reports every", type: "number", suffix: "seconds" }, { key: "staleAfterSec", label: "Say not connected after", type: "number", suffix: "seconds", hint: "Must be longer than the time above" }] },
  { group: "finance", title: "Rent and other monthly costs", desc: "Used to work out your profit in Reports.", fields: [{ key: "monthlyFixedCostsPaise", label: "Total for one month", type: "rupees", hint: "Add up rent, electricity, internet and salaries." }, { key: "fixedCostsNote", label: "Note", type: "text" }] },
];

function Operations() {
  const { data, error, loading, refreshing, updatedAt, reload } = useApi<Row>("/api/admin/settings");
  if (error && !data) return <Card><ErrorState error={error} retry={reload} /></Card>;
  if (loading || !data) return <div aria-busy="true"><Skeleton className="h-96" /></div>;
  return (
    <div className="space-y-5">
      <div className="flex justify-end"><UpdatedAt updatedAt={updatedAt} refreshing={refreshing} onRefresh={reload} failed={!!error} /></div>
      <div className="grid gap-5 lg:grid-cols-2 lg:items-start">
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
    if (f.type === "list" && !String(v[f.key]).split(",").some((s) => s.trim())) errors[f.key] = "Write at least one";
  }
  const save = async () => {
    const ok = await confirm({
      title: "Save these changes?",
      message: <ul className="space-y-1">{changed.map((f) => <li key={f.key}><span className="text-mute">{f.label}:</span> <span className="line-through">{base[f.key] === "" ? "empty" : String(f.type === "toggle" ? (base[f.key] ? "On" : "Off") : base[f.key])}</span> to <b>{v[f.key] === "" ? "empty" : String(f.type === "toggle" ? (v[f.key] ? "On" : "Off") : v[f.key])}</b></li>)}</ul>,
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
          <Field key={f.key} label={`${f.label}${f.suffix ? ` (${f.suffix})` : f.type === "rupees" ? " (₹)" : ""}`} hint={f.hint} error={errors[f.key]}>
            <Input type={f.type === "number" || f.type === "rupees" ? "number" : "text"} inputMode={f.type === "text" || f.type === "list" ? undefined : "decimal"} value={String(v[f.key] ?? "")} disabled={!manage} onChange={(e) => setV({ ...v, [f.key]: e.target.value })} aria-invalid={!!errors[f.key]} />
          </Field>
        ))}
      </div>
      {manage
        ? <div className="mt-4 flex gap-2"><Button variant="primary" disabled={!changed.length || Object.keys(errors).length > 0} loading={busy} onClick={save}>Save</Button><Button disabled={!changed.length || busy} onClick={() => setV(init())}>Undo</Button></div>
        : <p className="mt-3 text-[14.5px] text-mute">Your account can see this but cannot change it.</p>}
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
      title: `Change what ${ROLES[r]} can do?`,
      message: <div className="space-y-2">{added.length > 0 && <p><b>Turn on:</b> {added.map(label).join(", ")}</p>}{removed.length > 0 && <p><b>Turn off:</b> {removed.map(label).join(", ")}</p>}<p className="text-[14.5px] text-mute">This changes for everyone with this role straight away.</p></div>,
      confirmLabel: "Save", tone: "danger",
    }))) return;
    setBusy("perm:" + r);
    try { const x = await api<Row>("/api/admin/users", { method: "PUT", body: { role: r, permissions: matrix[r] } }); toast("success", x.message); setMatrix(null); reload(); } catch (e) { toast("error", (e as Error).message); } finally { setBusy(null); }
  };

  return (
    <div className="space-y-5">
      <Card title="People who can sign in" action={<Button size="sm" variant="primary" icon="plus" onClick={() => setAdd(true)}>Add a person</Button>} padded={false}>
        <ul className="divide-y divide-line/70">
          {data.users.map((u: Row) => (
            <li key={u.id} className="space-y-3 px-5 py-5 md:px-6">
              <div className="flex items-start justify-between gap-3">
                <div className="min-w-0"><p className="truncate text-[16px] font-semibold text-ink">{u.name} {u.id === me?.user.id && <span className="font-normal text-mute">(you)</span>}</p><p className="truncate text-[14.5px] text-mute">{u.email}</p></div>
                <div className="flex shrink-0 flex-wrap justify-end gap-1.5">{!u.active && <Badge>Turned off</Badge>}{u.locked && <Badge tone="bad">Locked</Badge>}{u.defaultPassword && <Badge tone="warn">Temporary password</Badge>}</div>
              </div>
              <div className="grid items-center gap-3 sm:grid-cols-[1fr_auto_auto_auto]">
                <Select aria-label={`Role for ${u.name}`} value={u.role} disabled={u.id === me?.user.id}
                  onChange={async (e) => { const role = e.target.value as Role; if (await confirm({ title: "Change what they can do?", message: `${u.name} becomes ${ROLES[role]} and is signed out now.`, confirmLabel: "Change", tone: "danger" })) void patch(u.id, { role }); }}>
                  {Object.entries(ROLES).map(([k, l]) => <option key={k} value={k}>{l}</option>)}
                </Select>
                <Button size="sm" onClick={() => setReset(u)}>New password</Button>
                {u.locked ? <Button size="sm" onClick={async () => { if (await confirm({ title: `Unlock ${u.name}?`, message: "They typed a wrong password too many times. After this they can try again.", confirmLabel: "Unlock", tone: "primary" })) void patch(u.id, { unlock: true }, "Account unlocked"); }}>Unlock</Button> : <span className="hidden sm:block" />}
                <Button size="sm" variant={u.active ? "secondary" : "primary"} disabled={u.id === me?.user.id}
                  onClick={async () => { if (!u.active || (await confirm({ title: `Turn off ${u.name}?`, message: "They are signed out now and cannot sign in until you turn them on again.", confirmLabel: "Turn off", tone: "danger" }))) void patch(u.id, { active: !u.active }); }}>{u.active ? "Turn off" : "Turn on"}</Button>
              </div>
              <p className="text-[14.5px] text-mute">{u.lastLoginAt ? `Last signed in ${relTime(u.lastLoginAt)}` : "Has not signed in yet"}</p>
            </li>
          ))}
        </ul>
      </Card>

      <Card title="What each role can do" subtitle="Open a role to turn things on or off for it." padded={false}>
        <ul className="divide-y divide-line/70">
          {(Object.keys(ROLES) as Role[]).map((r) => {
            const open = openRole === r;
            const edited = r !== "super_admin" && !!matrix && JSON.stringify(matrix[r]) !== JSON.stringify(data.matrix[r]);
            return (
              <li key={r}>
                <button type="button" onClick={() => setOpenRole(open ? null : r)} className={cx("flex min-h-14 w-full items-center justify-between gap-3 px-4 text-left", FOCUS)} aria-expanded={open}>
                  <span><span className="block text-[16px] font-semibold text-ink">{ROLES[r]}</span><span className="text-[14.5px] text-mute">{r === "super_admin" ? "Can do everything" : `Can do ${m[r].length} of ${Object.keys(PERMISSIONS).length} things`}{edited ? ", not saved yet" : ""}</span></span>
                  <Icon name={open ? "chevronUp" : "chevronDown"} className="h-4 w-4 text-mute" />
                </button>
                {open && (
                  <div className="space-y-4 bg-paper px-4 pb-4 pt-1">
                    {r === "super_admin" && <p className="text-[14.5px] text-mute">The owner can always do everything.</p>}
                    {groups.map(([gname, perms]) => (
                      <div key={gname}>
                        <p className="mb-1 text-[15px] font-semibold text-ink">{gname}</p>
                        {perms.map(([k, label]) => <Toggle key={k} label={label} checked={m[r].includes(k)} disabled={r === "super_admin"} onChange={(on) => setMatrix({ ...m, [r]: on ? [...m[r], k] : m[r].filter((x) => x !== k) })} />)}
                      </div>
                    ))}
                    {edited && <div className="flex gap-2"><Button variant="primary" loading={busy === "perm:" + r} onClick={() => savePerms(r)}>Save for {ROLES[r]}</Button><Button onClick={() => setMatrix(null)}>Undo</Button></div>}
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      </Card>

      <Modal open={add} onClose={() => setAdd(false)} title="Add a person" size="sm" footer={<><Button onClick={() => setAdd(false)}>Cancel</Button><Button variant="primary" loading={busy === "create"} disabled={!form.name.trim() || !form.email.trim()} onClick={createAdmin}>Add</Button></>}>
        <div className="space-y-3">
          <Field label="Full name"><Input value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} /></Field>
          <Field label="Email"><Input type="email" value={form.email} onChange={(e) => setForm({ ...form, email: e.target.value })} autoCapitalize="off" /></Field>
          <Field label="Role"><Select value={form.role} onChange={(e) => setForm({ ...form, role: e.target.value })}>{Object.entries(ROLES).map(([k, l]) => <option key={k} value={k}>{l}</option>)}</Select></Field>
          <Field label="First password (optional)" hint="Leave it empty and PrintBar makes one. Or write 12 or more letters with a capital, a number and a sign like @."><Input type="text" value={form.password} onChange={(e) => setForm({ ...form, password: e.target.value })} autoComplete="off" /></Field>
        </div>
      </Modal>
      <Modal open={!!reset} onClose={() => setReset(null)} title={`Make a new password for ${reset?.name ?? ""}?`} size="sm" footer={<><Button onClick={() => setReset(null)}>Cancel</Button><Button variant="danger" loading={busy === "reset"} onClick={doReset}>Make new password</Button></>}>
        <p className="text-[15px] text-ink/70">You see the new password once, so copy it. {reset?.name} is signed out and must choose their own password when they sign in again.</p>
      </Modal>
      <Modal open={!!issued} onClose={() => setIssued(null)} title="New password" size="sm" footer={<Button variant="primary" onClick={() => setIssued(null)}>I have copied it</Button>}>
        <p className="text-[15px] text-ink/70">For {issued?.who}. You see it only once. Give it to them privately.</p>
        <p className="mt-3 select-all break-all rounded-xl bg-paper-2 p-3 font-mono text-[20px] text-ink">{issued?.pw}</p>
      </Modal>
    </div>
  );
}

/* ───────── security & sessions ───────── */
const device = (ua: string | null) => (!ua ? "Unknown device" : /iPhone|iPad/.test(ua) ? "iPhone or iPad" : /Android/.test(ua) ? "Android phone" : /Windows/.test(ua) ? "Windows computer" : /Mac/.test(ua) ? "Mac" : /Linux/.test(ua) ? "Linux computer" : "Browser");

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
    <div className="space-y-5">
      <Card title="Signed-in devices" subtitle={all ? "Everyone in your team" : "Where you are signed in now"} action={can("users.manage") ? <Button size="sm" onClick={() => setAll(!all)}>{all ? "Only mine" : "Show everyone"}</Button> : undefined} padded={false}>
        {error && !data ? <ErrorState error={error} retry={reload} /> : loading && !data ? <div className="p-4" aria-busy="true"><Skeleton className="h-24" /></div> : !data?.sessions.length ? <EmptyState icon="lock" title="No devices" /> : (
          <ul className="divide-y divide-line/70">
            {data.sessions.map((s: Row) => (
              <li key={s.id} className="flex items-center gap-3 px-5 py-4 md:px-6">
                <span className="grid h-10 w-10 shrink-0 place-items-center rounded-xl bg-paper-2 text-mute"><Icon name={/iPhone|Android/.test(device(s.userAgent)) ? "phone" : "kiosk"} /></span>
                <div className="min-w-0 flex-1"><p className="truncate text-[16px] font-semibold text-ink">{device(s.userAgent)} {s.current && <Badge tone="good">This device</Badge>}</p><p className="text-[14.5px] text-mute">{all ? `${s.userName}, ` : ""}used {relTime(s.lastSeenAt)}, signed in until {dateTime(s.expiresAt)}</p></div>
                {!s.current && <Button size="sm" onClick={() => revoke({ id: s.id }, { title: "Sign out this device?", message: `${device(s.userAgent)}${all ? ` for ${s.userName}` : ""} is signed out now.`, confirmLabel: "Sign out", tone: "danger" }, "Device signed out")}>Sign out</Button>}
              </li>
            ))}
          </ul>
        )}
        <div className="flex flex-wrap gap-2 border-t border-line/70 p-4">
          <Button icon="logout" onClick={() => revoke({ scope: "others" }, { title: "Sign out of all other devices?", message: "You stay signed in only on this device.", confirmLabel: "Sign out the others", tone: "danger" })}>Sign out other devices</Button>
          {can("users.manage") && <Button icon="logout" onClick={() => revoke({ scope: "all" }, { title: "Sign everyone out?", message: "Everyone else in your team is signed out now. You stay signed in here. Only the owner can do this.", confirmLabel: "Sign everyone out", tone: "danger", requireText: "SIGN OUT" })}>Sign everyone out</Button>}
        </div>
      </Card>
      <Card title="How your account is protected">
        <ul className="space-y-2 text-[15px] text-ink/70">
          {["Nobody can read your password, not even PrintBar.", "After 5 wrong passwords the account locks for 15 minutes.", "You are signed out after 7 days without use, or 30 days after you sign in.", "People can only do what their role allows.", "Refunds, prices, machine and settings changes are all kept in Activity history."].map((t) => <li key={t} className="flex gap-2"><Icon name="check" className="mt-0.5 h-4 w-4 text-ok" />{t}</li>)}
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
    <div className="grid gap-5 lg:grid-cols-2 lg:items-start">
      <div className="space-y-5">
        <Card title="My details">
          <dl className="mb-4 grid grid-cols-2 gap-4"><KV label="Email">{me.user.email}</KV><KV label="Role">{ROLES[me.user.role as Role]}</KV></dl>
          <Field label="Your name"><Input value={name} onChange={(e) => setName(e.target.value)} /></Field>
          <Button className="mt-3" variant="primary" disabled={name.trim() === me.user.name || name.trim().length < 2} loading={busy === "name"}
            onClick={async () => { setBusy("name"); try { const r = await api<Row>("/api/admin/profile", { method: "PATCH", body: { name } }); toast("success", r.message); reloadMe(); } catch (e) { toast("error", (e as Error).message); } finally { setBusy(null); } }}>Save name</Button>
        </Card>
        <Card title="Change password">
          {me.mustChangePassword && <div className="mb-3"><Notice tone="warn" title="Choose your own password">You are using a temporary password. Change it to continue.</Notice></div>}
          <div className="space-y-3">
            <Field label="Current password"><Input type="password" autoComplete="current-password" value={pw.current} onChange={(e) => setPw({ ...pw, current: e.target.value })} /></Field>
            <Field label="New password" hint="12 or more letters, with a capital, a small letter, a number and a sign like @"><Input type="password" autoComplete="new-password" value={pw.next} onChange={(e) => setPw({ ...pw, next: e.target.value })} /></Field>
            <Field label="New password again" error={pw.confirm && pw.confirm !== pw.next ? "The two passwords are not the same" : undefined}><Input type="password" autoComplete="new-password" value={pw.confirm} onChange={(e) => setPw({ ...pw, confirm: e.target.value })} /></Field>
          </div>
          <Button className="mt-3" variant="primary" disabled={!pw.current || !pw.next || pw.next !== pw.confirm} loading={busy === "pw"}
            onClick={async () => { setBusy("pw"); try { const r = await api<Row>("/api/admin/profile", { method: "POST", body: { current: pw.current, next: pw.next } }); toast("success", r.message); setPw({ current: "", next: "", confirm: "" }); reloadMe(); } catch (e) { toast("error", (e as Error).message); } finally { setBusy(null); } }}>Change password</Button>
        </Card>
      </div>
      <Card title="What you can do">
        <div className="space-y-3">
          {groups.map(([g, list]) => (
            <div key={g}>
              <p className="mb-1 text-[15px] font-semibold text-ink">{g}</p>
              <ul className="space-y-1">{list.map(([k, l]) => { const has = perms.includes(k as Permission); return <li key={k} className={cx("flex items-center gap-2 text-[15px]", has ? "text-ink" : "text-mute")}><Icon name={has ? "check" : "x"} className={cx("h-3.5 w-3.5", has ? "text-ok" : "text-mute")} />{l}<span className="sr-only">{has ? ", yes" : ", no"}</span></li>; })}</ul>
            </div>
          ))}
        </div>
      </Card>
    </div>
  );
}
