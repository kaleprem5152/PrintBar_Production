"use client";

import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { useCallback, useEffect, useState, useSyncExternalStore, type ReactNode } from "react";
import { api, MeContext, useApi, useMe, type Me } from "@/lib/client";
import { ROLES } from "@/lib/rbac";
import { Badge, Button, cx, FOCUS, Icon, Modal, Skeleton, UiProvider, useOnline, useUi } from "./ui";
import { canDo } from "./logic";

type NavItem = { href: string; label: string; icon: string; perm?: string };
type NavGroup = { title: string; items: NavItem[] };

export const NAV_GROUPS: NavGroup[] = [
  { title: "Operations", items: [
    { href: "/admin", label: "Overview", icon: "overview", perm: "overview.view" },
    { href: "/admin/jobs", label: "Print jobs", icon: "jobs", perm: "jobs.view" },
    { href: "/admin/printers", label: "Printers", icon: "printer", perm: "printers.view" },
    { href: "/admin/kiosks", label: "Kiosks", icon: "kiosk", perm: "kiosks.view" },
    { href: "/admin/inventory", label: "Inventory & maintenance", icon: "inventory", perm: "inventory.view" },
  ] },
  { title: "Finance", items: [
    { href: "/admin/payments", label: "Payments & refunds", icon: "payments", perm: "payments.view" },
    { href: "/admin/pricing", label: "Pricing", icon: "pricing", perm: "pricing.view" },
    { href: "/admin/analytics", label: "Analytics & reports", icon: "analytics", perm: "analytics.view" },
  ] },
  { title: "Administration", items: [
    { href: "/admin/notifications", label: "Notifications", icon: "bell" },
    { href: "/admin/customers", label: "Customers", icon: "users", perm: "customers.view" },
    { href: "/admin/selfies", label: "Selfies", icon: "camera", perm: "customers.view" },
    { href: "/admin/audit", label: "Audit log", icon: "audit", perm: "audit.view" },
    { href: "/admin/settings", label: "Settings", icon: "settings" },
  ] },
];
const ALL_ITEMS = NAV_GROUPS.flatMap((g) => g.items);
/** Phone bottom bar: four shortcuts plus "More" (opens the full menu). Later entries fill in when the user lacks a permission. */
const BOTTOM_PREFERRED = ["/admin", "/admin/jobs", "/admin/printers", "/admin/notifications", "/admin/kiosks", "/admin/payments"];
const SHORT: Record<string, string> = { "/admin/jobs": "Jobs", "/admin/notifications": "Alerts", "/admin/payments": "Payments" };
const isActive = (path: string, href: string) => (href === "/admin" ? path === "/admin" : path.startsWith(href));

export function AdminShell({ children }: { children: ReactNode }) {
  return (
    <UiProvider>
      <ShellInner>{children}</ShellInner>
    </UiProvider>
  );
}

type InstallEvt = Event & { prompt: () => Promise<void> };
/** PWA install prompt. The shell mounts it for the whole session so the early `beforeinstallprompt` event is never missed. */
const installStore = { evt: null as InstallEvt | null, installed: false, listeners: new Set<() => void>() };
const emitInstall = () => installStore.listeners.forEach((l) => l());
function subscribeInstall(cb: () => void) {
  installStore.listeners.add(cb);
  const onPrompt = (e: Event) => { e.preventDefault(); installStore.evt = e as InstallEvt; emitInstall(); };
  const onInstalled = () => { installStore.installed = true; emitInstall(); };
  window.addEventListener("beforeinstallprompt", onPrompt);
  window.addEventListener("appinstalled", onInstalled);
  return () => { installStore.listeners.delete(cb); window.removeEventListener("beforeinstallprompt", onPrompt); window.removeEventListener("appinstalled", onInstalled); };
}
export function useInstall() {
  const evt = useSyncExternalStore(subscribeInstall, () => installStore.evt, () => null);
  const standalone = useSyncExternalStore(subscribeInstall, () => installStore.installed || window.matchMedia("(display-mode: standalone)").matches, () => false);
  return { canInstall: !!evt && !standalone, installed: standalone, install: async () => { const e = installStore.evt; installStore.evt = null; emitInstall(); await e?.prompt(); } };
}

function ShellInner({ children }: { children: ReactNode }) {
  useInstall();
  const path = usePathname();
  const router = useRouter();
  const { data: me, error: meError, reload } = useApi<Me>("/api/admin/session", { interval: 20000 });
  // The drawer is tied to the path it was opened on, so navigating closes it without an effect.
  const [drawerPath, setDrawerPath] = useState<string | null>(null);
  const drawer = drawerPath === path;
  const setDrawer = (open: boolean) => setDrawerPath(open ? path : null);
  const [quick, setQuick] = useState(false);
  const online = useOnline();

  // Installability, the offline page and phone notifications all need the service worker.
  useEffect(() => { if ("serviceWorker" in navigator) navigator.serviceWorker.register("/sw.js").catch(() => {}); }, []);

  const signOut = useCallback(async () => {
    await api("/api/auth/logout", { method: "POST", body: {} }).catch(() => {});
    window.location.href = "/login";
  }, []);

  const visible = (n: NavItem) => !n.perm || canDo(me?.permissions, n.perm);
  const current = ALL_ITEMS.find((n) => isActive(path, n.href) && n.href !== "/admin") ?? ALL_ITEMS[0];
  const bell = me?.unread ?? 0;
  const bottomItems = BOTTOM_PREFERRED
    .map((h) => ALL_ITEMS.find((n) => n.href === h)!)
    .filter((n) => !n.perm || !me || canDo(me.permissions, n.perm))
    .slice(0, 4);

  const nav = (
    <nav aria-label="Main" className="scroll-thin flex-1 space-y-5 overflow-y-auto px-3 py-3">
      {NAV_GROUPS.map((g) => {
        const items = g.items.filter(visible);
        if (!items.length) return null;
        return (
          <div key={g.title}>
            <p className="mb-1 px-2 text-[11px] font-medium uppercase tracking-wide text-slate-400">{g.title}</p>
            <ul className="space-y-0.5">
              {items.map((n) => {
                const active = isActive(path, n.href);
                const badge = n.href === "/admin/notifications" ? (me?.alerts.critical ?? 0) : 0;
                return (
                  <li key={n.href}>
                    <Link href={n.href} aria-current={active ? "page" : undefined}
                      className={cx("flex min-h-9 items-center gap-2.5 rounded-md px-2 text-[13px] font-medium", FOCUS, active ? "bg-slate-100 text-slate-900" : "text-slate-600 hover:bg-slate-50 hover:text-slate-900")}>
                      <Icon name={n.icon} className={cx("h-4 w-4", active ? "text-blue-600" : "text-slate-400")} />
                      <span className="flex-1 truncate">{n.label}</span>
                      {badge > 0 && <span className="rounded bg-red-100 px-1.5 text-[11px] font-semibold leading-5 text-red-800" aria-label={`${badge} critical alerts`}>{badge}</span>}
                    </Link>
                  </li>
                );
              })}
            </ul>
          </div>
        );
      })}
    </nav>
  );

  const account = (
    <div className="border-t border-slate-200 p-3">
      <div className="flex items-center gap-2.5 px-1">
        <div className="grid h-8 w-8 shrink-0 place-items-center rounded-full bg-slate-200 text-xs font-semibold text-slate-700" aria-hidden>{me?.user.name.split(" ").map((s) => s[0]).slice(0, 2).join("") ?? "·"}</div>
        <div className="min-w-0 flex-1 leading-tight">
          <p className="truncate text-[13px] font-medium text-slate-900">{me?.user.name ?? "Loading…"}</p>
          <p className="truncate text-xs text-slate-500">{me ? ROLES[me.user.role as keyof typeof ROLES] ?? me.user.role : ""}</p>
        </div>
        <button type="button" onClick={signOut} aria-label="Sign out" title="Sign out" className={cx("grid h-9 w-9 place-items-center rounded-md text-slate-500 hover:bg-slate-100", FOCUS)}><Icon name="logout" className="h-4 w-4" /></button>
      </div>
    </div>
  );

  const brand = (
    <div className="flex h-14 items-center gap-2.5 border-b border-slate-200 px-4">
      <div className="grid h-7 w-7 place-items-center rounded-md bg-slate-900 text-white" aria-hidden><Icon name="printer" className="h-4 w-4" /></div>
      <div className="leading-tight"><p className="text-sm font-semibold text-slate-900">PrintBar</p><p className="text-[11px] text-slate-500">Operations console</p></div>
    </div>
  );

  return (
    <MeContext.Provider value={{ me: me ?? null, reloadMe: reload }}>
      <div className="min-h-dvh bg-slate-50 text-slate-900 lg:pl-60">
        <a href="#admin-main" className="sr-only focus:not-sr-only focus:fixed focus:left-2 focus:top-2 focus:z-[70] focus:rounded-md focus:bg-white focus:px-3 focus:py-2 focus:text-sm focus:shadow">Skip to content</a>

        <aside className="no-print fixed inset-y-0 left-0 z-30 hidden w-60 flex-col border-r border-slate-200 bg-white lg:flex">
          {brand}
          {nav}
          {account}
        </aside>

        {drawer && (
          <div className="no-print fixed inset-0 z-50 lg:hidden">
            <div className="absolute inset-0 bg-slate-900/40" onClick={() => setDrawer(false)} aria-hidden />
            <div role="dialog" aria-modal="true" aria-label="Navigation" className="absolute inset-y-0 left-0 flex w-72 max-w-[85%] flex-col bg-white shadow-xl">
              <div className="flex items-center justify-between pr-2">{brand}<button type="button" aria-label="Close menu" onClick={() => setDrawer(false)} className={cx("grid h-9 w-9 place-items-center rounded-md text-slate-500 hover:bg-slate-100", FOCUS)}><Icon name="x" className="h-4 w-4" /></button></div>
              {nav}
              {account}
            </div>
          </div>
        )}

        <header className="no-print sticky top-0 z-20 border-b border-slate-200 bg-white">
          <div className="flex h-14 items-center gap-1 px-3 md:px-6">
            <button type="button" aria-label="Open menu" onClick={() => setDrawer(true)} className={cx("grid h-10 w-10 place-items-center rounded-md text-slate-700 hover:bg-slate-100 lg:hidden", FOCUS)}><Icon name="menu" /></button>
            <div className="min-w-0 flex-1 px-1">
              <p className="truncate text-sm font-semibold text-slate-900">{current.label}</p>
            </div>
            {me && (
              <span className="mr-2 hidden items-center gap-2 text-xs text-slate-500 md:flex" title="Kiosks reporting a fresh heartbeat">
                <Badge tone={me.fleet.total === 0 ? "neutral" : me.fleet.online === me.fleet.total ? "good" : "warn"} dot>{me.fleet.online}/{me.fleet.total} kiosks online</Badge>
              </span>
            )}
            <span className="hidden sm:inline-flex"><Button size="sm" icon="zap" onClick={() => setQuick(true)}>Quick actions</Button></span>
            <button type="button" aria-label="Quick actions" onClick={() => setQuick(true)} className={cx("grid h-10 w-10 place-items-center rounded-md text-slate-600 hover:bg-slate-100 sm:hidden", FOCUS)}><Icon name="zap" /></button>
            <Link href="/admin/notifications" aria-label={`Notifications${bell ? `, ${bell} unread` : ""}`} className={cx("relative grid h-10 w-10 place-items-center rounded-md text-slate-600 hover:bg-slate-100", FOCUS)}>
              <Icon name="bell" />
              {bell > 0 && <span className="absolute right-1 top-1 grid min-w-[16px] place-items-center rounded-full bg-red-600 px-1 text-[10px] font-semibold leading-4 text-white">{bell > 99 ? "99+" : bell}</span>}
            </Link>
          </div>
          {!online && <div role="status" className="bg-slate-800 px-4 py-1.5 text-center text-xs text-white">You are offline. Data on screen may be out of date and actions will fail until the connection returns.</div>}
          {meError && !me && <div role="alert" className="bg-red-50 px-4 py-1.5 text-center text-xs text-red-800">Could not load your session ({meError.message}). Permissions-based controls are hidden until it loads.</div>}
          {me && me.alerts.critical > 0 && (
            <Link href="/admin/notifications?tab=alerts&severity=critical" className="flex items-center gap-2 border-t border-red-200 bg-red-50 px-4 py-1.5 text-[13px] font-medium text-red-900">
              <Icon name="alert" className="h-4 w-4" /><span className="flex-1 truncate">{me.alerts.critical} critical alert{me.alerts.critical > 1 ? "s" : ""} open</span><span className="text-xs">Review</span>
            </Link>
          )}
          {me && (me.fleet.paused > 0 || me.fleet.maintenance > 0) && (
            <div className="flex items-center gap-2 border-t border-amber-200 bg-amber-50 px-4 py-1.5 text-xs text-amber-900">
              <Icon name="pause" className="h-3.5 w-3.5" />
              {me.fleet.paused > 0 && <span>Printing paused on {me.fleet.paused} kiosk{me.fleet.paused > 1 ? "s" : ""}</span>}
              {me.fleet.maintenance > 0 && <span>{me.fleet.paused > 0 ? "· " : ""}{me.fleet.maintenance} in maintenance mode</span>}
            </div>
          )}
        </header>

        <main id="admin-main" tabIndex={-1} className="print-full mx-auto w-full max-w-[1360px] px-4 pb-[calc(env(safe-area-inset-bottom)+5.5rem)] pt-5 outline-none md:px-6 lg:pb-12">
          {me?.demo && (
            <div className="no-print mb-4"><Notice2 text={<><b>Demo dataset.</b> Sample data with simulated heartbeats. <Link href="/admin/settings?tab=system" className="font-medium underline">Manage</Link></>} /></div>
          )}
          {me?.mustChangePassword && (
            <div className="no-print mb-4"><Notice2 text={<>Default password in use. <Link href="/admin/settings?tab=profile" className="font-medium underline">Change it now</Link>.</>} /></div>
          )}
          {me || meError ? children : <div aria-busy="true" className="space-y-3"><Skeleton className="h-8 w-48" /><Skeleton className="h-32 w-full" /><Skeleton className="h-64 w-full" /></div>}
        </main>

        {/* Phone/tablet bottom navigation */}
        <nav aria-label="Primary" className="no-print pb-safe fixed inset-x-0 bottom-0 z-30 border-t border-slate-200 bg-white/95 shadow-[0_-4px_16px_-8px_rgba(15,23,42,0.15)] backdrop-blur lg:hidden">
          <ul className="mx-auto grid max-w-xl grid-cols-5">
            {bottomItems.map((n) => {
              const active = isActive(path, n.href);
              const badge = n.href === "/admin/notifications" ? (me?.alerts.critical ?? 0) || bell : 0;
              return (
                <li key={n.href}>
                  <Link href={n.href} aria-current={active ? "page" : undefined}
                    aria-label={badge > 0 ? `${SHORT[n.href] ?? n.label}, ${badge} new` : undefined}
                    className={cx("relative flex min-h-[58px] flex-col items-center justify-center gap-0.5 text-[11px] font-medium transition-colors", FOCUS, active ? "text-blue-600" : "text-slate-500 hover:text-slate-900")}>
                    {active && <span className="absolute inset-x-5 top-0 h-0.5 rounded-b bg-blue-600" aria-hidden />}
                    <span className={cx("relative grid h-7 w-12 place-items-center rounded-full transition-colors", active && "bg-blue-50")}>
                      <Icon name={n.icon} className="h-[22px] w-[22px]" strokeWidth={active ? 2.2 : 1.8} />
                      {badge > 0 && <span className="absolute -top-1 right-1 grid min-w-4 place-items-center rounded-full bg-red-600 px-1 text-[9px] font-bold leading-4 text-white" aria-hidden>{badge > 99 ? "99+" : badge}</span>}
                    </span>
                    <span className="max-w-full truncate px-1">{SHORT[n.href] ?? n.label}</span>
                  </Link>
                </li>
              );
            })}
            <li>
              <button type="button" onClick={() => setDrawer(true)} aria-label="More sections" aria-expanded={drawer}
                className={cx("flex min-h-[58px] w-full flex-col items-center justify-center gap-0.5 text-[11px] font-medium text-slate-500 hover:text-slate-900", FOCUS)}>
                <span className="grid h-7 w-12 place-items-center"><Icon name="menu" className="h-[22px] w-[22px]" strokeWidth={1.8} /></span>
                More
              </button>
            </li>
          </ul>
        </nav>

        <QuickActions open={quick} onClose={() => setQuick(false)} onDone={reload} navigate={(h) => { setQuick(false); router.push(h); }} />
      </div>
    </MeContext.Provider>
  );
}

function Notice2({ text }: { text: ReactNode }) {
  return <div className="flex items-start gap-2 rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-900"><Icon name="info" className="mt-0.5 h-4 w-4 shrink-0" /><p className="min-w-0 flex-1">{text}</p></div>;
}

function QuickRow({ id, busy, label, sub, disabled, onClick, danger }: { id: string; busy: string | null; label: string; sub: string; disabled?: boolean; onClick: () => void; danger?: boolean }) {
  return (
    <button type="button" disabled={disabled || busy !== null} onClick={onClick}
      className={cx("flex w-full items-center justify-between gap-3 rounded-md border px-3 py-2.5 text-left disabled:opacity-50", FOCUS, danger ? "border-red-200 hover:bg-red-50" : "border-slate-200 hover:bg-slate-50")}>
      <span className="min-w-0"><span className="block text-[13px] font-medium text-slate-900">{label}</span><span className="block text-xs text-slate-500">{sub}</span></span>
      {busy === id && <span className="h-4 w-4 animate-spin rounded-full border-2 border-slate-400 border-t-transparent" aria-label="Working" />}
    </button>
  );
}

type QuickKiosk ={ id: string; name: string; online: boolean; lastHeartbeat?: string | null };

function QuickActions({ open, onClose, onDone, navigate }: { open: boolean; onClose: () => void; onDone: () => void; navigate: (h: string) => void }) {
  const { me } = useMe();
  const { toast, confirm } = useUi();
  const [busy, setBusy] = useState<string | null>(null);
  const [conn, setConn] = useState<QuickKiosk[] | null>(null);
  const can = (p: string) => canDo(me?.permissions, p);

  const run = async (action: string, confirmOpts?: Parameters<typeof confirm>[0], needsServerConfirm = false) => {
    if (confirmOpts && !(await confirm(confirmOpts))) return;
    setBusy(action);
    try {
      const r = await api<{ message: string; kiosks?: QuickKiosk[] }>("/api/admin/quick", { method: "POST", body: { action, confirm: needsServerConfirm || !!confirmOpts } });
      if (r.kiosks) setConn(r.kiosks);
      toast("success", r.message);
      onDone();
    } catch (e) {
      toast("error", (e as Error).message);
    } finally {
      setBusy(null);
    }
  };

  return (
    <Modal open={open} onClose={onClose} title="Quick actions" size="lg">
      <div className="space-y-5">
        <div>
          <p className="mb-2 text-xs font-medium text-slate-500">Fleet controls (apply to all enabled kiosks)</p>
          <div className="grid gap-2 sm:grid-cols-2">
            <QuickRow busy={busy} id="pause_all" danger label="Pause all printing" sub="Stops new jobs on every kiosk" disabled={!can("printers.control")} onClick={() => run("pause_all", { title: "Pause all printing?", message: "Customers cannot start new print jobs on any enabled kiosk until you resume.", confirmLabel: "Pause printing", tone: "danger" })} />
            <QuickRow busy={busy} id="resume_all" label="Resume printing" sub="Re-enable on all kiosks" disabled={!can("printers.control")} onClick={() => run("resume_all", { title: "Resume printing on all kiosks?", confirmLabel: "Resume", tone: "primary" })} />
            <QuickRow busy={busy} id="maintenance_on" label="Maintenance mode on" sub="Show a maintenance screen to customers" disabled={!can("kiosks.control")} onClick={() => run("maintenance_on", { title: "Enable maintenance mode on all kiosks?", message: "Kiosks show a maintenance screen and stop taking jobs.", confirmLabel: "Enable", tone: "danger" })} />
            <QuickRow busy={busy} id="maintenance_off" label="Maintenance mode off" sub="Return kiosks to service" disabled={!can("kiosks.control")} onClick={() => run("maintenance_off", { title: "Disable maintenance mode on all kiosks?", confirmLabel: "Disable", tone: "primary" })} />
            <QuickRow busy={busy} id="test_all" label="Print a test page on every printer" sub="Uses one sheet per printer; queued for each kiosk agent" disabled={!can("printers.control")} onClick={() => run("test_all", { title: "Queue a test page on every printer?", message: "One sheet of paper is used on each enabled printer. Results appear in each printer's command history once agents report back.", confirmLabel: "Queue test pages", tone: "primary" })} />
            <QuickRow busy={busy} id="check_connectivity" label="Check heartbeats" sub="Read-only: shows which kiosks are reporting" disabled={!can("kiosks.view")} onClick={() => run("check_connectivity")} />
          </div>
          {conn && (
            <ul className="mt-3 divide-y divide-slate-100 rounded-md border border-slate-200 text-[13px]">
              {conn.map((k) => <li key={k.id} className="flex items-center justify-between px-3 py-2"><span>{k.name} <span className="text-slate-400">{k.id}</span></span><Badge tone={k.online ? "good" : "bad"} dot>{k.online ? "Reporting" : "No heartbeat"}</Badge></li>)}
            </ul>
          )}
        </div>
        <div>
          <p className="mb-2 text-xs font-medium text-slate-500">Go to</p>
          <div className="grid gap-2 sm:grid-cols-2">
            <QuickRow busy={busy} id="g1" label="Critical alerts" sub={`${me?.alerts.critical ?? 0} open`} onClick={() => navigate("/admin/notifications?tab=alerts&severity=critical")} />
            <QuickRow busy={busy} id="g2" label="Failed jobs" sub="Needs review" disabled={!can("jobs.view")} onClick={() => navigate("/admin/jobs?status=failed")} />
            <QuickRow busy={busy} id="g3" label="Pending refunds" sub="Requested or processing" disabled={!can("payments.view")} onClick={() => navigate("/admin/payments?tab=refunds")} />
            <QuickRow busy={busy} id="g4" label="Printer status" sub="Fleet health" disabled={!can("printers.view")} onClick={() => navigate("/admin/printers")} />
          </div>
        </div>
      </div>
    </Modal>
  );
}
