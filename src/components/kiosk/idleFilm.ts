/**
 * When the start screen plays the idle film. Pure, so node tests can load it.
 *
 * The film shows prices and a QR code to the live site, and neither can change by itself. So it only plays while
 * the active price card still says what the film says. A new film needs a new file name (it is cached for a year)
 * and its prices here.
 */
export const IDLE_FILM = { src: "/media/kiosk-idle-v2.mp4", bwPaise: 200, colorPaise: 800 } as const;

/** Untouched start screen for this long, then the film. */
export const FILM_START_MS = 120_000;
/** The closing film still covers the screen for this long, so the touch that closed it cannot press a button below. */
export const FILM_CLOSE_MS = 400;

/** Only from the start screen: a fault, a lost network or a customer's own screen is never hidden. */
export function filmDue(screen: string, idleMs: number, prices: { bwPaise: number; colorPaise: number } | null): boolean {
  return screen === "welcome" && idleMs >= FILM_START_MS && prices?.bwPaise === IDLE_FILM.bwPaise && prices.colorPaise === IDLE_FILM.colorPaise;
}
