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
  if (s < 60) return `${s}s ago`;
  const m = Math.round(s / 60);
  if (m < 60) return `${m}m ago`;
  const h = Math.round(m / 60);
  if (h < 48) return `${h}h ago`;
  return `${Math.round(h / 24)}d ago`;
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

const KNOWN_JOB_LABELS: Record<string, string> = {
  created: "Created",
  uploaded: "Uploaded",
  awaiting_payment: "Awaiting payment",
  payment_successful: "Paid",
  queued: "Queued",
  claimed: "Claimed by kiosk",
  processing: "Processing",
  printing: "Printing",
  completed: "Completed",
  failed: "Failed",
  partially_completed: "Partially completed",
  cancelled: "Cancelled",
  refund_pending: "Refund pending",
  refunded: "Refunded",
  requires_manual_review: "Manual review",
  manual_review: "Manual review",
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
  return typeof n === "number" && Number.isFinite(n) ? `Manual review (${n})` : "Manual review";
}

/** Permission gate used for UI affordances only; the server enforces RBAC. */
export function canDo(perms: readonly string[] | null | undefined, p: string): boolean {
  return !!perms && perms.includes(p);
}

/** Next sort state when a column header is clicked. */
export function nextSort(cur: { key: string; dir: "asc" | "desc" }, key: string): { key: string; dir: "asc" | "desc" } {
  return { key, dir: cur.key === key && cur.dir === "desc" ? "asc" : "desc" };
}
