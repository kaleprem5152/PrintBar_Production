"use client";

import { useCallback, useEffect, useReducer, useRef, useState } from "react";
import { pollJobRequest, pricingRequest, rateOrderRequest, startJobRequest, statusRequest, verifyPinRequest, type PriceCard } from "./api";
import { COMPLETED_RETURN_S, RATED_RETURN_S, idleDecision, secondsUntilReset } from "./idle";
import { usePrintProgress } from "@/lib/use-print-progress";
import { parseStars } from "@/lib/rating";
import type { Rating } from "./types";
import { countNewer, shouldReload } from "./update";
import { KIOSK_KEY_EVENT, keyEventToInput, parseExternalKeyName, shouldPreventDefaultForInput, type KioskInput } from "./input";
import { BreakScreen } from "./BreakScreen";
import { IdleFilm, useIdleFilm } from "./IdleFilm";
import { FILM_CLOSE_MS, filmDue } from "./idleFilm";
import {
  CompletedScreen,
  ConfirmScreen,
  IdleWarning,
  LeaveModal,
  PinScreen,
  PreparingScreen,
  PrintingScreen,
  ProblemScreen,
  ScanScreen,
  SummaryScreen,
  WelcomeScreen,
} from "./screens";
import {
  MAX_PIN_ATTEMPTS_UI,
  actionsFor,
  classifyOrder,
  enterAction,
  escapeAction,
  initialState,
  persistableOrderId,
  reduce,
  shouldPollOrder,
  type ActionSpec,
} from "./state";

const RESUME_KEY = "pb_kiosk_resume_order";
const HEARTBEAT_MS = 2500;
const POLL_MS = 1000;
const AUTO_SUBMIT_MS = 250;

function safeSession(op: "get" | "set" | "remove", value?: string): string | null {
  try {
    if (op === "get") return window.sessionStorage.getItem(RESUME_KEY);
    if (op === "set" && value) window.sessionStorage.setItem(RESUME_KEY, value);
    if (op === "remove") window.sessionStorage.removeItem(RESUME_KEY);
  } catch {
    /* storage unavailable: resume simply does not work */
  }
  return null;
}

function setInputMode(root: HTMLElement | null, mode: "touch" | "keys") {
  if (root) root.dataset.input = mode;
}

export function KioskApp({ build = null }: { build?: string | null }) {
  const [state, dispatch] = useReducer(reduce, undefined, initialState);
  // Only used to build the QR code in a client effect, never rendered as markup (no hydration mismatch).
  const [origin] = useState(() => (typeof window === "undefined" ? "https://printbar.example" : window.location.origin));
  const [prices, setPrices] = useState<PriceCard | null>(null);
  const [tick, setTick] = useState(0); // seconds on the Completed screen
  const completedFor = useRef(0); // same seconds, readable by the timer and by a rating
  const [idleLeft, setIdleLeft] = useState(0);
  const stateRef = useRef(state);
  const lastActivity = useRef(0);
  const started = useRef(new Set<string>()); // request ids already sent: StrictMode / re-render safe
  const rootRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    stateRef.current = state;
  });
  useEffect(() => {
    lastActivity.current = Date.now();
    // kiosk.css shows key names and the focus ring only while keys are in use.
    setInputMode(rootRef.current, window.matchMedia("(any-pointer: coarse)").matches ? "touch" : "keys");
  }, []);

  /* ---------- printer + network heartbeat ---------- */
  useEffect(() => {
    let alive = true;
    let newer = 0;
    const beat = async () => {
      const r = await statusRequest();
      if (!alive) return;
      if (r.kind === "status") {
        dispatch({ type: "ONLINE", online: true });
        dispatch({ type: "PRINTER", state: r.printer });
        newer = countNewer(newer, build, r.build ?? null);
        if (shouldReload(newer, stateRef.current.screen, Date.now() - lastActivity.current)) window.location.replace("/kiosk");
      } else if ("unauthorized" in r && r.unauthorized) {
        // Kiosk session revoked/expired: the server decides where /kiosk goes next.
        window.location.replace("/kiosk");
      } else {
        dispatch({ type: "ONLINE", online: false });
      }
    };
    void beat();
    const id = setInterval(beat, HEARTBEAT_MS);
    return () => {
      alive = false;
      clearInterval(id);
    };
  }, [build]);

  /* ---------- price card: refreshed periodically; a failed fetch clears it (no stale price shown) ---------- */
  useEffect(() => {
    let alive = true;
    const load = () => void pricingRequest().then((p) => alive && setPrices(p));
    load();
    const id = setInterval(load, 5 * 60_000);
    return () => {
      alive = false;
      clearInterval(id);
    };
  }, []);

  /* ---------- requests driven by `pending` (each request id is sent at most once) ---------- */
  useEffect(() => {
    const s = state;
    if (!s.pending) return;
    const id = `${s.gen}:${s.seq}:${s.pending}`;
    if (started.current.has(id)) return;
    started.current.add(id);
    const { gen, seq } = s;
    if (s.pending === "verify") {
      void verifyPinRequest(s.verifyPin).then((result) => dispatch({ type: "VERIFY_RESULT", gen, seq, result }));
    } else if (s.pending === "start" && s.order) {
      void startJobRequest(s.order.orderId, classifyOrder(s.order.status) === "failed" ? "resume" : "start").then((result) => dispatch({ type: "START_RESULT", gen, seq, result }));
    } else if (s.pending === "retry") {
      void statusRequest().then((r) => dispatch({ type: "STATUS_RESULT", gen, seq, result: r.kind === "status" ? { kind: "status", printer: r.printer } : { kind: "network" } }));
    }
  }, [state]);

  /* ---------- the fourth digit submits by itself; the short pause lets the last dot appear ---------- */
  const pinComplete = state.screen === "pin" && enterAction(state)?.event.type === "SUBMIT_PIN";
  useEffect(() => {
    if (!pinComplete) return;
    const id = setTimeout(() => dispatch({ type: "SUBMIT_PIN" }), AUTO_SUBMIT_MS);
    return () => clearTimeout(id);
  }, [pinComplete]);

  /* ---------- job polling: real progress only; errors are surfaced, never ignored ---------- */
  const polling = shouldPollOrder(state);
  const pollId = state.order?.orderId;
  const pollGen = state.gen;
  useEffect(() => {
    if (!polling || !pollId) return;
    let alive = true;
    let busy = false;
    const run = async () => {
      if (busy) return;
      busy = true;
      const r = await pollJobRequest(pollId);
      busy = false;
      if (!alive) return;
      if (r.kind === "order") {
        dispatch({ type: "ONLINE", online: true });
        dispatch({ type: "ORDER_UPDATE", gen: pollGen, order: r.order });
      } else if (r.kind === "gone") dispatch({ type: "ORDER_GONE", gen: pollGen });
      else if (r.kind === "network") dispatch({ type: "ONLINE", online: false });
    };
    void run();
    const id = setInterval(run, POLL_MS);
    return () => {
      alive = false;
      clearInterval(id);
    };
  }, [polling, pollId, pollGen]);

  /* ---------- reload recovery: only an order id is stored; it is cleared on reset/terminal states ---------- */
  const persistId = persistableOrderId(state);
  useEffect(() => {
    if (persistId) safeSession("set", persistId);
    else safeSession("remove");
  }, [persistId]);
  useEffect(() => {
    const id = safeSession("get");
    if (!id) return;
    let alive = true;
    void pollJobRequest(id).then((r) => {
      if (!alive) return;
      if (r.kind === "order") dispatch({ type: "RESUME_ORDER", gen: stateRef.current.gen, order: r.order });
      else if (r.kind === "gone") safeSession("remove");
    });
    return () => {
      alive = false;
    };
  }, []);

  /* ---------- idle policy (keyboard and pointer both count as activity) ---------- */
  useEffect(() => {
    lastActivity.current = Date.now();
  }, [state.screen]);
  useEffect(() => {
    const id = setInterval(() => {
      const s = stateRef.current;
      const idleMs = Date.now() - lastActivity.current;
      const d = idleDecision(s.screen, idleMs);
      if (d === "reset") dispatch({ type: "IDLE_RESET" });
      else if (d === "warn") {
        setIdleLeft(secondsUntilReset(idleMs));
        dispatch({ type: "IDLE_WARN" });
      }
    }, 1000);
    return () => clearInterval(id);
  }, []);

  /* ---------- idle film: loops over an untouched start screen; the first touch or key only closes it ---------- */
  const filmUrl = useIdleFilm();
  const [film, setFilm] = useState<"off" | "on" | "closing">("off");
  const filmRef = useRef(film);
  useEffect(() => {
    filmRef.current = film;
  });
  const onWelcome = state.screen === "welcome";
  useEffect(() => {
    if (!filmUrl || !onWelcome) return;
    const id = setInterval(() => {
      if (filmRef.current === "off" && filmDue(stateRef.current.screen, Date.now() - lastActivity.current, prices)) setFilm("on");
    }, 1000);
    return () => clearInterval(id);
  }, [filmUrl, onWelcome, prices]);
  useEffect(() => {
    if (film !== "closing") return;
    const id = setTimeout(() => setFilm("off"), FILM_CLOSE_MS);
    return () => clearTimeout(id);
  }, [film]);
  /** True when the film was up, so this input must do nothing else. */
  const closeFilm = useCallback(() => {
    if (filmRef.current === "off") return false;
    filmRef.current = "closing";
    setFilm("closing");
    return true;
  }, []);
  const filmFailed = useCallback(() => {
    lastActivity.current = Date.now(); // try again after another quiet spell
    setFilm("off");
  }, []);
  // A fault or a lost network leaves the start screen and must show at once.
  const showFilm = film !== "off" && onWelcome && !!filmUrl;
  if (film !== "off" && !onWelcome) setFilm("off");

  /* ---------- smooth progress: a finished job first runs its bar up to 100, then shows Completed ---------- */
  const { percent, filling } = usePrintProgress(state.order);
  // On a break the ready screen (and its countdown) also waits for the break to close, which it does by itself.
  const view = state.screen === "completed" && (filling || state.onBreak) ? "printing" : state.screen;
  const closeBreak = useCallback(() => dispatch({ type: "CLOSE_BREAK" }), []);

  /* ---------- completed: auto-return countdown (a screen reset, never a cancel) ---------- */
  const onCompleted = view === "completed";
  useEffect(() => {
    if (!onCompleted) return;
    completedFor.current = 0;
    const id = setInterval(() => {
      completedFor.current += 1;
      setTick(completedFor.current);
      if (completedFor.current >= COMPLETED_RETURN_S) dispatch({ type: "RESET" });
    }, 1000);
    return () => {
      clearInterval(id);
      setTick(0);
    };
  }, [onCompleted]);

  /* ---------- star rating: saved on the first tap; tapping other stars replaces it ---------- */
  const [rating, setRating] = useState<Rating | null>(null);
  const picked = useRef<{ orderId: string; stars: number } | null>(null);
  const ratingQueue = useRef<Promise<void>>(Promise.resolve());
  const viewRef = useRef(view);
  useEffect(() => {
    viewRef.current = view;
  });
  const rate = useCallback((stars: number) => {
    const orderId = stateRef.current.order?.orderId;
    if (!orderId || viewRef.current !== "completed") return;
    const pick = { orderId, stars };
    picked.current = pick;
    setRating({ ...pick, status: "saving" });
    completedFor.current = Math.min(completedFor.current, COMPLETED_RETURN_S - RATED_RETURN_S);
    setTick(completedFor.current);
    // One request at a time, so an earlier pick can never overwrite a later one. The next customer's rating
    // does not call off this one.
    const wanted = () => picked.current === pick || picked.current?.orderId !== orderId;
    ratingQueue.current = ratingQueue.current.then(async () => {
      if (!wanted()) return;
      const saved = await rateOrderRequest(orderId, stars, wanted);
      if (picked.current === pick) setRating({ ...pick, status: saved ? "saved" : "failed" });
    });
  }, []);

  /* ---------- input: keyboard / keypad -> KioskInput -> events ---------- */
  const handleInput = useCallback((i: KioskInput, target: Element | null) => {
    const s = stateRef.current;
    const onButton = !!target && (target.tagName === "BUTTON" || target.tagName === "A");
    switch (i.kind) {
      case "digit": {
        const stars = parseStars(Number(i.digit));
        if (viewRef.current === "completed" && stars) return rate(stars);
        return dispatch({ type: "INPUT_DIGIT", digit: i.digit });
      }
      case "backspace":
        return dispatch({ type: "INPUT_BACKSPACE" });
      case "clear":
        return dispatch({ type: "INPUT_CLEAR" });
      case "enter": {
        if (onButton) return; // the focused button handles Enter natively (no double fire)
        const a = enterAction(s);
        if (a) dispatch(a.event);
        return;
      }
      case "escape": {
        const a = escapeAction(s);
        if (a) dispatch(a.event);
        return;
      }
      case "nav": {
        if (s.onBreak) return; // the arrow keys move the tray (BreakScreen)
        const scope = s.modal ? "[data-kiosk-modal]" : "[data-kiosk-actions]";
        const btns = Array.from(rootRef.current?.querySelectorAll<HTMLButtonElement>(`${scope} [data-kiosk-action]:not(:disabled)`) ?? []);
        if (!btns.length) return;
        const at = btns.indexOf(document.activeElement as HTMLButtonElement);
        const next = i.dir === "next" ? (at + 1) % btns.length : (at - 1 + btns.length) % btns.length;
        btns[at < 0 ? 0 : next].focus();
        return;
      }
    }
  }, [rate]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      lastActivity.current = Date.now();
      setInputMode(rootRef.current, "keys");
      if (closeFilm()) {
        e.preventDefault();
        return;
      }
      const s = stateRef.current;
      if (s.idleWarning) {
        // First key only dismisses the warning.
        e.preventDefault();
        dispatch({ type: "ACTIVITY" });
        return;
      }
      if (e.key === "Tab" && s.modal) {
        const btns = Array.from(rootRef.current?.querySelectorAll<HTMLButtonElement>("[data-kiosk-modal] button:not(:disabled)") ?? []);
        if (btns.length) {
          e.preventDefault();
          const at = btns.indexOf(document.activeElement as HTMLButtonElement);
          btns[(at + (e.shiftKey ? -1 : 1) + btns.length) % btns.length].focus();
        }
        return;
      }
      const input = keyEventToInput(e);
      if (!input) return;
      if (e.repeat && (input.kind === "enter" || input.kind === "escape" || input.kind === "digit")) {
        e.preventDefault();
        return;
      }
      if (shouldPreventDefaultForInput(input, e.target as Element | null)) e.preventDefault();
      handleInput(input, e.target as Element | null);
    };
    const onExternal = (e: Event) => {
      lastActivity.current = Date.now();
      setInputMode(rootRef.current, "keys");
      if (closeFilm()) return;
      const input = parseExternalKeyName((e as CustomEvent).detail);
      if (input) handleInput(input, null);
    };
    const onPointer = (e: PointerEvent) => {
      lastActivity.current = Date.now();
      if (e.pointerType === "touch") setInputMode(rootRef.current, "touch");
      if (closeFilm()) return;
      if (stateRef.current.idleWarning) dispatch({ type: "ACTIVITY" });
    };
    window.addEventListener("keydown", onKey);
    window.addEventListener(KIOSK_KEY_EVENT, onExternal);
    window.addEventListener("pointerdown", onPointer);
    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener(KIOSK_KEY_EVENT, onExternal);
      window.removeEventListener("pointerdown", onPointer);
    };
  }, [handleInput, closeFilm]);

  /* ---------- focus management: a sensible target after every screen/modal change ---------- */
  useEffect(() => {
    const raf = requestAnimationFrame(() => {
      const root = rootRef.current;
      if (!root) return;
      const modal = root.querySelector<HTMLButtonElement>("[data-kiosk-modal] [data-kiosk-primary]:not(:disabled)");
      const primary = root.querySelector<HTMLButtonElement>("[data-kiosk-actions] [data-kiosk-primary]:not(:disabled)");
      (modal ?? primary ?? root).focus({ preventScroll: true });
    });
    return () => cancelAnimationFrame(raf);
  }, [view, state.modal, state.onBreak, showFilm]);

  /* ---------- render ---------- */
  const onAction = (a: ActionSpec) => dispatch(a.event);
  const actions = actionsFor({ ...state, screen: view, modal: null });
  const common = { printer: state.printer, online: state.online, actions, onAction } as const;
  const order = state.order;

  const onBreak = state.onBreak && !!order;
  let screen: React.ReactNode;
  if (onBreak) screen = <BreakScreen {...common} order={order} percent={percent} finished={state.screen === "completed" && !filling} onClose={closeBreak} />;
  else switch (view) {
    case "welcome":
      screen = <WelcomeScreen {...common} url={`${origin}/print`} prices={prices} />;
      break;
    case "scan":
      screen = <ScanScreen {...common} url={`${origin}/print`} />;
      break;
    case "pin":
    case "verifying": {
      // One component for both, so submitting does not redraw the screen. The typed PIN is already
      // cleared while it is being checked: only four dots are drawn.
      const checking = state.screen === "verifying";
      screen = (
        <PinScreen
          {...common}
          digits={checking ? "****" : state.pin}
          checking={checking}
          notice={state.pinNotice}
          attemptsLeft={MAX_PIN_ATTEMPTS_UI - state.attempts}
          onKey={(digit) => dispatch({ type: "INPUT_DIGIT", digit })}
          onBackspace={() => dispatch({ type: "INPUT_BACKSPACE" })}
          onClear={() => dispatch({ type: "INPUT_CLEAR" })}
        />
      );
      break;
    }
    case "summary":
      screen = order ? <SummaryScreen {...common} order={order} /> : <ProblemScreen {...common} kind="order_not_found" />;
      break;
    case "print_confirm":
      screen = order ? <ConfirmScreen {...common} order={order} /> : <ProblemScreen {...common} kind="order_not_found" />;
      break;
    case "preparing":
      screen = order ? <PreparingScreen {...common} order={order} /> : <ProblemScreen {...common} kind="order_not_found" />;
      break;
    case "printing":
      screen = order ? <PrintingScreen {...common} order={order} percent={percent} /> : <ProblemScreen {...common} kind="order_not_found" />;
      break;
    case "completed":
      screen = order ? <CompletedScreen {...common} order={order} rating={rating?.orderId === order.orderId ? rating : null} onRate={rate} secondsLeft={Math.max(0, COMPLETED_RETURN_S - tick)} /> : <ProblemScreen {...common} kind="order_not_found" />;
      break;
    default:
      screen = <ProblemScreen {...common} kind={state.reason ?? "needs_staff"} order={order} message={state.message} busy={state.pending === "retry"} />;
  }

  return (
    <div ref={rootRef} tabIndex={-1} className="relative h-[800px] w-[1280px] overflow-hidden" style={{ outline: "none" }}>
      <div key={onBreak ? "break" : view === "verifying" ? "pin" : view} className="animate-fade-in h-full w-full" inert={!!state.modal || showFilm}>
        {screen}
      </div>
      {showFilm && <IdleFilm url={filmUrl} closing={film === "closing"} onFail={filmFailed} />}
      {state.idleWarning && <IdleWarning seconds={idleLeft} />}
      {state.modal && <LeaveModal orderId={order?.orderId} actions={actionsFor(state)} onAction={onAction} />}
    </div>
  );
}
