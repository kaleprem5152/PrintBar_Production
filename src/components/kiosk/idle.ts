/**
 * Idle policy. Pure and importable by node tests.
 *
 * Rule: the idle reset only ever applies to screens where a customer is typing or reading and
 * nothing is in flight on the printer. It NEVER runs while a job is preparing or printing: a
 * screen reset must not hide a paid job's progress, and it never cancels anything (the kiosk has
 * no cancel call; the Pi agent keeps printing regardless of what this screen shows).
 */

export const IDLE_WARN_MS = 45_000; // show "Still there?" after this much inactivity
export const IDLE_RESET_MS = 60_000; // clear customer state and go to welcome
export const COMPLETED_RETURN_S = 25; // "Done" screen auto-returns after this many seconds
export const RATED_RETURN_S = 8; // at least this long to read the thank-you after a rating
export const MANUAL_HELP_RESET_MS = 60_000; // "ask staff" notice does not block the next customer forever

/** Screens where inactivity triggers the warning and the reset. */
const IDLE_SCREENS: readonly string[] = ["scan", "pin", "summary", "failed", "printer_unavailable", "not_found", "manual_assistance"];

/** Exposed for the consistency test against state.ts. */
export const IDLE_SCREENS_FOR_TEST: readonly string[] = IDLE_SCREENS;

export type IdleDecision = "none" | "warn" | "reset";

export function idleDecision(screen: string, idleMs: number): IdleDecision {
  if (!IDLE_SCREENS.includes(screen)) return "none";
  // Resetting "summary" while the job is live is only a screen reset: the job keeps running.
  // Manual-assistance notices reset on their own timer and show no warning.
  const resetAfter = screen === "manual_assistance" ? MANUAL_HELP_RESET_MS : IDLE_RESET_MS;
  if (idleMs >= resetAfter) return "reset";
  if (screen !== "manual_assistance" && idleMs >= IDLE_WARN_MS) return "warn";
  return "none";
}

/** Seconds left before reset, for the warning overlay. */
export function secondsUntilReset(idleMs: number): number {
  return Math.max(0, Math.ceil((IDLE_RESET_MS - idleMs) / 1000));
}
