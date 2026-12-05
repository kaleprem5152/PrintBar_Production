import type { NextRequest } from "next/server";
import { db } from "@/db";
import { auditLogs } from "@/db/schema";
import { getAuth, type AuthUser } from "./auth";
import type { Permission } from "./rbac";
import { checkCrossSite, clientIpFromHeaders, configuredAllowedOrigins, isJsonContentType, isMutatingMethod } from "./server/security";

export class ApiError extends Error {
  constructor(
    public status: number,
    message: string,
    public extra?: Record<string, unknown>,
  ) {
    super(message);
  }
}

export type Ctx<P> = {
  req: NextRequest;
  user: AuthUser;
  params: P;
  ip: string | null;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  body: () => Promise<Record<string, any>>;
};

export function clientIp(req: NextRequest): string | null {
  // Trusted-hop aware (TRUSTED_PROXY_HOPS, default 1): the leftmost X-Forwarded-For entry is client-controlled.
  return clientIpFromHeaders(req.headers);
}

/** Paths a user who still has a temporary/default password may call (so they can change it or sign out). */
export const MUST_CHANGE_ALLOWED_PATHS = ["/api/admin/profile", "/api/admin/session", "/api/admin/me", "/api/admin/logout"];

/** Wraps a route handler with authentication, RBAC, JSON-only mutations and uniform errors. */
export function route<P = Record<string, string>>(
  perm: Permission | Permission[] | null,
  handler: (c: Ctx<P>) => Promise<unknown>,
) {
  return async (req: NextRequest, ctx: { params: Promise<P> }): Promise<Response> => {
    try {
      // CSRF: reject cross-site state-changing requests before touching the session.
      if (checkCrossSite(req.headers, req.method, configuredAllowedOrigins())) throw new ApiError(403, "Cross-site request blocked");
      const user = await getAuth();
      if (!user) throw new ApiError(401, "Not authenticated");
      if (user.mustChangePassword && !MUST_CHANGE_ALLOWED_PATHS.includes(req.nextUrl.pathname)) {
        // 403, not 401: the client redirects to /login on 401.
        throw new ApiError(403, "You must change your temporary password before continuing", { code: "password_change_required" });
      }
      if (perm) {
        const need = Array.isArray(perm) ? perm : [perm];
        if (!need.some((p) => user.permissions.includes(p))) throw new ApiError(403, "You don't have permission to do this");
      }
      const mutating = isMutatingMethod(req.method);
      if (mutating && !isJsonContentType(req.headers.get("content-type"))) {
        throw new ApiError(415, "JSON body required");
      }
      const params = (ctx?.params ? await ctx.params : {}) as P;
      const out = await handler({
        req,
        user,
        params,
        ip: clientIp(req),
        body: async () => {
          try {
            const b = await req.json();
            return b && typeof b === "object" ? b : {};
          } catch {
            throw new ApiError(400, "Invalid JSON body");
          }
        },
      });
      if (out instanceof Response) return out;
      return Response.json(out ?? { ok: true }, { headers: { "Cache-Control": "no-store" } });
    } catch (e) {
      if (e instanceof ApiError) return Response.json({ error: e.message, ...e.extra }, { status: e.status });
      const msg = e instanceof Error ? e.message : "Unexpected error";
      // Unique-index violations (duplicate retry / duplicate refund guards)
      if (/duplicate key|unique constraint/i.test(msg) || (e as { code?: string })?.code === "23505") {
        return Response.json({ error: "Duplicate operation blocked — an identical action is already in progress." }, { status: 409 });
      }
      console.error("[api]", req.method, req.nextUrl.pathname, e);
      return Response.json({ error: "Internal error" }, { status: 500 });
    }
  };
}

/** Super Admin only. Used for actions that can grant access or end other people's access (users.manage alone is not enough). */
export function requireSuperAdmin(user: Pick<AuthUser, "role">, what = "This action") {
  if (user.role !== "super_admin") throw new ApiError(403, `${what} is limited to Super Admins`);
}

export async function audit(
  c: { user: Pick<AuthUser, "id" | "name" | "role"> | null; ip?: string | null },
  action: string,
  entity?: string,
  entityId?: string | number,
  details: Record<string, unknown> = {},
) {
  await db.insert(auditLogs).values({
    userId: c.user?.id ?? null,
    userName: c.user?.name ?? "System",
    role: c.user?.role ?? null,
    action,
    entity: entity ?? null,
    entityId: entityId != null ? String(entityId) : null,
    details: redactSecrets(details) as Record<string, unknown>,
    ip: c.ip ?? null,
  });
}

const SECRET_KEY = /pass(word)?|secret|token|authorization|cookie|(^|[^a-z])pin([^a-z]|$)|pinhash|temp(orary)?pw/i;
/** Defence in depth: audit details must never carry credentials, even if a caller passes them by mistake. */
export function redactSecrets(v: unknown, depth = 0): unknown {
  if (depth > 6 || v == null) return v;
  if (Array.isArray(v)) return v.map((x) => redactSecrets(x, depth + 1));
  if (typeof v === "object" && !(v instanceof Date)) {
    return Object.fromEntries(
      Object.entries(v as Record<string, unknown>).map(([k, x]) => [k, SECRET_KEY.test(k) && typeof x !== "boolean" ? "[redacted]" : redactSecrets(x, depth + 1)]),
    );
  }
  return v;
}

/* ── validation helpers ── */
export function str(v: unknown, name: string, o: { min?: number; max?: number; optional?: boolean } = {}): string {
  if (v == null || v === "") {
    if (o.optional) return "";
    throw new ApiError(400, `${name} is required`);
  }
  if (typeof v !== "string") throw new ApiError(400, `${name} must be text`);
  const s = v.trim();
  if (o.min && s.length < o.min) throw new ApiError(400, `${name} must be at least ${o.min} characters`);
  if (s.length > (o.max ?? 500)) throw new ApiError(400, `${name} is too long`);
  return s;
}

export function int(v: unknown, name: string, o: { min?: number; max?: number } = {}): number {
  const n = typeof v === "string" && v.trim() !== "" ? Number(v) : v;
  if (typeof n !== "number" || !Number.isFinite(n) || !Number.isInteger(n)) throw new ApiError(400, `${name} must be a whole number`);
  if (o.min != null && n < o.min) throw new ApiError(400, `${name} must be ≥ ${o.min}`);
  if (o.max != null && n > o.max) throw new ApiError(400, `${name} must be ≤ ${o.max}`);
  return n;
}

export function oneOf<T extends string>(v: unknown, name: string, allowed: readonly T[]): T {
  if (typeof v !== "string" || !allowed.includes(v as T)) throw new ApiError(400, `${name} must be one of: ${allowed.join(", ")}`);
  return v as T;
}

export function pageParams(sp: URLSearchParams, defSize = 20) {
  const page = Math.max(1, Number(sp.get("page") ?? 1) || 1);
  const size = Math.min(100, Math.max(1, Number(sp.get("size") ?? defSize) || defSize));
  return { page, size, offset: (page - 1) * size };
}

/** Parse ?from=YYYY-MM-DD&to=YYYY-MM-DD (IST days, inclusive) → [from, toExclusive). */
export function dateRange(sp: URLSearchParams, defaultDays = 7): { from: Date; to: Date; days: number } {
  const dayMs = 86400_000;
  const istOffset = 5.5 * 3600_000;
  const startOfIstDay = (d: Date) => new Date(Math.floor((d.getTime() + istOffset) / dayMs) * dayMs - istOffset);
  const parse = (s: string | null) => (s && /^\d{4}-\d{2}-\d{2}$/.test(s) ? new Date(`${s}T00:00:00+05:30`) : null);
  const today = startOfIstDay(new Date());
  const to = parse(sp.get("to"));
  const from = parse(sp.get("from"));
  const end = to ? new Date(to.getTime() + dayMs) : new Date(today.getTime() + dayMs);
  const start = from ?? new Date(end.getTime() - defaultDays * dayMs);
  const safeStart = start.getTime() >= end.getTime() ? new Date(end.getTime() - dayMs) : start;
  return { from: safeStart, to: end, days: Math.max(1, Math.round((end.getTime() - safeStart.getTime()) / dayMs)) };
}
