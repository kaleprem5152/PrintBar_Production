/**
 * Lets the kiosk pick up a new deploy by itself. Its page stays open for days, so without this it keeps
 * running the old screens until someone restarts the browser. Pure, so node tests can load it.
 */

/** Heartbeats in a row that must name the new build: during a deploy the old and new server can both answer. */
export const UPDATE_BEATS = 4;

/** New count of heartbeats in a row that came from another build than the page's own. */
export function countNewer(count: number, page: string | null, server: string | null): number {
  if (!page || !server) return count;
  return page === server ? 0 : count + 1;
}

/** Only from the start screen, with nobody using it. */
export function shouldReload(count: number, screen: string, idleMs: number): boolean {
  return count >= UPDATE_BEATS && screen === "welcome" && idleMs >= 10_000;
}
