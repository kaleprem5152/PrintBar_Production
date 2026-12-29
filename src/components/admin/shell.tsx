"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { useCallback, useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { api, MeContext, useApi, useMe, type Me } from "@/lib/client";
import { ROLES } from "@/lib/rbac";
import { Logo } from "@/components/ui/Icon";
import { Badge, cx, FOCUS, Icon, Modal, Notice, Skeleton, UiProvider, useDialogBehaviour, useOnline, useUi } from "./ui";
import { canDo } from "./logic";

type NavItem = { href: string; label: string; icon: string; perm?: string };
type NavGroup = { title: string; items: NavItem[] };

export const NAV_GROUPS: NavGroup[] = [
  { title: "Every day", items: [
    { href: "/admin", label: "Home", icon: "home", perm: "overview.view" },
    { href: "/admin/jobs", label: "Orders", icon: "jobs", perm: "jobs.view" },
    { href: "/admin/payments", label: "Money", icon: "wallet", perm: "payments.view" },
    { href: "/admin/notifications", label: "Alerts", icon: "bell" },
  ] },
  { title: "Machine", items: [
    { href: "/admin/kiosks", label: "Kiosks", icon: "kiosk", perm: "kiosks.view" },
    { href: "/admin/printers", label: "Printers", icon: "printer", perm: "printers.view" },
    { href: "/admin/inventory", label: "Paper and ink", icon: "sheets", perm: "inventory.view" },
  ] },
  { title: "Business", items: [
    { href: "/admin/pricing", label: "Prices", icon: "pricing", perm: "pricing.view" },
    { href: "/admin/analytics", label: "Reports", icon: "analytics", perm: "analytics.view" },
    { href: "/admin/customers", label: "Customers", icon: "users", perm: "customers.view" },
    { href: "/admin/selfies", label: "Selfies", icon: "camera", perm: "customers.view" },
  ] },
  { title: "Account", items: [
    { href: "/admin/settings", label: "Settings", icon: "settings" },
    { href: "/admin/audit", label: "Activity history", icon: "audit", perm: "audit.view" },
  ] },
];
const ALL_ITEMS = NAV_GROUPS.flatMap((g) => g.items);
/** Phone bottom bar: four shortcuts plus "More" (opens the full menu). Later entries fill in when the user lacks a permission. */
const BOTTOM_PREFERRED = ["/admin", "/admin/jobs", "/admin/printers", "/admin/notifications", "/admin/kiosks", "/admin/payments"];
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
  const bell = me?.unread ?? 0;
  const critical = me?.alerts.critical ?? 0;
  const bottomItems = BOTTOM_PREFERRED
    .map((h) => ALL_ITEMS.find((n) => n.href === h)!)
    .filter((n) => !n.perm || !me || canDo(me.permissions, n.perm))
    .slice(0, 4);

  const nav = (
    <nav aria-label="Main" className="scroll-thin flex-1 space-y-4 overflow-y-auto px-4 pb-4 pt-1">
      {NAV_GROUPS.map((g) => {
        const items = g.items.filter(visible);
        if (!items.length) return null;
        return (
          <div key={g.title}>
            <p className="mb-1 px-3 text-[13px] font-medium text-mute">{g.title}</p>
            <ul className="space-y-0.5">
              {items.map((n) => {
                const active = isActive(path, n.href);
                const badge = n.href === "/admin/notifications" ? critical : 0;
                return (
                  <li key={n.href}>
                    <Link href={n.href} aria-current={active ? "page" : undefined}
                      className={cx("flex min-h-11 items-center gap-3 rounded-2xl px-3 lg:min-h-[38px] lg:rounded-xl text-[15.5px] font-medium transition-colors", FOCUS, active ? "bg-ink text-paper" : "text-ink/80 hover:bg-paper-2 hover:text-ink")}>
                      <Icon name={n.icon} className={cx("h-5 w-5", active ? "text-signal" : "text-ink/60")} />
                      <span className="flex-1 truncate">{n.label}</span>
                      {badge > 0 && <span className="grid h-6 min-w-6 place-items-center rounded-full bg-signal-strong px-1.5 text-[13px] font-semibold text-white" aria-label={`${badge} urgent alerts`}>{badge}</span>}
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
    <div className="border-t border-line p-4">
      <div className="flex items-center gap-3">
        <div className="min-w-0 flex-1 px-3 leading-tight">
          <p className="truncate text-[15.5px] font-semibold text-ink">{me?.user.name ?? "Loading…"}</p>
          <p className="mt-0.5 truncate text-[14px] text-mute">{me ? ROLES[me.user.role as keyof typeof ROLES] ?? me.user.role : ""}</p>
        </div>
        <button type="button" onClick={signOut} className={cx("inline-flex min-h-11 items-center gap-2 rounded-full border border-ink/15 bg-white px-4 text-[14.5px] font-semibold text-ink hover:border-ink/35", FOCUS)}>Sign out</button>
      </div>
    </div>
  );

  return (
    <MeContext.Provider value={{ me: me ?? null, reloadMe: reload }}>
      <div className="pb-admin min-h-dvh bg-paper text-ink lg:pl-[264px] print:bg-white print:pl-0">
        <a href="#admin-main" className="sr-only focus:not-sr-only focus:fixed focus:left-3 focus:top-3 focus:z-[70] focus:rounded-lg focus:bg-ink focus:px-4 focus:py-2 focus:text-paper">Skip to content</a>

        <aside className="fixed inset-y-0 left-0 z-30 hidden w-[264px] flex-col border-r border-line bg-paper lg:flex print:hidden">
          <Link href="/admin" aria-label="PrintBar home" className={cx("flex h-[72px] items-center px-7", FOCUS)}><Logo /></Link>
          {nav}
          {account}
        </aside>

        {drawer && <MenuDrawer onClose={() => setDrawer(false)}>{nav}{account}</MenuDrawer>}

        <header className="sticky top-0 z-20 border-b border-line/70 bg-paper/90 backdrop-blur-xl print:hidden">
          <div className="mx-auto flex h-16 max-w-[1240px] items-center gap-2 px-5 md:h-[72px] md:px-8">
            <Link href="/admin" aria-label="PrintBar home" className={cx("lg:hidden", FOCUS)}><Logo /></Link>
            {me && <p className="hidden text-[15px] text-ink/70 lg:block">{fleetText(me.fleet)}</p>}
            <div className="ml-auto flex items-center gap-2">
              <button type="button" onClick={() => setQuick(true)} aria-label="Machine controls"
                className={cx("inline-flex h-11 items-center justify-center gap-2 rounded-full border border-ink/15 bg-white text-[14.5px] font-semibold text-ink hover:border-ink/35 max-sm:w-11 sm:px-4", FOCUS)}>
                <Icon name="sliders" className="h-[19px] w-[19px]" /><span className="max-sm:hidden">Machine controls</span>
              </button>
              <Link href="/admin/notifications?tab=inbox" aria-label={`Messages${bell ? `, ${bell} unread` : ""}`} className={cx("relative grid h-11 w-11 place-items-center rounded-full border border-ink/15 bg-white text-ink hover:border-ink/35", FOCUS)}>
                <Icon name="bell" className="h-[19px] w-[19px]" />
                {bell > 0 && <span className="absolute -right-1 -top-1 grid h-[21px] min-w-[21px] place-items-center rounded-full bg-signal-strong px-1 text-[12px] font-semibold text-white">{bell > 99 ? "99+" : bell}</span>}
              </Link>
            </div>
          </div>
          {!online && <Strip role="status" tone="ink">No internet on this device. The numbers may be old and buttons will not work until it is back.</Strip>}
          {meError && !me && <Strip role="alert" tone="bad">Your account could not be loaded ({meError.message}). Some buttons are hidden until it loads.</Strip>}
          {me && me.fleet.paused > 0 && <Strip role="status" tone="warn">Printing is stopped on {me.fleet.paused} kiosk{me.fleet.paused > 1 ? "s" : ""}. Use Machine controls to start it again.</Strip>}
          {me && me.fleet.maintenance > 0 && <Strip role="status" tone="warn">{me.fleet.maintenance} kiosk{me.fleet.maintenance > 1 ? "s are" : " is"} closed for repair. Use Machine controls to open {me.fleet.maintenance > 1 ? "them" : "it"} again.</Strip>}
        </header>

        <main id="admin-main" tabIndex={-1} className="mx-auto w-full max-w-[1240px] px-5 pb-[calc(env(safe-area-inset-bottom)+7rem)] pt-7 outline-none md:px-8 md:pt-10 lg:pb-16 print:max-w-none print:p-0">
          {(me?.demo || me?.mustChangePassword) && (
            <div className="mb-6 space-y-3 print:hidden">
              {me.demo && <Notice tone="warn" title="Sample data">These are example numbers, not a real kiosk. <Link href="/admin/settings?tab=system" className="font-semibold text-ink underline underline-offset-2">Change this</Link></Notice>}
              {me.mustChangePassword && <Notice tone="warn" title="Set your own password">You are using a temporary password. <Link href="/admin/settings?tab=profile" className="font-semibold text-ink underline underline-offset-2">Change it now</Link></Notice>}
            </div>
          )}
          {me || meError ? children : <div aria-busy="true" className="space-y-4"><Skeleton className="h-12 w-64" /><Skeleton className="h-40 w-full" /><Skeleton className="h-64 w-full" /></div>}
        </main>

        {/* Phone and tablet bottom navigation */}
        <nav aria-label="Primary" className="pb-safe fixed inset-x-0 bottom-0 z-30 border-t border-line bg-white lg:hidden print:hidden">
          <ul className="mx-auto grid max-w-xl grid-cols-5">
            {bottomItems.map((n) => {
              const active = isActive(path, n.href);
              const badge = n.href === "/admin/notifications" ? critical : 0;
              return (
                <li key={n.href}>
                  <Link href={n.href} aria-current={active ? "page" : undefined}
                    aria-label={badge > 0 ? `${n.label}, ${badge} urgent` : undefined}
                    className={cx("flex min-h-[68px] flex-col items-center justify-center gap-1 text-[13px] font-medium", FOCUS, active ? "text-ink" : "text-mute")}>
                    <span className={cx("relative grid h-8 w-14 place-items-center rounded-full", active && "bg-ink text-paper")}>
                      <Icon name={n.icon} className="h-[21px] w-[21px]" />
                      {badge > 0 && <span className="absolute -right-0.5 -top-1 grid h-5 min-w-5 place-items-center rounded-full bg-signal-strong px-1 text-[12px] font-semibold text-white" aria-hidden>{badge > 99 ? "99+" : badge}</span>}
                    </span>
                    {n.label}
                  </Link>
                </li>
              );
            })}
            <li>
              <button type="button" onClick={() => setDrawer(true)} aria-label="More pages" aria-expanded={drawer}
                className={cx("flex min-h-[68px] w-full flex-col items-center justify-center gap-1 text-[13px] font-medium", FOCUS, bottomItems.some((n) => isActive(path, n.href)) ? "text-mute" : "text-ink")}>
                <span className={cx("grid h-8 w-14 place-items-center rounded-full", !bottomItems.some((n) => isActive(path, n.href)) && "bg-ink text-paper")}><Icon name="menu" className="h-[21px] w-[21px]" /></span>
                More
              </button>
            </li>
          </ul>
        </nav>

        <QuickActions open={quick} onClose={() => setQuick(false)} onDone={reload} />
      </div>
    </MeContext.Provider>
  );
}

function fleetText(f: Me["fleet"]) {
  if (!f.total) return "No kiosk connected yet";
  if (f.total === 1) return f.online ? "Your kiosk is working" : "Your kiosk is not working right now";
  return f.online === f.total ? `All ${f.total} kiosks are working` : `${f.online} of ${f.total} kiosks are working`;
}

function Strip({ tone, role, children }: { tone: "ink" | "warn" | "bad"; role: "status" | "alert"; children: ReactNode }) {
  return <div role={role} className={cx("px-5 py-2.5 text-center text-[14.5px] font-medium", tone === "ink" ? "bg-ink text-paper" : tone === "warn" ? "bg-warn-soft text-warn-strong" : "bg-bad-soft text-bad")}>{children}</div>;
}

/** Full menu on phones: slides in from the left, Escape or a tap outside closes it. */
function MenuDrawer({ onClose, children }: { onClose: () => void; children: ReactNode }) {
  const panel = useRef<HTMLDivElement>(null);
  useDialogBehaviour(true, onClose, panel);
  return (
    <div className="fixed inset-0 z-50 lg:hidden print:hidden">
      <div className="animate-fade-in absolute inset-0 bg-ink/45" onClick={onClose} aria-hidden />
      <div ref={panel} role="dialog" aria-modal="true" aria-label="Menu" tabIndex={-1} className="animate-slide-in pb-safe absolute inset-y-0 left-0 flex w-[320px] max-w-[88%] flex-col bg-paper shadow-xl outline-none">
        <div className="flex h-[72px] items-center justify-between border-b border-line pl-7 pr-4">
          <Logo />
          <button type="button" data-dialog-close aria-label="Close menu" onClick={onClose} className={cx("grid h-11 w-11 place-items-center rounded-full border border-ink/15 bg-white text-ink", FOCUS)}><Icon name="x" className="h-[18px] w-[18px]" /></button>
        </div>
        {children}
      </div>
    </div>
  );
}

function QuickRow({ busy, id, icon, label, sub, disabled, onClick }: { id: string; icon: string; busy: string | null; label: string; sub: string; disabled?: boolean; onClick: () => void }) {
  return (
    <button type="button" disabled={disabled || busy !== null} onClick={onClick}
      className={cx("flex w-full items-center gap-4 py-3.5 text-left disabled:opacity-45", FOCUS)}>
      <span className="grid h-11 w-11 shrink-0 place-items-center rounded-2xl bg-paper-2 text-ink"><Icon name={icon} /></span>
      <span className="min-w-0 flex-1"><span className="block text-[16px] font-semibold text-ink">{label}</span><span className="block text-[14.5px] leading-snug text-mute">{sub}</span></span>
      {busy === id ? <span className="h-5 w-5 animate-spin rounded-full border-2 border-ink border-t-transparent" aria-label="Working" /> : <Icon name="chevronRight" className="h-4 w-4 text-mute" />}
    </button>
  );
}

type QuickKiosk = { id: string; name: string; online: boolean; lastHeartbeat?: string | null };

/** The few switches an owner needs, for every kiosk at once. One kiosk alone is changed on the Kiosks page. */
function QuickActions({ open, onClose, onDone }: { open: boolean; onClose: () => void; onDone: () => void }) {
  const { me } = useMe();
  const { toast, confirm } = useUi();
  const [busy, setBusy] = useState<string | null>(null);
  const [conn, setConn] = useState<QuickKiosk[] | null>(null);
  const can = (p: string) => canDo(me?.permissions, p);
  const all = (me?.fleet.total ?? 0) > 1 ? "all kiosks" : "the kiosk";

  const run = async (action: string, confirmOpts?: Parameters<typeof confirm>[0]) => {
    if (confirmOpts && !(await confirm(confirmOpts))) return;
    setBusy(action);
    try {
      const r = await api<{ message: string; kiosks?: QuickKiosk[] }>("/api/admin/quick", { method: "POST", body: { action, confirm: !!confirmOpts } });
      if (r.kiosks) setConn(r.kiosks);
      toast("success", r.message);
      onDone();
    } catch (e) {
      toast("error", (e as Error).message);
    } finally {
      setBusy(null);
    }
  };
  const row = { busy };
  const paused = (me?.fleet.paused ?? 0) > 0;
  const closed = (me?.fleet.maintenance ?? 0) > 0;
  const every = me?.fleet.total ?? 0;

  return (
    <Modal open={open} onClose={onClose} title="Machine controls" size="md">
      <p className="text-[15px] text-ink/70">These work on {all}.</p>
      <div className="mt-2 divide-y divide-line/70">
        {(!paused || me!.fleet.paused < every) && <QuickRow {...row} id="pause_all" icon="pause" label="Stop printing" sub="Customers cannot print until you start it again" disabled={!can("printers.control")} onClick={() => run("pause_all", { title: "Stop printing?", message: `Nobody can print on ${all} until you press Start printing.`, confirmLabel: "Stop printing", tone: "danger" })} />}
        {paused && <QuickRow {...row} id="resume_all" icon="play" label="Start printing" sub="Customers can print again" disabled={!can("printers.control")} onClick={() => run("resume_all", { title: "Start printing again?", confirmLabel: "Start printing", tone: "primary" })} />}
        {(!closed || me!.fleet.maintenance < every) && <QuickRow {...row} id="maintenance_on" icon="wrench" label="Close for repair" sub="The kiosk screen tells customers it is being repaired" disabled={!can("kiosks.control")} onClick={() => run("maintenance_on", { title: "Close for repair?", message: "The screen shows a repair message and takes no new orders.", confirmLabel: "Close for repair", tone: "danger" })} />}
        {closed && <QuickRow {...row} id="maintenance_off" icon="check" label="Open again" sub="Repair is finished, take orders again" disabled={!can("kiosks.control")} onClick={() => run("maintenance_off", { title: "Open again?", confirmLabel: "Open", tone: "primary" })} />}
        <QuickRow {...row} id="test_all" icon="printer" label="Print a test page" sub="Uses one sheet of paper on each printer" disabled={!can("printers.control")} onClick={() => run("test_all", { title: "Print a test page on every printer?", message: "Each printer uses one sheet. It starts when the kiosk next checks in.", confirmLabel: "Print test page", tone: "primary" })} />
        <QuickRow {...row} id="check_connectivity" icon="wifi" label="Check connection" sub="See if the kiosk is connected right now" disabled={!can("kiosks.view")} onClick={() => run("check_connectivity")} />
      </div>
      {conn && (
        <ul className="mt-3 divide-y divide-line/70 rounded-2xl bg-paper px-4 text-[15px]">
          {conn.map((k) => <li key={k.id} className="flex items-center justify-between gap-3 py-3"><span className="font-medium">{k.name}</span><Badge tone={k.online ? "good" : "bad"} status>{k.online ? "Connected" : "Not connected"}</Badge></li>)}
        </ul>
      )}
    </Modal>
  );
}
