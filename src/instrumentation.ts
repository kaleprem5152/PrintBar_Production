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
}
