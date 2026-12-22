/**
 * Key input abstraction for the kiosk. Customers can use the on-screen keypad and buttons (touch or
 * mouse, handled by the screens themselves), a keyboard, or a physical keypad (USB/GPIO bridged to
 * key events). Every key the UI reacts to is a `KioskInput`; any device is supported by mapping it to one of these.
 *
 * A GPIO/keypad bridge that cannot emit real keyboard events can dispatch
 *   window.dispatchEvent(new CustomEvent("pb-kiosk-key", { detail: "5" }))
 * with a name accepted by `parseExternalKeyName`.
 *
 * Plain module (no runtime imports) so node tests can load it.
 */

export type KioskInput =
  | { kind: "digit"; digit: string }
  | { kind: "backspace" }
  | { kind: "clear" }
  | { kind: "enter" }
  | { kind: "escape" }
  | { kind: "nav"; dir: "prev" | "next" };

export const KIOSK_KEY_EVENT = "pb-kiosk-key";

export type KeyLike = {
  key?: string;
  code?: string;
  ctrlKey?: boolean;
  altKey?: boolean;
  metaKey?: boolean;
  repeat?: boolean;
};

const NUMPAD_CODE = /^Numpad([0-9])$/;

/** Map a keyboard event to a kiosk input, or null. Modifier combos never map (they are blocked elsewhere). */
export function keyEventToInput(e: KeyLike): KioskInput | null {
  if (e.ctrlKey || e.altKey || e.metaKey) return null;
  const key = e.key ?? "";
  if (/^[0-9]$/.test(key)) return { kind: "digit", digit: key };
  // NumLock off: the numpad reports Insert/End/ArrowDown... in `key`, but `code` still says NumpadN.
  const np = e.code ? NUMPAD_CODE.exec(e.code) : null;
  if (np) return { kind: "digit", digit: np[1] };
  if (key === "Backspace") return { kind: "backspace" };
  if (key === "Delete") return { kind: "clear" };
  if (key === "Enter" || e.code === "NumpadEnter") return { kind: "enter" };
  if (key === "Escape") return { kind: "escape" };
  if (key === "ArrowLeft" || key === "ArrowUp") return { kind: "nav", dir: "prev" };
  if (key === "ArrowRight" || key === "ArrowDown") return { kind: "nav", dir: "next" };
  return null;
}

/** Names a hardware keypad bridge may send via the custom event. */
export function parseExternalKeyName(name: unknown): KioskInput | null {
  if (typeof name !== "string") return null;
  if (/^[0-9]$/.test(name)) return { kind: "digit", digit: name };
  switch (name.toLowerCase()) {
    case "backspace":
    case "back":
      return { kind: "backspace" };
    case "clear":
      return { kind: "clear" };
    case "enter":
    case "ok":
    case "confirm":
      return { kind: "enter" };
    case "escape":
    case "esc":
    case "cancel":
      return { kind: "escape" };
    case "prev":
    case "left":
    case "up":
      return { kind: "nav", dir: "prev" };
    case "next":
    case "right":
    case "down":
      return { kind: "nav", dir: "next" };
    default:
      return null;
  }
}

/**
 * Keys the page should swallow so a customer cannot navigate away or zoom. Best effort only: the
 * browser reserves some shortcuts (Ctrl+W/T/L, F11, Alt+F4) that page script cannot stop; those are
 * disabled by Chromium kiosk flags / enterprise policy on the Pi.
 */
export function shouldBlockKey(e: KeyLike): boolean {
  const key = e.key ?? "";
  if (e.ctrlKey || e.metaKey) return true; // zoom, reload, print, save, view-source, devtools, find...
  if (e.altKey) return true; // Alt+Left/Right history, Alt+Home, menu access
  if (/^F([1-9]|1[0-2])$/.test(key)) return true; // F5 reload, F11 fullscreen, F12 devtools, F1 help...
  if (key === "BrowserBack" || key === "BrowserForward" || key === "BrowserRefresh" || key === "BrowserHome" || key === "BrowserSearch" || key === "BrowserFavorites") return true;
  if (key === "ContextMenu") return true;
  return false;
}

/** Keys the kiosk handles itself and must not let the browser also act on (scroll, find-as-you-type, back). */
export function shouldPreventDefaultForInput(i: KioskInput | null, target: { tagName?: string } | null): boolean {
  if (!i) return false;
  const tag = (target?.tagName ?? "").toUpperCase();
  const onButton = tag === "BUTTON" || tag === "A";
  if (i.kind === "enter" && onButton) return false; // native click on the focused button
  return true;
}

/** PIN buffer helpers: 4 numeric digits, nothing else ever enters the buffer. */
export const PIN_LENGTH = 4;

export function pinAppend(pin: string, digit: string): string {
  if (!/^[0-9]$/.test(digit)) return pin;
  return pin.length >= PIN_LENGTH ? pin : pin + digit;
}

export function pinBackspace(pin: string): string {
  return pin.slice(0, -1);
}

export function pinIsComplete(pin: string): boolean {
  return new RegExp(`^[0-9]{${PIN_LENGTH}}$`).test(pin);
}
