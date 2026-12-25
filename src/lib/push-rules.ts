// Who gets a phone push for a notification. Pure, so it can be tested without a database.
import type { NotifyPrefs } from "@/db/schema";
import type { Severity } from "./constants";

const RANK: Record<string, number> = { info: 0, warning: 1, critical: 2 };

export function wantsPush(prefs: NotifyPrefs | null | undefined, n: { type: string; severity: Severity }): boolean {
  if (!prefs?.push || prefs.types?.[n.type] === false) return false;
  return (RANK[n.severity] ?? 0) >= (RANK[prefs.minSeverity ?? "info"] ?? 0);
}

/** The push service says this subscription no longer exists (app removed, permission revoked). */
export const isGone = (status: number | undefined) => status === 404 || status === 410;
