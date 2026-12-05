// Structured JSON-lines logger with secret redaction. No dependencies, safe in any runtime.
// Usage: log.info("order.created", { orderId, amount }); log.error("db.failed", { err });

type Level = "debug" | "info" | "warn" | "error";
const ORDER: Record<Level, number> = { debug: 10, info: 20, warn: 30, error: 40 };

const SENSITIVE_KEY =
  /(pass(word)?|secret|token|authorization|cookie|api[-_]?key|service[-_]?role|signature|pin|otp|salt|private|credential|ca_cert|database_url|connection[-_]?string)/i;
// Keys that merely contain a sensitive word but are safe (counts/flags/ids).
const SAFE_KEY = /^(pinned|pinSet|pin_set|hasPin|tokenCount|pinAttempts)$/i;
const URL_CREDENTIALS = /(\b[a-z][a-z0-9+.-]*:\/\/)([^\s/:@]+):([^\s/@]+)@/gi;
const BEARER = /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi;

export const REDACTED = "[REDACTED]";

export function redactString(s: string): string {
  return s.replace(URL_CREDENTIALS, `$1$2:${REDACTED}@`).replace(BEARER, `$1 ${REDACTED}`);
}

export function redact(value: unknown, depth = 0, seen = new WeakSet<object>()): unknown {
  if (value == null) return value;
  if (typeof value === "string") return redactString(value.length > 2000 ? `${value.slice(0, 2000)}...[truncated]` : value);
  if (typeof value !== "object") return typeof value === "function" ? undefined : value;
  if (value instanceof Error) {
    return { name: value.name, message: redactString(value.message), stack: value.stack ? redactString(value.stack.split("\n").slice(0, 6).join("\n")) : undefined };
  }
  if (seen.has(value as object)) return "[Circular]";
  if (depth >= 5) return "[MaxDepth]";
  seen.add(value as object);
  if (Array.isArray(value)) return value.slice(0, 50).map((v) => redact(v, depth + 1, seen));
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    out[k] = SENSITIVE_KEY.test(k) && !SAFE_KEY.test(k) ? REDACTED : redact(v, depth + 1, seen);
  }
  return out;
}

function threshold(): number {
  const l = (process.env.LOG_LEVEL ?? "info").toLowerCase() as Level;
  return ORDER[l] ?? ORDER.info;
}

function emit(level: Level, event: string, fields?: Record<string, unknown>) {
  if (ORDER[level] < threshold()) return;
  const line = JSON.stringify({ ts: new Date().toISOString(), level, event, ...(redact(fields ?? {}) as object) });
  (level === "error" ? console.error : level === "warn" ? console.warn : console.log)(line);
}

export const log = {
  debug: (event: string, fields?: Record<string, unknown>) => emit("debug", event, fields),
  info: (event: string, fields?: Record<string, unknown>) => emit("info", event, fields),
  warn: (event: string, fields?: Record<string, unknown>) => emit("warn", event, fields),
  error: (event: string, fields?: Record<string, unknown>) => emit("error", event, fields),
};
