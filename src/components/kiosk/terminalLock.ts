import { shouldBlockKey } from "./input";

/**
 * Terminal lock: stops a customer from navigating away from, zooming, selecting or dragging the
 * kiosk UI. This is the UI layer only. Chromium itself must also be started in kiosk mode with
 * policy/flags (the Pi lane does that): page script cannot stop Ctrl+W/T/N/L, F11, Alt+F4, or the
 * OS task switcher, and a determined user with a keyboard can still reach them.
 */
export function installTerminalLock(win: Window): () => void {
  const off: Array<() => void> = [];
  const on = <K extends keyof WindowEventMap>(type: K, fn: (e: WindowEventMap[K]) => void, opts?: AddEventListenerOptions) => {
    win.addEventListener(type, fn as EventListener, { capture: true, ...opts });
    off.push(() => win.removeEventListener(type, fn as EventListener, { capture: true } as EventListenerOptions));
  };
  const stop = (e: Event) => {
    e.preventDefault();
  };

  on("keydown", (e) => {
    if (shouldBlockKey(e)) {
      e.preventDefault();
      e.stopPropagation();
    }
  });
  on("contextmenu", stop);
  on("dragstart", stop);
  on("dragover", stop);
  on("drop", stop);
  on("selectstart", stop);
  on("copy", stop);
  on("cut", stop);
  on("dblclick", stop);
  on("wheel", (e) => {
    if (e.ctrlKey || e.metaKey) e.preventDefault(); // Ctrl+wheel zoom
  }, { passive: false });
  on("touchmove", (e) => {
    if (e.touches.length > 1) e.preventDefault(); // pinch
  }, { passive: false });
  for (const g of ["gesturestart", "gesturechange", "gestureend"]) {
    win.addEventListener(g, stop as EventListener, { capture: true, passive: false } as AddEventListenerOptions);
    off.push(() => win.removeEventListener(g, stop as EventListener, { capture: true } as EventListenerOptions));
  }
  // Mouse side buttons (3 = back, 4 = forward) and middle-click autoscroll / open-in-new-tab.
  const mouse = (e: MouseEvent) => {
    if (e.button === 1 || e.button === 3 || e.button === 4) e.preventDefault();
  };
  on("mousedown", mouse);
  on("mouseup", mouse);
  on("auxclick", mouse);

  // History lock. Skipped inside an iframe (the marketing demo embeds /kiosk) so the parent
  // page's history is never polluted. The guard entry reuses the current history.state so the Next.js
  // router keeps recognising its own entry.
  if (win.top === win.self) {
    const guard = () => win.history.pushState(win.history.state, "", win.location.href);
    guard();
    const onPop = () => guard();
    win.addEventListener("popstate", onPop);
    off.push(() => win.removeEventListener("popstate", onPop));
  }

  return () => off.forEach((f) => f());
}
