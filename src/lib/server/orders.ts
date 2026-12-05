import "server-only";
import { createHmac, randomBytes } from "crypto";
import { and, desc, eq, gt, inArray, or, sql } from "drizzle-orm";
import { db } from "@/db";
import { auditEvents, devices, orders, payments, paymentTransactions, printJobs, type OrderDoc } from "@/db/schema";
import { PIN_TTL_HOURS } from "@/lib/config";
import { canMarkPaid, isProduction, PAYABLE_STATUSES } from "@/lib/server/security";
import { isActivePinUniqueViolation, resolveCashfreeConfig } from "@/lib/server/payments-core";

export type OrderRow = typeof orders.$inferSelect;

// ─── PIN Hashing ─────────────────────────────────────────────────────────────

/** Computes a keyed HMAC-SHA256 hash for secure PIN comparison & storage */
export function hashPin(pin: string): string {
  // Production must set PIN_SALT: a salt that lives in source code protects nothing.
  const salt = process.env.PIN_SALT || (isProduction() ? "" : "printbar-dev-pin-salt");
  if (!salt) throw new Error("PIN_SALT must be set in production");
  return createHmac("sha256", salt).update(pin.trim()).digest("hex");
}

// ─── Order references ─────────────────────────────────────────────────────────

/** Generate a human-readable order reference: PB-YYYY-NNNNN */
export function newOrderRef(id: number) {
  const year = new Date().getFullYear();
  return `PB-${year}-${String(id).padStart(5, "0")}`;
}

export function expiryFromNow() {
  return new Date(Date.now() + PIN_TTL_HOURS * 3600 * 1000);
}

// ─── Bidirectional Sync with Admin Dashboard Schema ──────────────────────────

/**
 * Synchronizes an order row into authoritative admin `printJobs` and `payments` tables.
 * Guarantees zero discrepancy between customer-facing orders and admin control centre.
 */
export async function syncOrderToPrintJob(orderOrId: string | OrderRow): Promise<void> {
  try {
    let o: OrderRow | null = null;
    if (typeof orderOrId === "string") {
      const [row] = await db.select().from(orders).where(eq(orders.orderId, orderOrId));
      o = row ?? null;
    } else {
      o = orderOrId;
    }
    if (!o) return;

    const docs = (Array.isArray(o.docs) ? o.docs : []) as OrderDoc[];
    const fileName = docs[0]?.name || "Document.pdf";
    const amountPaise = o.amountPaise ?? Math.round(o.amount * 100);

    let pjStatus = "created";
    if (o.status === "completed") pjStatus = "completed";
    else if (o.status === "failed") pjStatus = "failed";
    else if (o.status === "cancelled") pjStatus = "cancelled";
    else if (o.status === "printing" || o.status === "fallback_printing") pjStatus = "printing";
    else if (o.status === "claimed" || o.status === "processing") pjStatus = "claimed";
    else if (["paid", "pin_accepted", "queued"].includes(o.status)) pjStatus = "queued";
    else if (o.status === "payment_failed") pjStatus = "failed";

    let payStatus = "pending";
    if (["paid", "pin_accepted", "queued", "claimed", "processing", "printing", "completed"].includes(o.status)) {
      payStatus = "success";
    } else if (o.status === "payment_failed") {
      payStatus = "failed";
    } else if (o.status === "refunded") {
      payStatus = "refunded";
    }

    const printerId = o.printerUsed || (o.colorMode === "color" ? "canon_gx6170" : "kyocera_pa3500x");

    await db
      .insert(printJobs)
      .values({
        id: o.orderId,
        customerRef: o.token || o.orderId,
        fileName,
        pages: o.pagesToPrint || 1,
        colorMode: o.colorMode || "bw",
        sided: o.sides || "single",
        pagesPerSheet: o.pagesPerSheet ?? 1,
        copies: o.copies ?? 1,
        amountPaise,
        paymentStatus: payStatus,
        status: pjStatus,
        kioskId: "PB-K01",
        printerId,
        pagesPrinted: o.pagesPrinted || 0,
        errorCode: o.failureReason || null,
        errorMessage: o.failureReason || null,
        retryCount: 0,
        documentDeletedAt: o.filesDeletedAt || null,
        createdAt: o.createdAt || new Date(),
        updatedAt: o.updatedAt || new Date(),
      })
      .onConflictDoUpdate({
        target: printJobs.id,
        set: {
          customerRef: o.token || o.orderId,
          fileName,
          pages: o.pagesToPrint || 1,
          colorMode: o.colorMode || "bw",
          sided: o.sides || "single",
          pagesPerSheet: o.pagesPerSheet ?? 1,
          copies: o.copies ?? 1,
          amountPaise,
          paymentStatus: payStatus,
          status: pjStatus,
          kioskId: "PB-K01",
          printerId,
          pagesPrinted: o.pagesPrinted || 0,
          errorCode: o.failureReason || null,
          errorMessage: o.failureReason || null,
          documentDeletedAt: o.filesDeletedAt || null,
          updatedAt: o.updatedAt || new Date(),
        },
      });

    const cfOrderId = o.cashfreeOrderId || o.orderId;
    if (payStatus === "success" || o.cashfreePaymentId) {
      await db
        .insert(payments)
        .values({
          jobId: o.orderId,
          orderId: cfOrderId,
          transactionId: o.cashfreePaymentId || null,
          amountPaise,
          feePaise: 0,
          method: o.paymentMethod || "upi",
          status: payStatus,
          refundedPaise: o.refundedAmount ? Math.round(o.refundedAmount * 100) : 0,
          failureReason: o.failureReason || null,
          createdAt: o.createdAt || new Date(),
          paidAt: payStatus === "success" ? (o.paidAt || o.createdAt || new Date()) : null,
        })
        .onConflictDoUpdate({
          target: payments.orderId,
          set: {
            transactionId: o.cashfreePaymentId || null,
            amountPaise,
            status: payStatus,
            refundedPaise: o.refundedAmount ? Math.round(o.refundedAmount * 100) : 0,
            paidAt: payStatus === "success" ? (o.paidAt || o.createdAt || new Date()) : null,
          },
        });
    }
  } catch (err) {
    console.error(`[syncOrderToPrintJob] Error syncing order:`, err);
  }
}

// ─── In-Memory Fallback Store (Only for Dev / Isolated Demo) ───────────────────

const DEMO_DOC: OrderDoc = {
  id: "demo-semester-notes",
  name: "Semester_Notes.pdf",
  size: 482_000,
  pages: 30,
  selected: 30,
  range: null,
  estimated: false,
  kind: "pdf",
};

let nextMemoryId = 145;
const memoryOrders = new Map<string, OrderRow>();
const memoryDevices = new Map<string, typeof devices.$inferSelect>();

function initMemoryStore() {
  // Production has no demo data and no in-memory store (also keeps PIN_SALT off the import path).
  if (isProduction() || memoryOrders.size > 0) return;

  const demoOrder: OrderRow = {
    id: 142,
    orderId: "PB-2026-00142",
    token: "demo",
    status: "paid",
    docs: [DEMO_DOC],
    pagesPerCopy: 30,
    copies: 1,
    colorMode: "bw",
    paperSize: "A4",
    sides: "single",
    orientation: "portrait",
    pagesPerSheet: 1,
    physicalSheets: 30,
    billingBasis: "sheet",
    amount: 60,
    amountPaise: 6000,
    rateApplied: 2,
    pagesToPrint: 30,
    pricingSnapshot: null,
    cashfreeOrderId: null,
    cashfreePaymentId: null,
    paidAt: new Date(),
    pin: "4827",
    pinHash: hashPin("4827"),
    pinAttempts: 0,
    pinLockedUntil: null,
    expiresAt: new Date(Date.now() + 1000 * 3600 * 24 * 365),
    deviceId: "PB-K01",
    printerUsed: "kyocera_pa3500x",
    fallbackPrinter: null,
    cupsJobId: null,
    fallbackCupsJobId: null,
    printStartedAt: null,
    printClaimedAt: null,
    pagesPrinted: 0,
    sheetsPrinted: 0,
    sheetsAttempted: 0,
    sheetsConfirmed: 0,
    printBaseline: 0,
    fallbackAt: null,
    completedAt: null,
    failureReason: null,
    cashfreeSessionId: null,
    paymentMethod: null,
    paidAmountPaise: 6000,
    cashfreeRefundId: null,
    refundStatus: "NOT_REQUIRED",
    refundedAmount: 0,
    refundableAmount: 0,
    filesDeleted: false,
    filesDeletedAt: null,
    cleanupStatus: "PENDING",
    cleanupAttempts: 0,
    cleanupError: null,
    lastReconciledAt: null,
    reconciliationNotes: null,
    deletedAt: null,
    isDemo: true,
    createdAt: new Date(),
    updatedAt: new Date(),
  };

  const expiredOrder: OrderRow = {
    id: 139,
    orderId: "PB-2026-00139",
    token: "expired",
    status: "paid",
    docs: [{ ...DEMO_DOC, id: "demo-expired", name: "Lab_Report.pdf", pages: 8, selected: 8 }],
    pagesPerCopy: 8,
    copies: 1,
    colorMode: "color",
    paperSize: "A4",
    sides: "single",
    orientation: "portrait",
    pagesPerSheet: 1,
    physicalSheets: 8,
    billingBasis: "sheet",
    amount: 64,
    amountPaise: 6400,
    rateApplied: 8,
    pagesToPrint: 8,
    pricingSnapshot: null,
    cashfreeOrderId: null,
    cashfreePaymentId: null,
    paidAt: new Date(Date.now() - 1000 * 3600 * 48),
    pin: "0000",
    pinHash: hashPin("0000"),
    pinAttempts: 0,
    pinLockedUntil: null,
    expiresAt: new Date(Date.now() - 1000 * 3600 * 24),
    deviceId: "PB-K01",
    printerUsed: "canon_gx6170",
    fallbackPrinter: null,
    cupsJobId: null,
    fallbackCupsJobId: null,
    printStartedAt: null,
    printClaimedAt: null,
    pagesPrinted: 8,
    sheetsPrinted: 8,
    sheetsAttempted: 8,
    sheetsConfirmed: 8,
    printBaseline: 0,
    fallbackAt: null,
    completedAt: null,
    failureReason: null,
    cashfreeSessionId: null,
    paymentMethod: null,
    paidAmountPaise: 6400,
    cashfreeRefundId: null,
    refundStatus: "NOT_REQUIRED",
    refundedAmount: 0,
    refundableAmount: 0,
    filesDeleted: true,
    filesDeletedAt: new Date(),
    cleanupStatus: "CLEANED",
    cleanupAttempts: 1,
    cleanupError: null,
    lastReconciledAt: null,
    reconciliationNotes: null,
    deletedAt: null,
    isDemo: true,
    createdAt: new Date(Date.now() - 1000 * 3600 * 48),
    updatedAt: new Date(Date.now() - 1000 * 3600 * 48),
  };

  memoryOrders.set(demoOrder.orderId, demoOrder);
  memoryOrders.set(expiredOrder.orderId, expiredOrder);

  memoryDevices.set("PB-K01", {
    id: "PB-K01",
    name: "PrintBar Kiosk 01",
    location: "Central Library · Ground floor",
    secretHash: "demo", secretSalt: null, pairedAt: null, revokedAt: null, // devices cols added by kiosk stream
    isActive: true,
    lastHeartbeat: new Date(),
    kyoceraReady: true,
    canonReady: true,
    paperReady: true,
    kyoceraPaper: 250,
    canonPaper: 250,
    maintenanceMode: false,
    createdAt: new Date(),
    updatedAt: new Date(),
  });

  memoryDevices.set("PB-K02", {
    id: "PB-K02",
    name: "PrintBar Kiosk 02",
    location: "Engineering Block · Lobby",
    secretHash: "demo", secretSalt: null, pairedAt: null, revokedAt: null, // devices cols added by kiosk stream
    isActive: true,
    lastHeartbeat: new Date(),
    kyoceraReady: true,
    canonReady: true,
    paperReady: true,
    kyoceraPaper: 250,
    canonPaper: 250,
    maintenanceMode: false,
    createdAt: new Date(),
    updatedAt: new Date(),
  });

  memoryDevices.set("PB-K03", {
    id: "PB-K03",
    name: "PrintBar Kiosk 03",
    location: "Student Centre · Level 1",
    secretHash: "demo", secretSalt: null, pairedAt: null, revokedAt: null, // devices cols added by kiosk stream
    isActive: true,
    lastHeartbeat: new Date(),
    kyoceraReady: true,
    canonReady: true,
    paperReady: true,
    kyoceraPaper: 250,
    canonPaper: 250,
    maintenanceMode: false,
    createdAt: new Date(),
    updatedAt: new Date(),
  });
}

initMemoryStore();

// ─── PIN management ───────────────────────────────────────────────────────────

/** Generate a 4-digit PIN not currently in use by any active order */
export async function generatePin(exclude?: Iterable<string>): Promise<string> {
  // `exclude` lets a caller that lost an insert race on the active-PIN unique
  // index avoid drawing the same PIN again (e.g. an expired-but-unswept order
  // still holds it in the index although generatePin ignores expired rows).
  const usedPins = new Set<string>(exclude ?? []);

  try {
    const activeOrders = await db
      .select({ pin: orders.pin })
      .from(orders)
      .where(
        and(
          inArray(orders.status, ["paid", "pin_accepted", "queued", "claimed", "processing", "printing", "fallback_pending", "fallback_printing", "failed"]),
          gt(orders.expiresAt, new Date()),
        ),
      );
    activeOrders.forEach((a) => {
      if (a.pin) usedPins.add(a.pin);
    });
  } catch {
    // Check in-memory store
    memoryOrders.forEach((o) => {
      if (o.pin && o.expiresAt && o.expiresAt.getTime() > Date.now()) {
        usedPins.add(o.pin);
      }
    });
  }

  for (let i = 0; i < 500; i++) {
    const n = (randomBytes(2).readUInt16BE(0) % 9000) + 1000;
    const pin = String(n);
    if (!usedPins.has(pin)) return pin;
  }
  throw new Error("No PIN available — too many active orders");
}

// ─── Order state machine ──────────────────────────────────────────────────────

const ALLOWED_TRANSITIONS: Record<string, string[]> = {
  created:           ["pending_payment", "cancelled"],
  pending_payment:   ["payment_pending", "payment_failed", "paid", "cancelled"],
  payment_pending:   ["paid", "payment_failed"],
  payment_failed:    ["pending_payment"],
  paid:              ["pin_accepted", "cancelled", "refund_pending"],
  pin_accepted:      ["queued", "cancelled"],
  queued:            ["claimed"],
  claimed:           ["processing", "failed"],
  processing:        ["printing", "failed"],
  printing:          ["completed", "fallback_pending", "failed"],
  fallback_pending:  ["fallback_printing", "failed"],
  fallback_printing: ["completed", "failed"],
  completed:         [],
  failed:            ["refund_pending"],
  cancelled:         ["refund_pending"],
  refund_pending:    ["refunded"],
  refunded:          [],
};

export function isValidTransition(from: string, to: string): boolean {
  return ALLOWED_TRANSITIONS[from]?.includes(to) ?? false;
}

// ─── Seed & Reset ─────────────────────────────────────────────────────────────

let seeded = false;

export async function ensureSeed() {
  if (seeded) return;
  // Never seed demo devices or the demo order (known PIN) into production,
  // and never load the in-memory demo store there either.
  if (isProduction()) {
    seeded = true;
    return;
  }
  initMemoryStore();

  try {
    await db
      .insert(devices)
      .values([
        {
          id: "PB-K01",
          name: "PrintBar Kiosk 01",
          location: "Central Library · Ground floor",
          secretHash: "demo",
          kyoceraReady: true,
          canonReady: true,
        },
        {
          id: "PB-K02",
          name: "PrintBar Kiosk 02",
          location: "Engineering Block · Lobby",
          secretHash: "demo",
          kyoceraReady: true,
          canonReady: true,
        },
        {
          id: "PB-K03",
          name: "PrintBar Kiosk 03",
          location: "Student Centre · Level 1",
          secretHash: "demo",
          kyoceraReady: true,
          canonReady: true,
        },
      ])
      .onConflictDoNothing();

    await db
      .insert(orders)
      .values({
        orderId: "PB-2026-00142",
        token: "demo",
        pin: "4827",
        status: "paid",
        docs: [DEMO_DOC],
        pagesPerCopy: 30,
        copies: 1,
        colorMode: "bw",
        paperSize: "A4",
        sides: "single",
        orientation: "portrait",
        amount: 60,
        rateApplied: 2,
        pagesToPrint: 30,
        isDemo: true,
        paidAt: new Date(),
        expiresAt: new Date(Date.now() + 1000 * 3600 * 24 * 365),
      })
      .onConflictDoNothing();

    seeded = true;
  } catch {
    /* If DB is not yet connected, memory store serves the demo */
    seeded = true;
  }
}

export async function resetDemo() {
  await ensureSeed();
  try {
    await db
      .update(orders)
      .set({
        status: "paid",
        pin: "4827",
        pagesPrinted: 0,
        printBaseline: 0,
        printStartedAt: null,
        failureReason: null,
        filesDeleted: false,
        completedAt: null,
        paidAt: new Date(),
        expiresAt: new Date(Date.now() + 1000 * 3600 * 24 * 365),
      })
      .where(eq(orders.orderId, "PB-2026-00142"));

    await db
      .update(devices)
      .set({ kyoceraReady: true, canonReady: true, maintenanceMode: false, updatedAt: new Date() })
      .where(eq(devices.id, "PB-K01"));
  } catch {
    const o = memoryOrders.get("PB-2026-00142");
    if (o) {
      o.status = "paid";
      o.pin = "4827";
      o.pagesPrinted = 0;
      o.printBaseline = 0;
      o.printStartedAt = null;
      o.failureReason = null;
      o.filesDeleted = false;
      o.completedAt = null;
      o.paidAt = new Date();
      o.expiresAt = new Date(Date.now() + 1000 * 3600 * 24 * 365);
    }
    const d = memoryDevices.get("PB-K01");
    if (d) {
      d.kyoceraReady = true;
      d.canonReady = true;
      d.maintenanceMode = false;
      d.updatedAt = new Date();
    }
  }
}

let demoStateOverride: string | null = null;

export function setDemoStateOverride(state: string | null) {
  demoStateOverride = state;
}

export async function getKioskState(id = "PB-K01"): Promise<string> {
  if (demoStateOverride) return demoStateOverride;
  const status = await getDevicePrinterStatus(id);
  if (status.maintenanceMode) return "offline";
  if (!status.kyoceraReady && !status.canonReady) return "offline";
  return "ready";
}

export function signPayment(orderId: string, paymentId: string) {
  const { createHmac } = require("crypto");
  const secret = resolveCashfreeConfig(process.env).clientSecret || "printbar-test-secret";
  return createHmac("sha256", secret).update(`${orderId}|${paymentId}`).digest("hex");
}

/** Demo simulation: advances the simulated printer if isDemo is true */
export async function advance(o: OrderRow): Promise<OrderRow> {
  if (!o.isDemo || o.status !== "printing" || !o.printStartedAt) return o;
  const elapsed = Date.now() - new Date(o.printStartedAt).getTime();
  const printed = Math.min(o.pagesToPrint, o.printBaseline + Math.floor(elapsed / 600));
  const state = await getKioskState();

  if (printed >= o.pagesToPrint) {
    try {
      const [u] = await db
        .update(orders)
        .set({ status: "completed", pagesPrinted: o.pagesToPrint, filesDeleted: true, completedAt: new Date(), pin: null })
        .where(eq(orders.id, o.id))
        .returning();
      if (u) return u;
    } catch {
      o.status = "completed";
      o.pagesPrinted = o.pagesToPrint;
      o.filesDeleted = true;
      o.completedAt = new Date();
      o.pin = null;
      memoryOrders.set(o.orderId, o);
      return o;
    }
  }

  if (state !== "ready") {
    try {
      const [u] = await db
        .update(orders)
        .set({ status: "failed", pagesPrinted: printed, failureReason: state })
        .where(eq(orders.id, o.id))
        .returning();
      if (u) return u;
    } catch {
      o.status = "failed";
      o.pagesPrinted = printed;
      o.failureReason = state;
      memoryOrders.set(o.orderId, o);
      return o;
    }
  }

  if (printed !== o.pagesPrinted) {
    try {
      const [u] = await db.update(orders).set({ pagesPrinted: printed }).where(eq(orders.id, o.id)).returning();
      if (u) return u;
    } catch {
      o.pagesPrinted = printed;
      memoryOrders.set(o.orderId, o);
      return o;
    }
  }

  return o;
}

// ─── Order Queries & Mutations (DB + In-Memory Fallback) ───────────────────────

export async function createOrderRecord(data: {
  token: string;
  docs: OrderDoc[];
  pagesPerCopy: number;
  copies: number;
  colorMode: "bw" | "color";
  paperSize: string;
  sides: "single" | "double";
  orientation: "portrait" | "landscape";
  pagesPerSheet?: number;
  physicalSheets?: number;
  billingBasis?: "sheet" | "page" | "per_sheet" | "per_side";
  amount: number;
  amountPaise?: number;
  rateApplied: number;
  pagesToPrint: number;
  pricingSnapshot?: Record<string, unknown> | null;
  isDemo?: boolean;
}): Promise<OrderRow> {
  const isDemo = data.isDemo ?? false;
  const pagesPerSheet = data.pagesPerSheet ?? 1;
  const physicalSheets = data.physicalSheets ?? Math.ceil(data.pagesToPrint / pagesPerSheet);
  const billingBasis = data.billingBasis ?? "sheet";
  const amountPaise = data.amountPaise ?? Math.round(data.amount * 100);

  try {
    const tmpId = `TMP-${randomBytes(6).toString("hex")}`;
    const [inserted] = await db
      .insert(orders)
      .values({
        orderId: tmpId,
        token: data.token,
        status: "created",
        docs: data.docs,
        pagesPerCopy: data.pagesPerCopy,
        copies: data.copies,
        colorMode: data.colorMode,
        paperSize: data.paperSize,
        sides: data.sides,
        orientation: data.orientation,
        pagesPerSheet,
        physicalSheets,
        billingBasis,
        amount: data.amount,
        amountPaise,
        rateApplied: data.rateApplied,
        pagesToPrint: data.pagesToPrint,
        pricingSnapshot: data.pricingSnapshot ?? null,
        isDemo,
      })
      .returning();

    const orderId = newOrderRef(inserted.id);
    const [finalRow] = await db
      .update(orders)
      .set({ orderId, updatedAt: new Date() })
      .where(eq(orders.id, inserted.id))
      .returning();

    const result = finalRow ?? { ...inserted, orderId };
    await syncOrderToPrintJob(result);
    return result;
  } catch (err) {
    if (process.env.NODE_ENV === "production" && !isDemo) {
      console.error("[orders] Database failure creating production order:", err);
      throw new Error(`Database unavailable for order creation: ${(err as Error).message}`);
    }

    console.warn("[orders] Database insert unavailable, using resilient fallback store:", (err as Error).message);
    const memId = nextMemoryId++;
    const orderId = newOrderRef(memId);
    const row: OrderRow = {
      id: memId,
      orderId,
      token: data.token,
      status: "created",
      docs: data.docs,
      pagesPerCopy: data.pagesPerCopy,
      copies: data.copies,
      colorMode: data.colorMode,
      paperSize: data.paperSize,
      sides: data.sides,
      orientation: data.orientation,
      pagesPerSheet,
      physicalSheets,
      billingBasis,
      amount: data.amount,
      amountPaise,
      rateApplied: data.rateApplied,
      pagesToPrint: data.pagesToPrint,
      pricingSnapshot: data.pricingSnapshot ?? null,
      cashfreeOrderId: null,
      cashfreePaymentId: null,
      paidAt: null,
      pin: null,
      pinHash: null,
      pinAttempts: 0,
      pinLockedUntil: null,
      expiresAt: new Date(Date.now() + 24 * 3600 * 1000),
      deviceId: "PB-K01",
      printerUsed: data.colorMode === "color" ? "canon_gx6170" : "kyocera_pa3500x",
      fallbackPrinter: null,
      cupsJobId: null,
      fallbackCupsJobId: null,
      printStartedAt: null,
      printClaimedAt: null,
      pagesPrinted: 0,
      sheetsPrinted: 0,
      sheetsAttempted: 0,
      sheetsConfirmed: 0,
      printBaseline: 0,
      fallbackAt: null,
      completedAt: null,
      failureReason: null,
      cashfreeSessionId: null,
      paymentMethod: null,
      paidAmountPaise: null,
      cashfreeRefundId: null,
      refundStatus: "NOT_REQUIRED",
      refundedAmount: 0,
      refundableAmount: 0,
      filesDeleted: false,
      filesDeletedAt: null,
      cleanupStatus: "PENDING",
      cleanupAttempts: 0,
      cleanupError: null,
      lastReconciledAt: null,
      reconciliationNotes: null,
      deletedAt: null,
      isDemo: true, // Always allow demo printing for local fallback
      createdAt: new Date(),
      updatedAt: new Date(),
    };
    memoryOrders.set(orderId, row);
    return row;
  }
}

export async function findByOrderId(orderId: string): Promise<OrderRow | null> {
  await ensureSeed();

  try {
    const [o] = await db.select().from(orders).where(eq(orders.orderId, orderId));
    if (o) return o.isDemo ? advance(o) : o;
  } catch (err) {
    if (process.env.NODE_ENV === "production") {
      console.error("[orders] Database error in findByOrderId:", err);
      throw err;
    }
  }

  const mem = memoryOrders.get(orderId);
  if (mem) return advance(mem);
  return null;
}

export async function findByToken(orderId: string, token: string): Promise<OrderRow | null> {
  await ensureSeed();

  try {
    const [o] = await db
      .select()
      .from(orders)
      .where(and(eq(orders.orderId, orderId), eq(orders.token, token)));
    if (o) return o.isDemo ? advance(o) : o;
  } catch (err) {
    if (process.env.NODE_ENV === "production") {
      console.error("[orders] Database error in findByToken:", err);
      throw err;
    }
  }

  const mem = memoryOrders.get(orderId);
  if (mem && (mem.token === token || mem.isDemo)) return advance(mem);
  return null;
}

export async function updateOrderPaymentState(params: {
  orderId: string;
  cashfreeOrderId: string;
  status?: typeof orders.$inferSelect["status"];
}): Promise<OrderRow | null> {
  const status = params.status ?? "pending_payment";

  try {
    const [u] = await db
      .update(orders)
      .set({
        cashfreeOrderId: params.cashfreeOrderId,
        status,
        updatedAt: new Date(),
      })
      .where(eq(orders.orderId, params.orderId))
      .returning();
    if (u) {
      await syncOrderToPrintJob(u);
      return u;
    }
  } catch (err) {
    if (process.env.NODE_ENV === "production") {
      console.error("[orders] Database error in updateOrderPaymentState:", err);
      throw err;
    }
  }

  const mem = memoryOrders.get(params.orderId);
  if (mem) {
    mem.cashfreeOrderId = params.cashfreeOrderId;
    mem.status = status;
    mem.updatedAt = new Date();
    return mem;
  }
  return null;
}

export async function markOrderPaid(params: {
  orderId: string;
  paymentId: string;
  pin: string;
  paymentMethod?: string;
}): Promise<OrderRow> {
  const now = new Date();
  const expiresAt = expiryFromNow();
  const pinHash = hashPin(params.pin);

  try {
    const [u] = await db
      .update(orders)
      .set({
        status: "paid",
        pin: params.pin,
        pinHash,
        pinAttempts: 0,
        pinLockedUntil: null,
        cashfreePaymentId: params.paymentId,
        paymentMethod: params.paymentMethod ?? "upi",
        paidAt: now,
        expiresAt,
        updatedAt: now,
      })
      // Atomic guard: only an unpaid order can become paid. Webhook, verify,
      // order polling and reconciliation all call this concurrently; without the
      // guard each call issued a new PIN, and finished/refunded orders were reset
      // to `paid` (reprint after refund).
      .where(and(eq(orders.orderId, params.orderId), inArray(orders.status, [...PAYABLE_STATUSES])))
      .returning();
    if (u) {
      await syncOrderToPrintJob(u);
      return u;
    }
    // Already paid (or further along): idempotent no-op, keep the existing PIN.
    const [current] = await db.select().from(orders).where(eq(orders.orderId, params.orderId));
    if (current) return current;
  } catch (err) {
    if (process.env.NODE_ENV === "production") {
      console.error("[orders] Database error in markOrderPaid:", err);
      throw err;
    }
  }

  const mem = memoryOrders.get(params.orderId);
  if (mem && !canMarkPaid(mem.status)) return mem;
  if (mem) {
    mem.status = "paid";
    mem.pin = params.pin;
    mem.pinHash = pinHash;
    mem.pinAttempts = 0;
    mem.pinLockedUntil = null;
    mem.cashfreePaymentId = params.paymentId;
    mem.paidAt = now;
    mem.expiresAt = expiresAt;
    mem.updatedAt = now;
    return mem;
  }

  throw new Error("Order not found to mark as paid");
}

export type SettleResult = { order: OrderRow; transitioned: boolean };

/**
 * Single settlement path for a payment that has ALREADY been confirmed and
 * amount-checked by the caller (webhook / verify / poll / reconciliation).
 *
 * - One atomic UPDATE guarded by PAYABLE_STATUSES: only one concurrent caller
 *   transitions the order and issues a PIN; everyone else gets
 *   `transitioned: false` and the existing row (no second PIN, no reset of
 *   completed/refunded/failed orders).
 * - The payment_transactions row is written in the same transaction and only by
 *   the caller that transitioned, so duplicates cannot create extra rows.
 * - If two orders race for the same PIN, the active-PIN unique index
 *   (drizzle/manual/payments-001-active-pin-unique.sql) rejects one insert and
 *   we retry with a fresh PIN. Without that index the race is still possible
 *   (generatePin only checks, it does not reserve).
 */
export async function settleConfirmedPayment(params: {
  orderId: string;
  paymentId: string;
  paymentMethod?: string;
  amountPaise: number;
  source: "webhook" | "verify" | "poll" | "reconciliation" | "simulation";
  webhookPayload?: Record<string, unknown>;
}): Promise<SettleResult> {
  const tried = new Set<string>();
  for (let attempt = 0; attempt < 6; attempt++) {
    const pin = await generatePin(tried);
    try {
      return await settleOnce(params, pin);
    } catch (err) {
      if (isActivePinUniqueViolation(err)) {
        tried.add(pin);
        continue;
      }
      throw err;
    }
  }
  throw new Error("Could not allocate a unique PIN after 6 attempts");
}

async function settleOnce(
  params: Parameters<typeof settleConfirmedPayment>[0],
  pin: string,
): Promise<SettleResult> {
  const now = new Date();
  const expiresAt = expiryFromNow();
  const pinHash = hashPin(pin);

  try {
    const out = await db.transaction(async (tx) => {
      const [u] = await tx
        .update(orders)
        .set({
          status: "paid",
          pin,
          pinHash,
          pinAttempts: 0,
          pinLockedUntil: null,
          cashfreePaymentId: params.paymentId,
          paymentMethod: params.paymentMethod ?? "upi",
          paidAmountPaise: params.amountPaise,
          paidAt: now,
          expiresAt,
          updatedAt: now,
        })
        .where(and(eq(orders.orderId, params.orderId), inArray(orders.status, [...PAYABLE_STATUSES])))
        .returning();
      if (!u) {
        const [current] = await tx.select().from(orders).where(eq(orders.orderId, params.orderId));
        return { order: current ?? null, transitioned: false };
      }
      await tx
        .insert(paymentTransactions)
        .values({
          orderId: u.orderId,
          cashfreeOrderId: u.cashfreeOrderId ?? "",
          cashfreePaymentId: params.paymentId,
          status: "success",
          amount: u.amount,
          amountPaise: params.amountPaise,
          currency: "INR",
          paymentMethod: params.paymentMethod ?? "upi",
          signatureVerified: params.source === "webhook",
          webhookReceivedAt: params.source === "webhook" ? now : null,
          webhookPayload: params.webhookPayload ?? { source: params.source },
          processedAt: now,
        })
        .onConflictDoNothing();
      return { order: u, transitioned: true };
    });
    if (out.order) {
      if (out.transitioned) await syncOrderToPrintJob(out.order);
      return { order: out.order, transitioned: out.transitioned };
    }
  } catch (err) {
    if (isActivePinUniqueViolation(err)) throw err;
    if (process.env.NODE_ENV === "production") {
      console.error("[orders] Database error in settleConfirmedPayment:", err);
      throw err;
    }
  }

  // Non-production in-memory fallback only.
  const mem = memoryOrders.get(params.orderId);
  if (!mem) throw new Error("Order not found to mark as paid");
  const transitioned = canMarkPaid(mem.status);
  const order = await markOrderPaid({ orderId: params.orderId, paymentId: params.paymentId, pin, paymentMethod: params.paymentMethod });
  return { order, transitioned };
}

/**
 * Records a failed/expired payment: only pending_payment / payment_pending orders
 * move to payment_failed (never paid or later). `payment_failed` stays payable,
 * so a later confirmed success on the same Cashfree order can still settle.
 * Returns true if the order transitioned.
 */
export async function markPaymentFailed(params: {
  orderId: string;
  cfPaymentId?: string;
  paymentStatus: string;
}): Promise<boolean> {
  const now = new Date();
  const row = await db.transaction(async (tx) => {
    const [u] = await tx
      .update(orders)
      .set({ status: "payment_failed", updatedAt: now })
      .where(and(eq(orders.orderId, params.orderId), inArray(orders.status, ["pending_payment", "payment_pending"])))
      .returning();
    if (u && params.cfPaymentId) {
      await tx
        .insert(paymentTransactions)
        .values({
          orderId: u.orderId,
          cashfreeOrderId: u.cashfreeOrderId ?? "",
          cashfreePaymentId: params.cfPaymentId,
          status: "failed",
          amount: u.amount,
          amountPaise: u.amountPaise,
          currency: "INR",
          webhookReceivedAt: now,
          webhookPayload: { paymentStatus: params.paymentStatus },
        })
        .onConflictDoNothing();
    }
    return u ?? null;
  });
  if (row) await syncOrderToPrintJob(row);
  return Boolean(row);
}

export async function findOrderByPin(pin: string): Promise<OrderRow | null> {
  await ensureSeed();
  const hashed = hashPin(pin);

  try {
    const [o] = await db
      .select()
      .from(orders)
      .where(
        and(
          or(eq(orders.pin, pin), eq(orders.pinHash, hashed)),
          eq(orders.status, "paid"),
          // A demo order (PIN 4827) was seeded into production by earlier builds.
          isProduction() ? eq(orders.isDemo, false) : undefined,
        ),
      )
      .orderBy(desc(orders.id));
    if (o) return o;
    if (isProduction()) return null;
  } catch (err) {
    if (process.env.NODE_ENV === "production") {
      console.error("[orders] Database error in findOrderByPin:", err);
      throw err;
    }
  }

  for (const o of memoryOrders.values()) {
    if (
      (o.pin === pin || o.pinHash === hashed) &&
      o.status === "paid"
    ) {
      return o;
    }
}
  return null;
}

export async function recordFailedPinAttempt(orderId: string): Promise<{ locked: boolean; lockedUntil?: Date }> {
  try {
    const [order] = await db.select().from(orders).where(eq(orders.orderId, orderId));
    if (!order) return { locked: false };

    const newAttempts = (order.pinAttempts ?? 0) + 1;
    let lockedUntil: Date | null = null;
    if (newAttempts >= 5) {
      lockedUntil = new Date(Date.now() + 15 * 60 * 1000); // 15-minute lock
    }

    await db
      .update(orders)
      .set({
        pinAttempts: newAttempts,
        pinLockedUntil: lockedUntil,
        updatedAt: new Date(),
      })
      .where(eq(orders.orderId, orderId));

    return { locked: !!lockedUntil, lockedUntil: lockedUntil ?? undefined };
  } catch {
    return { locked: false };
  }
}

export async function updateOrderStatus(orderId: string, status: typeof orders.$inferSelect["status"]): Promise<OrderRow | null> {
  try {
    const [u] = await db
      .update(orders)
      .set({ status, updatedAt: new Date() })
      .where(eq(orders.orderId, orderId))
      .returning();
    if (u) {
      await syncOrderToPrintJob(u);
      return u;
    }
  } catch (err) {
    if (process.env.NODE_ENV === "production") {
      console.error("[orders] Database error in updateOrderStatus:", err);
      throw err;
    }
  }

  const mem = memoryOrders.get(orderId);
  if (mem) {
    mem.status = status;
    mem.updatedAt = new Date();
    return mem;
  }
  return null;
}

export async function listRecentOrders(limit = 50): Promise<OrderRow[]> {
  await ensureSeed();

  try {
    const list = await db.select().from(orders).orderBy(desc(orders.id)).limit(limit);
    if (list.length > 0) return list;
  } catch (err) {
    if (process.env.NODE_ENV === "production") {
      console.error("[orders] Database error in listRecentOrders:", err);
      throw err;
    }
  }

  return Array.from(memoryOrders.values())
    .sort((a, b) => b.id - a.id)
    .slice(0, limit);
}

// ─── Public order shape ───────────────────────────────────────────────────────

function currentDocument(o: OrderRow): string | null {
  const activeStatuses = ["printing", "fallback_printing", "failed", "fallback_pending"];
  if (!activeStatuses.includes(o.status)) return null;
  let pos = o.pagesPrinted % Math.max(1, o.pagesPerCopy);
  for (const d of (o.docs as OrderDoc[])) {
    if (pos < d.selected) return d.name;
    pos -= d.selected;
  }
  return (o.docs as OrderDoc[])[o.docs.length - 1]?.name ?? null;
}

export function toPublic(o: OrderRow, withPin: boolean) {
  const docs = (o.docs as OrderDoc[]) || [];
  const showPin = withPin && (o.status === "paid" || o.status === "pin_accepted");
  const progress = o.pagesToPrint ? Math.round((o.pagesPrinted / o.pagesToPrint) * 100) : 0;

  return {
    orderId:          o.orderId,
    status:           o.status,
    docs:             docs.map((d) => ({
      name:     d.name,
      pages:    d.pages,
      selected: d.selected,
      range:    d.range,
      size:     d.size,
    })),
    pagesPerCopy:     o.pagesPerCopy,
    copies:           o.copies,
    colorMode:        o.colorMode as "bw" | "color",
    paperSize:        o.paperSize,
    sides:            o.sides as "single" | "double",
    orientation:      o.orientation,
    pagesPerSheet:    o.pagesPerSheet ?? 1,
    physicalSheets:   o.physicalSheets ?? Math.ceil(o.pagesToPrint / (o.pagesPerSheet ?? 1)),
    billingBasis:     o.billingBasis ?? "sheet",
    amount:           o.amount,
    amountPaise:      o.amountPaise ?? Math.round(o.amount * 100),
    totalPages:       o.pagesToPrint,
    pagesPrinted:     o.pagesPrinted,
    sheetsPrinted:    o.sheetsPrinted ?? 0,
    pagesRemaining:   Math.max(0, o.pagesToPrint - o.pagesPrinted),
    progress,
    currentDocument:  currentDocument(o),
    failureReason:    o.failureReason,
    refundStatus:     o.refundStatus ?? "NOT_REQUIRED",
    refundedAmount:   o.refundedAmount ?? 0,
    refundableAmount: o.refundableAmount ?? 0,
    cleanupStatus:    o.cleanupStatus ?? "PENDING",
    filesDeleted:     o.filesDeleted,
    pin:              showPin ? o.pin : null,
    paidAt:           o.paidAt,
    expiresAt:        o.expiresAt,
    completedAt:      o.completedAt,
  };
}

export type PublicOrder = ReturnType<typeof toPublic>;

// ─── Device / kiosk state ─────────────────────────────────────────────────────

export async function getDevicePrinterStatus(deviceId: string) {
  try {
    const [d] = await db.select().from(devices).where(eq(devices.id, deviceId));
    if (d) {
      return {
        kyoceraReady:    d.kyoceraReady ?? false,
        canonReady:      d.canonReady ?? false,
        maintenanceMode: d.maintenanceMode,
        lastHeartbeat:   d.lastHeartbeat,
      };
    }
  } catch {
    /* fallback to memory */
  }

  const mem = memoryDevices.get(deviceId);
  if (mem) {
    return {
      kyoceraReady:    mem.kyoceraReady ?? true,
      canonReady:      mem.canonReady ?? true,
      maintenanceMode: mem.maintenanceMode,
      lastHeartbeat:   mem.lastHeartbeat,
    };
  }

  return {
    kyoceraReady:    true,
    canonReady:      true,
    maintenanceMode: false,
    lastHeartbeat:   new Date(),
  };
}

export async function setDeviceMaintenance(deviceId: string, maintenanceMode: boolean) {
  try {
    await db
      .update(devices)
      .set({ maintenanceMode, updatedAt: new Date() })
      .where(eq(devices.id, deviceId));
  } catch {
    const mem = memoryDevices.get(deviceId);
    if (mem) {
      mem.maintenanceMode = maintenanceMode;
      mem.updatedAt = new Date();
    }
  }
}

// ─── Audit logging ────────────────────────────────────────────────────────────

export async function logAuditEvent(params: {
  eventType: typeof auditEvents.$inferInsert["eventType"];
  orderId?: string;
  deviceId?: string;
  actorId?: string;
  details?: Record<string, unknown>;
  ipAddress?: string;
}) {
  try {
    await db.insert(auditEvents).values({
      eventType:  params.eventType,
      orderId:    params.orderId,
      deviceId:   params.deviceId,
      actorId:    params.actorId,
      details:    params.details,
      ipAddress:  params.ipAddress,
    });
  } catch {
    // Fail silently in memory fallback mode
  }
}


/**
 * Failed PIN lookups across ALL clients in the last `windowMs`.
 * Stored in audit_events, so it survives restarts and cannot be dodged by
 * spoofing X-Forwarded-For. Throws on DB error so callers fail closed.
 */
export async function countRecentPinFailures(windowMs: number): Promise<number> {
  const since = new Date(Date.now() - windowMs);
  const [row] = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(auditEvents)
    .where(
      and(
        eq(auditEvents.eventType, "pin_verified"),
        gt(auditEvents.createdAt, since),
        sql`${auditEvents.details}->>'outcome' = 'failed_not_found'`,
      ),
    );
  return row?.n ?? 0;
}
