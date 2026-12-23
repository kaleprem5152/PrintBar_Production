/**
 * POST /api/kiosk/verify-pin
 *
 * Verifies a customer's 4-digit collection PIN at the kiosk.
 *
 * Brute-force bound (PINs are only 4 digits):
 * - The attempt slot is RESERVED before any lookup: inside a transaction serialised per device
 *   (pg_advisory_xact_lock) the route counts wrong + in-flight attempts and inserts a reservation row. A burst of
 *   parallel guesses therefore sees its own siblings; at most DEVICE_FREE_FAILURES are ever in flight per device.
 *   If the reservation cannot be written the request fails closed (503).
 * - The lock is keyed on the authenticated device id (escalating 30s .. 15 min). The client IP is only a looser
 *   secondary bound, so one kiosk cannot lock every kiosk behind the same NAT address.
 * - Wrong PINs never lock an ORDER: with a guessable sequential order id that would let anyone lock a victim's order.
 *   An order-context miss counts against the calling device only.
 * - Every miss (no match, locked, expired, lost race) returns the same generic 404 and is counted; the distinct reason
 *   is kept internally in the audit row only.
 * - Global fleet-wide backstop on top (countRecentPinFailures).
 * - Hashed PIN comparison with constant-time matching; paid -> pin_accepted goes through transitionOrder.
 */
import { and, desc, eq, gt, inArray, or, sql } from "drizzle-orm";
import { db } from "@/db";
import { auditEvents, orders } from "@/db/schema";
import { clientIpFromHeaders } from "@/lib/server/security";
import { requireKioskSession } from "@/lib/server/kiosk-identity";
import { announceJob } from "@/lib/server/job-signal";
import { preparePrintFiles } from "@/lib/server/print-ready";
import { pinMatchesOrder, resetPinAttempts } from "@/lib/server/kiosk-orders";
import {
  findByOrderId,
  findOrderByPin,
  countRecentPinFailures,
  hashPin,
  toPublic,
  transitionOrder,
} from "@/lib/server/orders";
import { DEVICE_WINDOW_MS, createSlidingLimiter, isReplayOfAcceptedPin, reservationLockSec } from "./limiter";

export const dynamic = "force-dynamic";

// Per-terminal sliding failure limiter (bounded memory; see limiter.ts)
const limiter = createSlidingLimiter(10, 60_000);
// Fleet-wide backstop only. Raised from 20: the per-terminal escalating lockout is the real brute-force bound,
// and a low shared cap let one person lock PIN entry on every kiosk.
const MAX_GLOBAL_FAILURES = 60;
const GLOBAL_WINDOW_MS = 10 * 60_000;

const GENERIC_NOT_FOUND = "Invalid PIN. No active order found.";
const notFound = () => Response.json({ error: GENERIC_NOT_FOUND }, { status: 404 });

type Reservation = { ok: true; id: number } | { ok: false; retryAfter: number };

/**
 * Takes one attempt slot for this device BEFORE the PIN is looked up. Throws if the database cannot be written
 * (the caller answers 503: a guess must never bypass the limiter because bookkeeping failed).
 * The reservation row is an audit_events row of type pin_verified with outcome "attempt_reserved"; it is rewritten to
 * its final outcome afterwards, and a row that never gets finalised (crash) simply keeps counting as a failure.
 */
async function reserveAttempt(deviceId: string, reqIp: string | undefined, now: number): Promise<Reservation> {
  const since = new Date(now - DEVICE_WINDOW_MS);
  return db.transaction(async (tx) => {
    // Serialise reservations per device so count-then-insert cannot be raced by parallel requests.
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`pin-verify:${deviceId}`}))`);
    const counted = and(
      eq(auditEvents.eventType, "pin_verified"),
      gt(auditEvents.createdAt, since),
      sql`${auditEvents.details}->>'outcome' in ('failed_not_found', 'attempt_reserved')`,
    );
    const [d] = await tx
      .select({ n: sql<number>`count(*)::int`, last: sql<Date | null>`max(${auditEvents.createdAt})` })
      .from(auditEvents)
      .where(and(counted, eq(auditEvents.deviceId, deviceId)));
    let ip: { n: number; lastMs: number | null } | null = null;
    if (reqIp) {
      const [i] = await tx
        .select({ n: sql<number>`count(*)::int`, last: sql<Date | null>`max(${auditEvents.createdAt})` })
        .from(auditEvents)
        .where(and(counted, eq(auditEvents.ipAddress, reqIp)));
      ip = { n: i?.n ?? 0, lastMs: i?.last ? new Date(i.last).getTime() : null };
    }
    const remaining = reservationLockSec({ n: d?.n ?? 0, lastMs: d?.last ? new Date(d.last).getTime() : null }, ip, now);
    if (remaining > 0) return { ok: false as const, retryAfter: remaining };
    const [row] = await tx
      .insert(auditEvents)
      .values({ eventType: "pin_verified", deviceId, ipAddress: reqIp, details: { outcome: "attempt_reserved" } })
      .returning({ id: auditEvents.id });
    return { ok: true as const, id: row.id };
  });
}

export async function POST(req: Request) {
  // Only a paired, un-revoked kiosk browser session may even attempt a PIN.
  const gate = await requireKioskSession();
  if (!gate.ok) return gate.res;
  const deviceId = gate.session.deviceId;

  const now = Date.now();
  // Limiter keyed on the authenticated device (forwarded-for headers are spoofable); IP is the looser secondary bound.
  const clientIp = deviceId;
  // Hop-aware: only the entry added by our own trusted proxy, never a client-supplied leftmost value.
  const reqIp = clientIpFromHeaders(req.headers) || undefined;

  const gateCheck = limiter.check(clientIp, now);
  if (!gateCheck.allowed) {
    return Response.json(
      { error: "Too many attempts from this terminal. Please wait 1 minute.", retryAfter: gateCheck.retryAfterSec },
      { status: 429, headers: { "Retry-After": String(gateCheck.retryAfterSec) } },
    );
  }

  const { pin, orderId } = (await req.json().catch(() => ({}))) as { pin?: unknown; orderId?: unknown };
  if (typeof pin !== "string" || !/^\d{4}$/.test(pin.trim())) {
    limiter.record(clientIp, now);
    return Response.json({ error: "Invalid PIN format. Enter 4 digits." }, { status: 400 });
  }

  const cleanPin = pin.trim();

  // Fleet-wide backstop. Fail closed if the count cannot be read.
  try {
    if ((await countRecentPinFailures(GLOBAL_WINDOW_MS)) >= MAX_GLOBAL_FAILURES) {
      return Response.json(
        { error: "Too many wrong PINs. Please wait a few minutes and try again." },
        { status: 429, headers: { "Retry-After": "300" } },
      );
    }
  } catch {
    return Response.json({ error: "Temporarily unavailable." }, { status: 503 });
  }

  // Reserve the attempt slot BEFORE doing any work. Fail closed if it cannot be written.
  let slot: Reservation;
  try {
    slot = await reserveAttempt(deviceId, reqIp, now);
  } catch {
    return Response.json({ error: "Temporarily unavailable." }, { status: 503 });
  }
  if (!slot.ok) {
    return Response.json(
      { error: "Too many attempts from this terminal. Please wait.", retryAfter: slot.retryAfter },
      { status: 429, headers: { "Retry-After": String(slot.retryAfter) } },
    );
  }
  const slotId = slot.id;

  /** Rewrites the reservation to its final outcome. Never throws: an unfinalised row keeps counting as a failure. */
  const finalize = async (details: Record<string, unknown>, forOrder?: string) => {
    try {
      await db.update(auditEvents).set({ details, orderId: forOrder ?? null }).where(eq(auditEvents.id, slotId));
    } catch {
      /* the reservation still counts as an attempt */
    }
  };
  /** A miss of any kind: counted (outcome feeds the global cap), generic 404, specific reason only in the audit row. */
  const miss = async (reason: string, forOrder?: string) => {
    limiter.record(clientIp, now);
    await finalize({ outcome: "failed_not_found", reason }, forOrder);
    return notFound();
  };

  // Order-context attempt: the kiosk names the order. A wrong PIN counts against THIS DEVICE only (never locks
  // the order: the order id is guessable, so an order lock would be a denial of service on someone else's order).
  if (typeof orderId === "string" && orderId) {
    const ctx = await findByOrderId(orderId);
    if (ctx && ctx.status === "paid" && !pinMatchesOrder(ctx, cleanPin)) {
      return miss("wrong_pin_for_order", ctx.orderId);
    }
    // Unknown / not-paid order id falls through to the generic PIN-only lookup (no information leak).
  }

  // Look up an active order with this PIN (searches both plaintext and HMAC-SHA256 hash)
  const o = await findOrderByPin(cleanPin);

  if (!o) {
    // Lost-response recovery: this same terminal already had this PIN accepted moments ago, so the
    // retry gets the same order back (read-only; nothing is re-claimed or re-queued) instead of a
    // misleading "invalid PIN". Not counted as a failure.
    try {
      const [replay] = await db
        .select()
        .from(orders)
        .where(and(or(eq(orders.pin, cleanPin), eq(orders.pinHash, hashPin(cleanPin))), inArray(orders.status, ["pin_accepted", "queued", "claimed"]), eq(orders.deviceId, deviceId)))
        .orderBy(desc(orders.id))
        .limit(1);
      if (replay && isReplayOfAcceptedPin(replay, deviceId, now)) {
        await finalize({ outcome: "replay", status: "replay_of_accepted" }, replay.orderId);
        return Response.json(toPublic(replay, false));
      }
    } catch {
      /* fall through to the normal not-found answer */
    }
    return miss("no_active_order");
  }

  // Locked or expired orders answer exactly like a miss (and count), so a guess cannot learn that a PIN exists.
  if (o.pinLockedUntil && new Date(o.pinLockedUntil).getTime() > now) return miss("order_locked", o.orderId);
  if (o.expiresAt && new Date(o.expiresAt).getTime() < now) return miss("pin_expired", o.orderId);

  // Accept the PIN only once: paid -> pin_accepted through the central transitionOrder (row lock + compare-and-set
  // on `paid`, audited; the PIN stays because pin_accepted still holds it). A concurrent request finds the order
  // already pin_accepted (noop) or beyond it. The admin mirror is re-synced by transitionOrder.
  const moved = await transitionOrder({
    orderId: o.orderId,
    to: "pin_accepted",
    from: ["paid"],
    actor: `kiosk:${deviceId}`,
    reason: "pin_verified",
    // Bind the order to the kiosk that accepted the PIN (the agent claims by device id).
    set: { deviceId: o.deviceId ?? deviceId },
  });
  if (!moved.ok || moved.noop) return miss("lost_race_or_not_paid", o.orderId);
  const updated = moved.order;
  announceJob();
  void preparePrintFiles(updated); // normally ready since the order was made; joins or restarts that work otherwise

  await resetPinAttempts(o.orderId).catch(() => {});
  await finalize({ outcome: "accepted", status: "paid_to_pin_accepted" }, o.orderId);

  return Response.json(toPublic(updated, false));
}
