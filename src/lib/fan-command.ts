/**
 * Pure validation for the kiosk fan commands (no imports so it is unit-testable).
 * Payload keys match raspberry-pi-agent/agent.py `_execute_command`: `state` ('on'|'off') and `seconds`.
 * An override is always time-limited; the Pi additionally caps it at its own FAN_OVERRIDE_MAX_S.
 */
export const FAN_OVERRIDE_MIN_SECONDS = 60;
export const FAN_OVERRIDE_MAX_SECONDS = 1800;

export type FanOverrideResult =
  | { ok: true; payload: { state: "on" | "off"; seconds: number } }
  | { ok: false; error: string };

export function parseFanOverride(input: { state?: unknown; seconds?: unknown }): FanOverrideResult {
  const state = input.state;
  if (state !== "on" && state !== "off") return { ok: false, error: "Fan state must be 'on' or 'off'" };
  const raw = input.seconds;
  const n = typeof raw === "string" && raw.trim() !== "" ? Number(raw) : raw;
  if (typeof n !== "number" || !Number.isInteger(n)) return { ok: false, error: "Fan override seconds must be a whole number" };
  if (n < FAN_OVERRIDE_MIN_SECONDS || n > FAN_OVERRIDE_MAX_SECONDS) {
    return { ok: false, error: `Fan override must be between ${FAN_OVERRIDE_MIN_SECONDS} and ${FAN_OVERRIDE_MAX_SECONDS} seconds` };
  }
  return { ok: true, payload: { state, seconds: n } };
}
