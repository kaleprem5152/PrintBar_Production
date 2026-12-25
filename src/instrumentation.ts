// Runs once when the Next.js server starts (not during `next build`).
// Fails fast in production if required configuration is missing, so a bad deploy never
// becomes healthy on Railway. Warnings are logged as structured JSON.
export async function register() {
  if (process.env.NEXT_RUNTIME !== "nodejs") return;
  if (process.env.NEXT_PHASE === "phase-production-build") return;
  const { enforceEnvAtStartup } = await import("@/lib/env");
  const { log } = await import("@/lib/log");
  const r = enforceEnvAtStartup();
  for (const w of r.warnings) log.warn("env.warning", { message: w });
  if (!r.skipped) log.info("env.validated", { ok: r.ok, warnings: r.warnings.length });

  // In-process fallback for the 30-minute document-deletion sweep (see src/lib/server/cleanup-scheduler.ts).
  // Never lets a scheduler problem stop the server from starting.
  try {
    const { startCleanupScheduler } = await import("@/lib/server/cleanup-scheduler");
    startCleanupScheduler();
  } catch (err) {
    log.error("cleanup.scheduler_start_failed", { err });
  }
  try {
    const { startOfflineWatch } = await import("@/lib/server/offline-watch");
    startOfflineWatch();
  } catch (err) {
    log.error("offline_watch.start_failed", { err });
  }
}
