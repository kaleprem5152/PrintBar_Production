/**
 * Pure, dependency-free admin UI logic. Kept free of aliases/JSX so it can be unit-tested with
 * `node --experimental-strip-types --test` (see tests/admin_ui_logic.test.js).
 */

export type Freshness = "current" | "stale" | "unavailable";

/** Default heartbeat staleness window; mirrors HB_STALE_MS on the server. Prefer the server's `online` flag when present. */
export const DEFAULT_STALE_MS = 90_000;

export function toMs(v: string | number | Date | null | undefined): number | null {
  if (v === null || v === undefined || v === "") return null;
  const t = v instanceof Date ? v.getTime() : typeof v === "number" ? v : Date.parse(v);
  return Number.isFinite(t) ? t : null;
}

/**
 * Classify telemetry by comparing its timestamp with a reference "now" (prefer the server's generatedAt, so a skewed
 * browser clock cannot make fresh data look stale). No timestamp => unavailable (never guessed).
 */
export function classifyFreshness(at: string | number | Date | null | undefined, nowMs: number, staleMs = DEFAULT_STALE_MS): { state: Freshness; ageMs: number | null } {
  const t = toMs(at);
  if (t === null) return { state: "unavailable", ageMs: null };
  const ageMs = Math.max(0, nowMs - t);
  return { state: ageMs > staleMs ? "stale" : "current", ageMs };
}

export function formatAge(ageMs: number | null | undefined): string {
  if (ageMs === null || ageMs === undefined || !Number.isFinite(ageMs)) return "never";
  const s = Math.round(ageMs / 1000);
  if (s < 10) return "just now";
  if (s < 60) return `${s} sec ago`;
  const m = Math.round(s / 60);
  if (m < 60) return `${m} min ago`;
  const h = Math.round(m / 60);
  if (h < 48) return h === 1 ? "1 hour ago" : `${h} hours ago`;
  return `${Math.round(h / 24)} days ago`;
}

export type Confidence = "measured" | "estimated" | "manual" | "unavailable";

/** Paper-level provenance label. telemetry = reported by the printer/agent; estimated = counted from pages; manual = typed by an operator. */
export function paperConfidence(source: string | null | undefined, remaining: number | null | undefined): { kind: Confidence; label: string; hint: string } {
  if (remaining === null || remaining === undefined) return { kind: "unavailable", label: "Unavailable", hint: "No paper level has been reported or entered" };
  if (source === "telemetry") return { kind: "measured", label: "Measured", hint: "Reported by the printer through the kiosk agent" };
  if (source === "manual") return { kind: "manual", label: "Manual entry", hint: "Entered by an operator; not verified by a sensor" };
  if (source === "estimated") return { kind: "estimated", label: "Estimated", hint: "Counted down from pages printed; no sensor reading" };
  return { kind: "estimated", label: "Estimated", hint: "Source not recorded; treated as an estimate" };
}

export type PaperState = "unavailable" | "out" | "low" | "ok";

/** Low threshold matches the server alert rule (<= 10% of capacity). */
export function paperState(remaining: number | null | undefined, capacity: number | null | undefined): PaperState {
  if (remaining === null || remaining === undefined) return "unavailable";
  if (remaining <= 0) return "out";
  const cap = capacity && capacity > 0 ? capacity : 250;
  return remaining <= Math.round(cap * 0.1) ? "low" : "ok";
}

export function paperPercent(remaining: number | null | undefined, capacity: number | null | undefined): number | null {
  if (remaining === null || remaining === undefined) return null;
  const cap = capacity && capacity > 0 ? capacity : 250;
  return Math.max(0, Math.min(100, Math.round((remaining / cap) * 100)));
}

/** Plain words for owners and staff, not system states. */
const KNOWN_JOB_LABELS: Record<string, string> = {
  created: "Not paid",
  uploaded: "Not paid",
  awaiting_payment: "Waiting for payment",
  payment_successful: "Paid, not printed yet",
  queued: "Paid, not printed yet",
  claimed: "Getting ready",
  processing: "Getting ready",
  printing: "Printing now",
  completed: "Printed",
  failed: "Not printed",
  partially_completed: "Partly printed",
  cancelled: "Cancelled",
  refund_pending: "Refund on the way",
  refunded: "Money returned",
  requires_manual_review: "Needs checking",
  manual_review: "Needs checking",
};

export function jobStatusLabel(s: string): string {
  return KNOWN_JOB_LABELS[s] ?? s.replace(/_/g, " ").replace(/^\w/, (c) => c.toUpperCase());
}

/** Statuses considered in-flight (not terminal). Includes the `created`/`claimed` values the order mirror really writes. */
export const LIVE_JOB_STATUSES = ["created", "uploaded", "awaiting_payment", "payment_successful", "queued", "claimed", "processing", "printing"];
export const FAILED_JOB_STATUSES = ["failed", "partially_completed", "refund_pending"];

/** Status filter chips derived from the keys the API actually returned, so unknown statuses are never silently hidden. */
export function deriveStatusChips(statusCounts: Record<string, number> | null | undefined): { value: string; label: string; count: number }[] {
  // `manual_review` is an additive overlapping count (also inside `failed`): not a real status value, so no chip and not in the total.
  const entries = Object.entries(statusCounts ?? {}).filter(([k]) => k !== "manual_review");
  const total = entries.reduce((a, [, n]) => a + n, 0);
  const order = ["failed", "partially_completed", "refund_pending", "created", "queued", "claimed", "printing", "completed"];
  const rank = (k: string) => (order.indexOf(k) === -1 ? 99 : order.indexOf(k));
  const chips = entries
    .filter(([, n]) => n > 0)
    .sort((a, b) => rank(a[0]) - rank(b[0]) || a[0].localeCompare(b[0]))
    .map(([value, count]) => ({ value, label: jobStatusLabel(value), count }));
  return [{ value: "", label: "All", count: total }, ...chips];
}

export function sumStatuses(statusCounts: Record<string, number> | null | undefined, keys: string[]): number {
  return keys.reduce((a, k) => a + (statusCounts?.[k] ?? 0), 0);
}

export type ThermalView = {
  cpuTempC: number | null;
  cabinetTempC: number | null;
  tempSource: string | null;
  fanState: string | null;
  controlMode: string | null;
  lastTransitionAt: string | null;
  lastTransitionReason: string | null;
  /** The agent reports a boolean (is a print job active); tolerate a legacy job-id string. */
  activeJob: boolean | string | null;
  fault: string | null;
  telemetryAt: string | null;
  board: BoardView | null;
};

export type BoardView = {
  connected: boolean;
  firmware: string | null;
  printerTempC: number | null;
  airHumidityPct: number | null;
  flap: string | null;
  paper: boolean | null;
  rollerOn: boolean | null;
  fault: string | null;
};

const str = (v: unknown): string | null => (typeof v === "string" && v.trim() ? v : null);
const numOrNull = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);

const boolOrNull = (v: unknown): boolean | null => (typeof v === "boolean" ? v : null);

function extractBoard(raw: unknown): BoardView | null {
  if (!raw || typeof raw !== "object") return null;
  const b = raw as Record<string, unknown>;
  return {
    connected: b.connected === true,
    firmware: str(b.firmware),
    printerTempC: numOrNull(b.printerTempC),
    airHumidityPct: numOrNull(b.airHumidityPct),
    flap: str(b.flap),
    paper: boolOrNull(b.paper),
    rollerOn: boolOrNull(b.rollerOn),
    fault: str(b.fault),
  };
}

/**
 * Read the heartbeat `thermal` object (devices.thermal) if (and only if) the API returns it on the kiosk record
 * (GET /api/admin/kiosks does; null before the first valid report, which yields null here and the UI shows "Unavailable").
 * Never fabricates values.
 */
export function extractThermal(kiosk: unknown): ThermalView | null {
  if (!kiosk || typeof kiosk !== "object") return null;
  const k = kiosk as Record<string, unknown>;
  const raw = k.thermal ?? (k.config && typeof k.config === "object" ? (k.config as Record<string, unknown>).thermal : undefined);
  if (!raw || typeof raw !== "object") return null;
  const t = raw as Record<string, unknown>;
  const view: ThermalView = {
    cpuTempC: numOrNull(t.cpuTempC),
    cabinetTempC: numOrNull(t.cabinetTempC),
    tempSource: str(t.tempSource),
    fanState: str(t.fanState),
    controlMode: str(t.controlMode),
    lastTransitionAt: str(t.lastTransitionAt),
    lastTransitionReason: str(t.lastTransitionReason),
    activeJob: typeof t.activeJob === "boolean" ? t.activeJob : str(t.activeJob),
    fault: str(t.fault),
    telemetryAt: str(t.telemetryAt),
    board: extractBoard(t.board),
  };
  const any = Object.values(view).some((v) => v !== null);
  return any ? view : null;
}

/**
 * The print_jobs mirror projects requires_manual_review as status "failed" + errorCode "manual_review"
 * (order-state mirrorJobStatus / orders.ts). A resolved order's errorCode becomes its failure reason, so this is only true while open.
 */
export function isManualReviewJob(job: { status?: string | null; errorCode?: string | null } | null | undefined): boolean {
  if (!job) return false;
  return job.status === "requires_manual_review" || job.status === "manual_review" || (job.status === "failed" && job.errorCode === "manual_review");
}

/** Orders whose status needs a human decision (from /api/admin/orders; the print_jobs mirror does not carry this state). */
export function countManualReview(orders: { status: string }[] | null | undefined): number {
  return (orders ?? []).filter((o) => o.status === "requires_manual_review").length;
}

/** Whole-minute fan override durations offered in the UI (server accepts 60..1800 whole seconds). */
export const FAN_OVERRIDE_MINUTES = [1, 2, 5, 10, 15, 30] as const;

/** Body for POST /api/admin/kiosks/[id] fan_override. Returns null for an invalid duration; `off` always carries confirm:true. */
export function buildFanOverrideBody(state: string, minutes: number): { command: "fan_override"; state: "on" | "off"; seconds: number; confirm?: true } | null {
  if (state !== "on" && state !== "off") return null;
  if (!Number.isInteger(minutes) || minutes < 1 || minutes > 30) return null;
  const body: { command: "fan_override"; state: "on" | "off"; seconds: number; confirm?: true } = { command: "fan_override", state, seconds: minutes * 60 };
  if (state === "off") body.confirm = true;
  return body;
}

/** Prefer the server-side exact KPI (kpis.manualReviewCount); fall back to the latest-100-orders count only when the field is absent. */
export function resolveManualReview(kpis: { manualReviewCount?: unknown } | null | undefined, orders: { status: string }[] | null | undefined): { count: number | null; exact: boolean } {
  const n = kpis?.manualReviewCount;
  if (typeof n === "number" && Number.isFinite(n) && n >= 0) return { count: n, exact: true };
  return { count: orders ? countManualReview(orders) : null, exact: false };
}

/** Tab label for the Manual review tab; plain label when the count is not known. */
export function manualReviewTabLabel(statusCounts: Record<string, number> | null | undefined): string {
  const n = statusCounts?.manual_review;
  return typeof n === "number" && Number.isFinite(n) && n > 0 ? `Needs checking (${n})` : "Needs checking";
}

/** Permission gate used for UI affordances only; the server enforces RBAC. */
export function canDo(perms: readonly string[] | null | undefined, p: string): boolean {
  return !!perms && perms.includes(p);
}

/** Next sort state when a column header is clicked. */
export function nextSort(cur: { key: string; dir: "asc" | "desc" }, key: string): { key: string; dir: "asc" | "desc" } {
  return { key, dir: cur.key === key && cur.dir === "desc" ? "asc" : "desc" };
}

export type Todo = { id: string; tone: "bad" | "warn"; title: string; text: string; action: string; href: string };
type TodoPrinter = { id: string; name: string; live: string; errorMessage?: string | null; paperRemaining?: number | null; paperCapacity?: number | null };
type TodoKiosk = { id: string; name: string; enabled: boolean; online: boolean; lastHeartbeat?: string | null; printers: TodoPrinter[] };
type TodoAlert = { id: number; type: string; severity: string; title: string; details?: string | null; suggestedAction?: string | null; kioskId?: string | null; printerId?: string | null };

/** Alerts that say the same thing as a kiosk or printer state already listed. */
const KIOSK_DOWN_ALERTS = ["kiosk_offline", "pi_offline"];
const PRINTER_STATE_ALERTS: Record<string, string> = { printer_disconnected: "down", printer_error: "down", paper_jam: "down", paper_out: "paper", paper_low: "paper" };
const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/** What the owner should do now, most urgent first, in plain sentences. Pure: it only rephrases what the overview API returned. */
export function buildTodos(d: { kiosks: TodoKiosk[]; alerts: TodoAlert[]; failed: number; review: number; nowMs: number; perms: readonly string[] | null | undefined }): Todo[] {
  const out: Todo[] = [];
  const covered = new Set<string>();
  const can = (p: string) => canDo(d.perms, p);
  const printersHref = can("printers.view") ? "/admin/printers" : "/admin/notifications";
  for (const k of d.kiosks) {
    if (!k.enabled) continue;
    if (!k.online) {
      covered.add(`kiosk:${k.id}`);
      const { ageMs } = classifyFreshness(k.lastHeartbeat, d.nowMs);
      out.push({ id: `kiosk-${k.id}`, tone: "bad", title: `${k.name} is not connected`, text: `Check that the kiosk has power and internet. ${ageMs === null ? "It has not connected yet." : `Last seen ${formatAge(ageMs)}.`}`, action: "See kiosk", href: can("kiosks.view") ? "/admin/kiosks" : "/admin/notifications" });
      continue; // printer and paper values are old while the kiosk is away
    }
    for (const p of k.printers) {
      if (p.live === "error" || p.live === "disconnected") {
        covered.add(`down:${p.id}`);
        out.push(p.live === "error"
          ? { id: `printer-${p.id}`, tone: "bad", title: `${p.name} has a problem`, text: p.errorMessage || "Look at the printer screen, fix what it shows, then print a test page.", action: "See printer", href: printersHref }
          : { id: `printer-${p.id}`, tone: "bad", title: `${p.name} is not connected`, text: "Check that the printer is switched on and its cable is plugged in.", action: "See printer", href: printersHref });
      }
      const paper = paperState(p.paperRemaining, p.paperCapacity);
      if (p.live !== "disabled" && (paper === "out" || paper === "low")) {
        covered.add(`paper:${p.id}`);
        out.push(paper === "out"
          ? { id: `paper-${p.id}`, tone: "bad", title: `${p.name} has no paper`, text: "Customers cannot print on it until you add paper.", action: "Add paper", href: printersHref }
          : { id: `paper-${p.id}`, tone: "warn", title: `${p.name} is low on paper`, text: `About ${plural(p.paperRemaining ?? 0, "sheet", "sheets")} left. Add paper soon.`, action: "Add paper", href: printersHref });
      }
    }
  }
  for (const a of d.alerts) {
    if (a.severity === "info") continue;
    if (a.kioskId && covered.has(`kiosk:${a.kioskId}`) && (KIOSK_DOWN_ALERTS.includes(a.type) || a.type in PRINTER_STATE_ALERTS)) continue;
    if (a.printerId && a.type in PRINTER_STATE_ALERTS && covered.has(`${PRINTER_STATE_ALERTS[a.type]}:${a.printerId}`)) continue;
    out.push({ id: `alert-${a.id}`, tone: a.severity === "critical" ? "bad" : "warn", title: a.title, text: a.suggestedAction || a.details || "Open the alert to see what to do.", action: "See alert", href: "/admin/notifications" });
  }
  if (can("jobs.view")) {
    // Orders to check are stored as failed too, so take them off the failed count.
    const failed = Math.max(0, d.failed - d.review);
    if (d.review > 0) out.push({ id: "review", tone: "warn", title: plural(d.review, "order needs checking", "orders need checking"), text: "The kiosk is not sure if the pages came out. Look at the order and tell PrintBar.", action: "Check now", href: "/admin/jobs?tab=manual" });
    if (failed > 0) out.push({ id: "failed", tone: "warn", title: plural(failed, "order did not print", "orders did not print"), text: "Look at each one and return the money if the customer did not get the pages.", action: "See orders", href: "/admin/jobs?status=failed" });
  }
  return out.sort((a, b) => Number(b.tone === "bad") - Number(a.tone === "bad"));
}

/** 13 -> "1 pm to 2 pm" */
export function hourRange(h: number): string {
  const f = (x: number) => `${x % 12 || 12} ${x % 24 < 12 ? "am" : "pm"}`;
  return `${f(h)} to ${f(h + 1)}`;
}

/* ───────── activity history: action codes in plain words ───────── */
const AUDIT_TEXT: Record<string, string> = {
  "auth.login": "Signed in", "auth.logout": "Signed out", "auth.login_failed": "Wrong password at sign in", "auth.password_change": "Changed their password", "auth.password_change_failed": "Tried to change password with a wrong one",
  "job.retry": "Printed an order again", "job.cancel": "Cancelled an order", "job.reconcile": "Checked an order's payment", "job.resolve_review": "Answered if an order printed",
  "refund.initiate": "Returned money for an order", "refund.reconcile": "Checked a refund with Cashfree", "refund.sync": "Checked all refunds with Cashfree", "reconciliation.run": "Checked payments with Cashfree",
  "printer.config": "Changed printer settings", "printer.pause": "Stopped a printer", "printer.resume": "Started a printer", "printer.test_print": "Printed a test page", "printer.test": "Printed a test page", "printer.clear_queue": "Cleared waiting prints", "printer.refill": "Added paper", "printer.maintenance_log": "Wrote down a repair", "printer.maintenance": "Wrote down a repair",
  "kiosk.config": "Changed kiosk settings", "kiosk.command": "Sent an instruction to a kiosk", "kiosk.maintenance": "Turned repair mode on or off",
  "kiosk.pairing.created": "Made a code to connect a kiosk", "kiosk.pairing.used": "Connected a kiosk", "kiosk.pair.failed": "A kiosk could not connect", "kiosk.device.revoked": "Disconnected a kiosk", "kiosk.device.rotated": "Renewed a kiosk's connection", "kiosk.session.minted": "Kiosk screen got ready to open", "kiosk.session.started": "Kiosk screen opened", "kiosk.session.enter_failed": "Kiosk screen could not open",
  "quick.test_all": "Printed a test page on every printer", "quick.pause_all": "Stopped all printing", "quick.resume_all": "Started all printing",
  "pricing.publish": "Changed prices", "inventory.create": "Added a new store item", "inventory.threshold": "Changed a buy-more reminder", "inventory.purchase": "Added stock that was bought", "inventory.consume": "Took stock out", "inventory.adjust": "Corrected a stock count", "inventory.paper_refill": "Added paper",
  "alert.acknowledge": "Said they are on an alert", "alert.resolve": "Marked an alert fixed", "alert.reopen": "Opened an alert again",
  "settings.update": "Changed settings", "user.create": "Added a team member", "user.update": "Changed a team member", "role.assign": "Changed a team member's role", "role.permissions": "Changed what a role can do",
  "session.revoke": "Signed out a device", "session.revoke_others": "Signed out their other devices", "session.revoke_user": "Signed out a team member", "session.revoke_all": "Signed everyone out",
  "notifications.prefs": "Changed their alert choices", "push.subscribe": "Turned on phone alerts", "push.unsubscribe": "Turned off phone alerts", "profile.update": "Changed their name",
  "report.export": "Downloaded a report", "selfie.delete": "Deleted a selfie", "demo.load": "Loaded sample data", "demo.clear": "Cleared all data", "demo.blocked": "Tried to change sample data",
};
/** An unknown code is still readable: "printer.do_thing" becomes "Printer do thing". */
export function auditText(action: string): string {
  const known = AUDIT_TEXT[action];
  if (known) return known;
  const words = action.replace(/[_.]+/g, " ").trim();
  return words.charAt(0).toUpperCase() + words.slice(1);
}

/** The stored failure reason as a sentence. Codes we know are explained; a printer's own message is kept as it is. */
export function failureText(raw: string): string {
  const review = /^manual_review: (not printed|printed) \((.*)\)$/.exec(raw);
  if (review) return review[2];
  const known: Record<string, string> = { expired_unpaid: "The customer did not pay in time.", cancelled_by_admin: "Your team cancelled this order." };
  return known[raw] ?? raw;
}
