/**
 * GET  /api/device/jobs   — List jobs available for this device to claim. `?wait=20` holds the answer for up to that
 *                          many seconds until there is one, so the kiosk hears of a PIN at once.
 * POST /api/device/jobs   — Atomically claim a specific job
 */
import "server-only";
import { and, eq, lte, or, isNull } from "drizzle-orm";
import { randomBytes } from "crypto";
import { db } from "@/db";
import { orders, devicePrintJobs } from "@/db/schema";
import { authenticateDevice } from "@/lib/server/device-auth";
import { logAuditEvent, syncOrderToPrintJob, transitionOrder } from "@/lib/server/orders";
import { MAX_WAIT_S, waitForJobs } from "@/lib/server/job-signal";
import { sheetsForPages } from "@/lib/server/order-state";

export const dynamic = "force-dynamic";

// ─── GET: List claimable jobs ──────────────────────────────────────────────────

export async function GET(req: Request) {
  const auth = await authenticateDevice(req);
  if (!auth.ok) {
    return Response.json({ error: auth.error }, { status: 401 });
  }

  const wait = Number(new URL(req.url).searchParams.get("wait"));
  const waitMs = Number.isFinite(wait) ? Math.min(MAX_WAIT_S, Math.max(0, wait)) * 1000 : 0;

  // `longPoll` tells the agent that this server honours `wait`.
  return Response.json({ jobs: await waitForJobs(() => listJobs(auth.deviceId!), waitMs, req.signal), longPoll: true });
}

/** PIN-verified orders available for this device. */
function listJobs(deviceId: string) {
  return db
    .select({
      orderId:      orders.orderId,
      colorMode:    orders.colorMode,
      pagesToPrint: orders.pagesToPrint,
      copies:       orders.copies,
      paperSize:    orders.paperSize,
      sides:        orders.sides,
      orientation:  orders.orientation,
      docs:         orders.docs,
      createdAt:    orders.createdAt,
    })
    .from(orders)
    .where(
      and(
        eq(orders.status, "pin_accepted"),
        or(isNull(orders.deviceId), eq(orders.deviceId, deviceId)),
        lte(orders.createdAt, new Date()),
      )
    )
    .limit(5); // Don't expose the full queue to the agent
}

// ─── POST: Atomically claim a job ─────────────────────────────────────────────

export async function POST(req: Request) {
  const auth = await authenticateDevice(req);
  if (!auth.ok) {
    return Response.json({ error: auth.error }, { status: 401 });
  }

  const deviceId = auth.deviceId!;
  const { orderId } = (await req.json().catch(() => ({}))) as { orderId?: string };

  if (!orderId) {
    return Response.json({ error: "orderId is required." }, { status: 400 });
  }

  const jobRef = `JOB-${randomBytes(6).toString("hex").toUpperCase()}`;
  const now = new Date();

  let claimResult: {
    claimed: typeof orders.$inferSelect;
    attempts: Array<typeof devicePrintJobs.$inferSelect>;
  } | null = null;

  try {
    claimResult = await db.transaction(async (tx) => {
      // Atomically transition from 'pin_accepted' → 'queued'
      const [cur] = await tx
        .select()
        .from(orders)
        .where(and(eq(orders.orderId, orderId), or(isNull(orders.deviceId), eq(orders.deviceId, deviceId))))
        .for("update");
      if (!cur || cur.status !== "pin_accepted") return null;
      const tr = await transitionOrder(
        { orderId, to: "queued", from: ["pin_accepted"], actor: `device:${deviceId}`, reason: "claimed", set: { deviceId, printClaimedAt: now }, now },
        tx as unknown as Parameters<typeof transitionOrder>[1],
      );
      if (!tr.ok) return null;
      const claimed = tr.order;

      const defaultPrinter = claimed.colorMode === "color" ? "canon_gx6170" : "kyocera_pa3500x";
      const docs = Array.isArray(claimed.docs) && claimed.docs.length > 0 ? claimed.docs : [];
      const copies = Math.max(1, claimed.copies || 1);
      const pagesPerSheet = Math.max(1, claimed.pagesPerSheet || 1);

      const attemptRowsToInsert =
        docs.length > 0
          ? docs.map((doc, idx) => {
              const docPages = Math.max(1, Number(doc.selected ?? doc.pages ?? 1)) * copies;
              return {
                attemptId:       `ATT-${randomBytes(8).toString("hex").toUpperCase()}`,
                orderId,
                attemptNo:       idx + 1,
                docId:           doc.id || `doc_${idx + 1}`,
                jobRef,
                deviceId,
                printerName:     defaultPrinter,
                cupsJobId:       null,
                status:          "queued",
                isFallback:      false,
                pagesAttempted:  docPages,
                sheetsAttempted: Math.max(1, sheetsForPages(docPages, pagesPerSheet, claimed.sides)),
              };
            })
          : [
              {
                attemptId:       `ATT-${randomBytes(8).toString("hex").toUpperCase()}`,
                orderId,
                attemptNo:       1,
                docId:           null,
                jobRef,
                deviceId,
                printerName:     defaultPrinter,
                cupsJobId:       null,
                status:          "queued",
                isFallback:      false,
                pagesAttempted:  Math.max(1, claimed.pagesToPrint || 1),
                sheetsAttempted: Math.max(1, claimed.physicalSheets || 1),
              },
            ];

      const insertedAttempts = await tx
        .insert(devicePrintJobs)
        .values(attemptRowsToInsert)
        .returning();

      return { claimed, attempts: insertedAttempts };
    });
  } catch (dbErr) {
    console.error(`[jobs] Atomic claim transaction failed for ${orderId}:`, (dbErr as Error).message);
    return Response.json(
      { error: "Database unavailable during job claim." },
      { status: 503 }
    );
  }

  if (!claimResult) {
    return Response.json(
      { error: "Order is not available for claiming (already claimed or not found)." },
      { status: 409 }
    );
  }

  const { claimed, attempts } = claimResult;

  await logAuditEvent({
    eventType: "print_started",
    orderId,
    deviceId,
    details: {
      jobRef,
      printerName: claimed.colorMode === "color" ? "canon_gx6170" : "kyocera_pa3500x",
      attempts: attempts.map((a) => ({ attemptId: a.attemptId, attemptNo: a.attemptNo, docId: a.docId })),
    },
  });

  await syncOrderToPrintJob(claimed);

  return Response.json({
    ok:        true,
    orderId:   claimed.orderId,
    jobRef,
    attemptId: attempts[0]?.attemptId ?? null,
    attempts:  attempts.map((a) => ({
      attemptId:      a.attemptId,
      attemptNo:      a.attemptNo,
      docId:          a.docId,
      printerName:    a.printerName,
      pagesAttempted: a.pagesAttempted,
      status:         a.status,
    })),
    docs:      claimed.docs,
    settings: {
      colorMode:     claimed.colorMode,
      copies:        claimed.copies,
      paperSize:     claimed.paperSize,
      sides:         claimed.sides,
      // The served PDF is always upright A4 with landscape already applied (imposition.ts). Passing "landscape" on
      // makes CUPS rotate it a second time and crop it.
      orientation:   "portrait",
      pagesPerSheet: claimed.pagesPerSheet,
    },
    pagesToPrint: claimed.pagesToPrint,
  });
}
