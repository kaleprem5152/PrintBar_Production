/**
 * Kiosk finite-state machine. Pure and dependency-free at runtime (type imports only) so it can be
 * unit-tested with `node --experimental-strip-types`.
 *
 * Facts about the backend this machine is built around (verified in src/app/api/kiosk/* and
 * src/app/api/device/jobs/route.ts):
 *  - A correct PIN only shows the order (status `paid`). "Continue to print" on the summary starts it: the server
 *    moves it to pin_accepted and the Pi agent opens the flap and prints. Before that tap nothing prints and the PIN
 *    keeps working, so leaving the summary is harmless. After it there is no cancel call: "Home" on a live job only
 *    leaves the screen, and nothing here may claim to cancel, pause or restart printing.
 *  - Page counts and job states come only from the job API (ORDER_UPDATE), never invented. Only the bar
 *    between two printer reports is a bounded time estimate (src/lib/print-progress.ts).
 *  - Every async result carries the session generation `gen` (and a request `seq`); results from an
 *    older session or request are dropped, so a late response can never resurrect cleared state.
 *  - Back never re-submits anything: SUBMIT_PIN is the only way to reach `verifying`, it needs a
 *    complete PIN typed in this session, and it clears the PIN buffer immediately.
 */
import type { ErrorKind, KOrder, PrinterState } from "./types";

export type Screen =
  | "welcome"
  | "scan"
  | "pin"
  | "verifying"
  | "summary"
  | "print_confirm"
  | "preparing"
  | "printing"
  | "completed"
  | "failed"
  | "printer_unavailable"
  | "network_unavailable"
  | "not_found"
  | "manual_assistance";

export const ALL_SCREENS: readonly Screen[] = [
  "welcome", "scan", "pin", "verifying", "summary", "print_confirm", "preparing", "printing",
  "completed", "failed", "printer_unavailable", "network_unavailable", "not_found", "manual_assistance",
];

/** Order statuses after which a person must decide; the kiosk must not keep showing progress. */
export const KIOSK_STAFF_STATUSES = ["requires_manual_review", "refund_pending", "refunded", "cancelled"] as const;
const PREPARING_STATUSES = ["pin_accepted", "queued", "claimed", "processing", "fallback_pending"];
const PRINTING_STATUSES = ["printing", "fallback_printing"];

export const MAX_PIN_ATTEMPTS_UI = 3;
export const PIN_LENGTH = 4;

/** Screens on which inactivity may warn and reset. Must match IDLE_SCREENS in idle.ts (tested). */
export const IDLE_ELIGIBLE_SCREENS: readonly Screen[] = ["scan", "pin", "summary", "failed", "printer_unavailable", "not_found", "manual_assistance"];

const JOB_SCREENS: readonly Screen[] = ["summary", "print_confirm", "preparing", "printing"];
/** The break may stay open on these. "completed" is included so it can say goodbye before the ready screen shows. */
const BREAK_SCREENS: readonly Screen[] = ["preparing", "printing", "completed"];
const CUSTOMER_SCREENS: readonly Screen[] = ["welcome", "scan", "pin", "summary", "failed", "printer_unavailable", "not_found", "manual_assistance"];

export type OrderClass = "waiting" | "preparing" | "printing" | "completed" | "failed" | "staff" | "unknown";

export function classifyOrder(status: string): OrderClass {
  if (status === "paid") return "waiting"; // PIN accepted, print not started
  if (status === "completed") return "completed";
  if (status === "failed") return "failed";
  if ((KIOSK_STAFF_STATUSES as readonly string[]).includes(status)) return "staff";
  if (PRINTING_STATUSES.includes(status)) return "printing";
  if (PREPARING_STATUSES.includes(status)) return "preparing";
  return "unknown";
}

export function failureToReason(failureReason: string | null | undefined): ErrorKind {
  switch (failureReason) {
    case "offline":
      return "printer_offline";
    case "paper_out":
      return "paper_out";
    case "paper_jam":
      return "paper_jam";
    default:
      return "print_failed";
  }
}

export function printerToReason(p: PrinterState): ErrorKind | null {
  switch (p) {
    case "offline":
      return "printer_offline";
    case "paper_out":
      return "paper_out";
    case "paper_jam":
      return "paper_jam";
    case "error":
      return "printer_error";
    default:
      return null;
  }
}

export function screenForReason(k: ErrorKind): Screen {
  switch (k) {
    case "invalid_pin":
    case "expired_pin":
    case "print_failed":
      return "failed";
    case "printer_offline":
    case "paper_out":
    case "paper_jam":
    case "printer_error":
      return "printer_unavailable";
    case "network":
      return "network_unavailable";
    case "order_not_found":
      return "not_found";
    case "needs_staff":
      return "manual_assistance";
  }
}

export type VerifyResult =
  | { kind: "ok"; order: KOrder }
  | { kind: "invalid" } // 400 / 404: not a valid PIN
  | { kind: "locked" } // 423 / 429: rate limited or order locked
  | { kind: "expired" } // 410
  | { kind: "used" } // 409: already used / no longer available (NOT a wrong PIN)
  | { kind: "error" } // 5xx or unreadable body: service problem, PIN unknown
  | { kind: "network" };

export type StartResult =
  | { kind: "ok"; order: KOrder }
  | { kind: "printer"; state: PrinterState }
  | { kind: "not_found" }
  | { kind: "not_ready" }
  | { kind: "network" };

export type StatusResult = { kind: "status"; printer: PrinterState } | { kind: "network" };

export type PinNotice = null | "invalid" | "locked" | "unavailable";

export interface KioskState {
  screen: Screen;
  /** Session generation: bumped on every reset. */
  gen: number;
  /** Monotonic request id for verify/start/retry. */
  seq: number;
  pending: null | "verify" | "start" | "retry";
  /** Digits typed on the PIN screen. Cleared at submit, on reset and on any screen change away from pin. */
  pin: string;
  /** PIN of the in-flight verify request only. Cleared when the result (or a reset) arrives. */
  verifyPin: string;
  pinNotice: PinNotice;
  attempts: number;
  order: KOrder | null;
  reason: ErrorKind | null;
  message: string | null;
  online: boolean;
  printer: PrinterState;
  modal: null | "leave";
  idleWarning: boolean;
  /** The customer opened the "catch the pages" break (BreakScreen) while the job prints. */
  onBreak: boolean;
  /** Where to return after a network/printer interruption. */
  resume: Screen | null;
}

export function initialState(): KioskState {
  return {
    screen: "welcome", gen: 0, seq: 0, pending: null, pin: "", verifyPin: "", pinNotice: null, attempts: 0,
    order: null, reason: null, message: null, online: true, printer: "ready", modal: null, idleWarning: false, onBreak: false, resume: null,
  };
}

export type KioskEvent =
  | { type: "START" }
  | { type: "SHOW_SCAN" }
  | { type: "BACK" }
  | { type: "CONTINUE" }
  | { type: "GO_HOME" }
  | { type: "CONFIRM_MODAL" }
  | { type: "DISMISS_MODAL" }
  | { type: "OPEN_BREAK" }
  | { type: "CLOSE_BREAK" }
  | { type: "RETRY" }
  | { type: "RESET" }
  | { type: "INPUT_DIGIT"; digit: string }
  | { type: "INPUT_BACKSPACE" }
  | { type: "INPUT_CLEAR" }
  | { type: "SUBMIT_PIN" }
  | { type: "VERIFY_RESULT"; gen: number; seq: number; result: VerifyResult }
  | { type: "START_RESULT"; gen: number; seq: number; result: StartResult }
  | { type: "STATUS_RESULT"; gen: number; seq: number; result: StatusResult }
  | { type: "ORDER_UPDATE"; gen: number; order: KOrder }
  | { type: "ORDER_GONE"; gen: number }
  | { type: "RESUME_ORDER"; gen: number; order: KOrder }
  | { type: "ONLINE"; online: boolean }
  | { type: "PRINTER"; state: PrinterState }
  | { type: "ACTIVITY" }
  | { type: "IDLE_WARN" }
  | { type: "IDLE_RESET" };

/** Fresh customer session: everything customer-related is dropped, connectivity facts are kept. */
function fresh(s: KioskState): KioskState {
  const base: KioskState = { ...initialState(), gen: s.gen + 1, seq: s.seq, online: s.online, printer: s.printer };
  return applyConnectivity(base);
}

function go(s: KioskState, screen: Screen, patch: Partial<KioskState> = {}): KioskState {
  const next: KioskState = { ...s, ...patch, screen, modal: null, idleWarning: false };
  if (screen !== "pin") next.pin = "";
  if (!BREAK_SCREENS.includes(screen)) next.onBreak = false;
  return next;
}

function toError(s: KioskState, reason: ErrorKind, patch: Partial<KioskState> = {}): KioskState {
  return go(s, screenForReason(reason), { reason, pending: null, ...patch });
}

/** Re-derives network/printer interruptions from the current facts. Idempotent. */
export function applyConnectivity(s: KioskState): KioskState {
  const pre = s.screen;
  // 1. Network lost while the customer is interacting. A live job (preparing/printing) keeps its
  //    screen and shows a banner instead; verifying finishes on its own.
  //    Error screens keep their own content (Retry reports "still offline" by itself).
  if (!s.online && (pre === "welcome" || pre === "scan" || pre === "pin" || pre === "summary")) {
    return go(s, "network_unavailable", { reason: "network", resume: pre, message: null });
  }
  // 2. Network back.
  if (s.online && pre === "network_unavailable") {
    return go(s, s.resume && s.resume !== "network_unavailable" ? s.resume : "welcome", { reason: null, resume: null, message: null });
  }
  // 3. Printer fault while idle at the entrance or reading the summary.
  const fault = printerToReason(s.printer);
  if (fault && s.online && ["welcome", "scan", "pin", "summary"].includes(pre)) {
    return go(s, "printer_unavailable", { reason: fault, resume: pre === "pin" ? "welcome" : pre, message: null });
  }
  // 4. Printer back and nobody's job is waiting: return to where the customer was.
  if (!fault && pre === "printer_unavailable" && !s.order) {
    return go(s, s.resume ?? "welcome", { reason: null, resume: null });
  }
  return s;
}

export function hasLiveJob(s: KioskState): boolean {
  if (!s.order) return false;
  const c = classifyOrder(s.order.status);
  if (c === "waiting" || c === "completed" || c === "staff" || c === "unknown") return false;
  return JOB_SCREENS.includes(s.screen) || s.screen === "failed" || s.screen === "printer_unavailable" || s.screen === "network_unavailable";
}

/** Screen for an order that the API reports. `from` is the screen the customer is on. */
function applyOrder(s: KioskState, order: KOrder): KioskState {
  const c = classifyOrder(order.status);
  const base = { order, pending: null as KioskState["pending"] };
  switch (c) {
    case "waiting":
      return s.screen === "summary" ? { ...s, order } : go(s, "summary", { ...base, reason: null });
    case "completed":
      return go(s, "completed", { ...base, reason: null });
    case "failed":
      return toError(s, failureToReason(order.failureReason), base);
    case "staff":
    case "unknown":
      return toError(s, "needs_staff", base);
    case "printing":
      return go(s, "printing", { ...base, reason: null });
    case "preparing":
      // Stay on the summary / confirm screens until the customer moves on; otherwise show preparation.
      if (s.screen === "summary" || s.screen === "print_confirm" || s.screen === "preparing") return { ...s, order };
      return go(s, "preparing", { ...base, reason: null });
  }
}

export function reduce(s: KioskState, e: KioskEvent): KioskState {
  switch (e.type) {
    case "START":
      if (s.screen !== "welcome" && s.screen !== "scan") return s;
      return go(s, "pin", { pin: "", pinNotice: null, attempts: 0 });

    case "SHOW_SCAN":
      return s.screen === "welcome" ? go(s, "scan") : s;

    case "BACK":
      if (s.modal) return s;
      if (s.screen === "scan" || s.screen === "pin") return go(s, "welcome", { pinNotice: null, attempts: 0 });
      if (s.screen === "failed" && (s.reason === "invalid_pin" || s.reason === "expired_pin")) return fresh(s);
      return s; // everything else: no Back (verifying/job screens never go backwards)

    case "CONTINUE":
      if (s.modal || s.pending) return s;
      if (s.screen === "scan") return go(s, "pin", { pin: "", pinNotice: null, attempts: 0 });
      if (s.screen === "summary" && s.order) {
        return go(s, "print_confirm", { pending: "start", seq: s.seq + 1 });
      }
      return s;

    case "GO_HOME":
      if (s.pending === "verify" || s.screen === "print_confirm") return s;
      if (s.modal) return s;
      if (hasLiveJob(s)) return { ...s, modal: "leave" };
      return fresh(s);

    case "DISMISS_MODAL":
      return s.modal ? { ...s, modal: null } : s;

    case "CONFIRM_MODAL":
      return s.modal ? fresh(s) : s;

    case "OPEN_BREAK":
      return (s.screen === "preparing" || s.screen === "printing") && !s.modal && !s.onBreak ? { ...s, onBreak: true } : s;

    case "CLOSE_BREAK":
      return s.onBreak ? { ...s, onBreak: false } : s;

    case "RESET":
      return fresh(s);

    case "INPUT_DIGIT": {
      if (s.screen !== "pin" || s.pending || s.pinNotice === "locked" || s.modal) return s;
      if (!/^[0-9]$/.test(e.digit) || s.pin.length >= PIN_LENGTH) return s;
      return { ...s, pin: s.pin + e.digit, pinNotice: null, idleWarning: false };
    }
    case "INPUT_BACKSPACE":
      if (s.screen !== "pin" || s.pending || s.modal || !s.pin) return s;
      return { ...s, pin: s.pin.slice(0, -1), pinNotice: s.pinNotice === "locked" ? "locked" : null };
    case "INPUT_CLEAR":
      if (s.screen !== "pin" || s.pending || s.modal || !s.pin) return s;
      return { ...s, pin: "", pinNotice: s.pinNotice === "locked" ? "locked" : null };

    case "SUBMIT_PIN": {
      if (s.screen !== "pin" || s.pending || s.modal || !s.online) return s;
      if (s.pinNotice === "locked" || !new RegExp(`^[0-9]{${PIN_LENGTH}}$`).test(s.pin)) return s;
      return go(s, "verifying", { pending: "verify", seq: s.seq + 1, verifyPin: s.pin, pin: "", pinNotice: null });
    }

    case "VERIFY_RESULT": {
      if (e.gen !== s.gen || e.seq !== s.seq || s.pending !== "verify" || s.screen !== "verifying") return s;
      const cleared = { pending: null as KioskState["pending"], verifyPin: "" };
      switch (e.result.kind) {
        case "ok":
          return applyOrder(go(s, "summary", { ...cleared, attempts: 0, pinNotice: null, reason: null, message: null }), e.result.order);
        case "invalid": {
          const attempts = s.attempts + 1;
          if (attempts >= MAX_PIN_ATTEMPTS_UI) return toError(s, "invalid_pin", { ...cleared, attempts });
          return go(s, "pin", { ...cleared, attempts, pinNotice: "invalid" });
        }
        case "locked":
          return go(s, "pin", { ...cleared, pinNotice: "locked" });
        case "expired":
          return toError(s, "expired_pin", cleared);
        case "used":
          return toError(s, "order_not_found", { ...cleared, message: "This PIN has already been used, or the order is no longer available. If your print is in progress, please ask a member of staff." });
        case "error":
          return go(s, "pin", { ...cleared, pinNotice: "unavailable" });
        case "network":
          return applyConnectivity(go(s, "pin", { ...cleared, online: false, pinNotice: null }));
      }
      return s;
    }

    case "START_RESULT": {
      if (e.gen !== s.gen || e.seq !== s.seq || s.pending !== "start") return s;
      const cleared = { pending: null as KioskState["pending"] };
      switch (e.result.kind) {
        case "ok":
          return applyOrder(go(s, "preparing", cleared), e.result.order);
        case "printer": {
          const reason = printerToReason(e.result.state) ?? "printer_error";
          return toError(s, reason, { ...cleared, printer: e.result.state, resume: "summary" });
        }
        case "not_found":
          return toError(s, "order_not_found", { ...cleared, order: null, message: null });
        case "not_ready":
          return toError(s, "needs_staff", cleared);
        case "network":
          return applyConnectivity(go(s, "summary", { ...cleared, online: false }));
      }
      return s;
    }

    case "RETRY": {
      if (s.pending || s.modal) return s;
      if (s.screen === "failed" && (s.reason === "invalid_pin" || s.reason === "expired_pin")) {
        return go(s, "pin", { pin: "", pinNotice: null, attempts: 0, reason: null });
      }
      if (s.screen === "network_unavailable" || s.screen === "printer_unavailable" || s.screen === "failed") {
        return { ...s, pending: "retry", seq: s.seq + 1 };
      }
      return s;
    }

    case "STATUS_RESULT": {
      if (e.gen !== s.gen || e.seq !== s.seq || s.pending !== "retry") return s;
      if (e.result.kind === "network") return { ...s, pending: null, online: false };
      const next: KioskState = { ...s, pending: null, online: true, printer: e.result.printer };
      if (e.result.printer !== "ready") {
        const reason = printerToReason(e.result.printer) ?? "printer_error";
        return s.screen === "network_unavailable" ? applyConnectivity(next) : toError(next, reason);
      }
      if (s.screen === "network_unavailable") return applyConnectivity(next);
      // Printer is ready again. A saved job is re-checked through the idempotent job call, never re-created.
      // Not started yet: back to the summary, because only the customer's tap may start it.
      if (next.order && classifyOrder(next.order.status) === "waiting") return go(next, "summary", { reason: null, resume: null });
      if (next.order && (s.screen === "printer_unavailable" || s.screen === "failed")) {
        return go(next, "print_confirm", { pending: "start", seq: next.seq + 1, reason: null });
      }
      return fresh(next);
    }

    case "ORDER_UPDATE": {
      if (e.gen !== s.gen || !s.order || e.order.orderId !== s.order.orderId) return s;
      // print_confirm waits for its own START_RESULT; other screens do not follow job updates.
      if (s.screen !== "summary" && s.screen !== "preparing" && s.screen !== "printing") return s;
      return applyOrder(s, e.order);
    }

    case "ORDER_GONE":
      if (e.gen !== s.gen || !JOB_SCREENS.includes(s.screen)) return s;
      return toError(s, "order_not_found", { order: null, pending: null, message: null });

    case "RESUME_ORDER": {
      if (e.gen !== s.gen || s.screen !== "welcome" || s.order) return s;
      const c = classifyOrder(e.order.status);
      if (c === "unknown" || c === "waiting") return s; // not started: the PIN is entered again
      return applyOrder({ ...s, order: e.order }, e.order);
    }

    case "ONLINE":
      if (s.online === e.online) return s;
      return applyConnectivity({ ...s, online: e.online });

    case "PRINTER":
      if (s.printer === e.state) return s;
      return applyConnectivity({ ...s, printer: e.state });

    case "ACTIVITY":
      return s.idleWarning ? { ...s, idleWarning: false } : s;

    case "IDLE_WARN":
      return IDLE_ELIGIBLE_SCREENS.includes(s.screen) && !s.modal && !s.idleWarning ? { ...s, idleWarning: true } : s;

    case "IDLE_RESET":
      // Never during verify/print: an idle reset cannot cancel or hide a paid job in progress.
      return IDLE_ELIGIBLE_SCREENS.includes(s.screen) ? fresh(s) : s;
  }
}

/* ---------- Actions ---------- */

export type ActionId = "back" | "continue" | "confirm" | "cancel" | "home" | "retry" | "scan" | "break";
export type ActionSpec = {
  id: ActionId;
  label: string;
  disabled: boolean;
  /** Key hint shown on the button, e.g. "Enter" or "Esc". */
  hint?: string;
  variant: "primary" | "secondary" | "danger";
  event: KioskEvent;
};

const breakAction: ActionSpec = { id: "break", label: "Free your mind while we print", disabled: false, variant: "primary", event: { type: "OPEN_BREAK" } };

/** Buttons of the current screen (or the leave-confirmation modal). Every enabled action has a real event. */
export function actionsFor(s: KioskState): ActionSpec[] {
  if (s.modal === "leave") {
    return [
      { id: "cancel", label: "Stay on this screen", disabled: false, hint: "Esc", variant: "primary", event: { type: "DISMISS_MODAL" } },
      { id: "confirm", label: "Leave this screen", disabled: false, variant: "secondary", event: { type: "CONFIRM_MODAL" } },
    ];
  }
  // Only the way back: in particular Enter must not end the session if the job finishes during the break.
  if (s.onBreak) return [{ id: "back", label: "Back", disabled: false, hint: "Esc", variant: "secondary", event: { type: "CLOSE_BREAK" } }];
  const home = (label = "Home", disabled = false): ActionSpec => ({ id: "home", label, disabled, hint: "Esc", variant: "secondary", event: { type: "GO_HOME" } });
  switch (s.screen) {
    case "welcome":
      return [
        { id: "scan", label: "I need to upload a file", disabled: false, variant: "secondary", event: { type: "SHOW_SCAN" } },
        { id: "continue", label: "Start Printing", disabled: false, hint: "Enter", variant: "primary", event: { type: "START" } },
      ];
    case "scan":
      return [
        { id: "back", label: "Back", disabled: false, hint: "Esc", variant: "secondary", event: { type: "BACK" } },
        { id: "continue", label: "I have my PIN", disabled: false, hint: "Enter", variant: "primary", event: { type: "CONTINUE" } },
      ];
    case "pin": {
      const ready = s.pin.length === PIN_LENGTH && s.pinNotice !== "locked" && s.online && !s.pending;
      return [
        { id: "back", label: "Back", disabled: false, hint: "Esc", variant: "secondary", event: { type: "BACK" } },
        { id: "continue", label: "Confirm", disabled: !ready, hint: "Enter", variant: "primary", event: { type: "SUBMIT_PIN" } },
      ];
    }
    case "verifying":
      return [
        { id: "back", label: "Back", disabled: true, variant: "secondary", event: { type: "BACK" } },
        { id: "continue", label: "Checking PIN...", disabled: true, variant: "primary", event: { type: "SUBMIT_PIN" } },
      ];
    case "summary":
      return [home(), { id: "continue", label: "Continue to print", disabled: !s.order || !!s.pending, hint: "Enter", variant: "primary", event: { type: "CONTINUE" } }];
    case "print_confirm":
      return [home("Home", true), { id: "confirm", label: "Sending to printer...", disabled: true, variant: "primary", event: { type: "CONTINUE" } }];
    case "preparing":
    case "printing":
      return [home("Leave screen"), breakAction];
    case "completed":
      return [{ id: "home", label: "Done", disabled: false, hint: "Enter", variant: "primary", event: { type: "RESET" } }];
    case "failed":
      if (s.reason === "invalid_pin" || s.reason === "expired_pin") {
        const retry: ActionSpec = { id: "retry", label: "Try again", disabled: !!s.pending, hint: "Enter", variant: "primary", event: { type: "RETRY" } };
        return s.reason === "expired_pin" ? [{ id: "home", label: "Home", disabled: false, hint: "Enter", variant: "primary", event: { type: "BACK" } }] : [{ id: "back", label: "Home", disabled: false, hint: "Esc", variant: "secondary", event: { type: "BACK" } }, retry];
      }
      return [home(), { id: "retry", label: s.pending ? "Checking..." : "Try again", disabled: !!s.pending, hint: "Enter", variant: "primary", event: { type: "RETRY" } }];
    case "printer_unavailable":
      return [home(), { id: "retry", label: s.pending ? "Checking..." : "Check again", disabled: !!s.pending, hint: "Enter", variant: "primary", event: { type: "RETRY" } }];
    case "network_unavailable":
      return [{ id: "retry", label: s.pending ? "Checking..." : "Try now", disabled: !!s.pending, hint: "Enter", variant: "primary", event: { type: "RETRY" } }];
    case "not_found":
    case "manual_assistance":
      return [{ id: "home", label: "Back to start", disabled: false, hint: "Enter", variant: "primary", event: { type: "RESET" } }];
  }
}

/** The action Enter triggers: the enabled primary button. */
export function enterAction(s: KioskState): ActionSpec | null {
  const list = actionsFor(s);
  const p = list.filter((a) => a.variant === "primary" && !a.disabled);
  return p.length ? p[p.length - 1] : null;
}

/** The action Esc triggers: only ever a safe, reversible one (leave/back/dismiss; leaving a live job asks first). */
export function escapeAction(s: KioskState): ActionSpec | null {
  const list = actionsFor(s);
  return list.find((a) => (a.id === "back" || a.id === "cancel" || a.id === "home") && a.variant !== "danger" && !a.disabled && (a.id !== "home" || a.hint === "Esc")) ?? null;
}

/** Which job-id to persist for a reload, or null when nothing may be persisted. */
export function persistableOrderId(s: KioskState): string | null {
  return s.order && ["preparing", "printing", "print_confirm", "summary"].includes(s.screen) ? s.order.orderId : null;
}

/** True while the job-status poll should run. */
export function shouldPollOrder(s: KioskState): boolean {
  return !!s.order && classifyOrder(s.order.status) !== "waiting" && (s.screen === "summary" || s.screen === "preparing" || s.screen === "printing");
}

export function isCustomerScreen(screen: Screen): boolean {
  return CUSTOMER_SCREENS.includes(screen);
}
