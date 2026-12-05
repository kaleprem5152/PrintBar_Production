// Readiness probe: pings the database with a hard 2 s deadline. 503 when unreachable.
// Body never contains connection details, error messages or secrets.
import { sql } from "drizzle-orm";
import { db } from "@/db";
import { log } from "@/lib/log";
import { assertEnvOnce } from "@/lib/env";

export const dynamic = "force-dynamic";

const DB_PING_TIMEOUT_MS = 2000;
const NO_STORE = { "Cache-Control": "no-store" };

export async function GET() {
  const started = Date.now();
  const env = assertEnvOnce();
  if (!env.ok) {
    log.error("ready.env_invalid", { missing: env.missing });
    return Response.json({ ok: false, status: "not_ready", checks: { env: "invalid", db: "skipped" } }, { status: 503, headers: NO_STORE });
  }

  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      db.execute(sql`select 1`),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error("db_ping_timeout")), DB_PING_TIMEOUT_MS);
      }),
    ]);
    return Response.json({ ok: true, status: "ready", checks: { env: "ok", db: "ok" }, latencyMs: Date.now() - started }, { headers: NO_STORE });
  } catch (err) {
    log.error("ready.db_unreachable", { err, latencyMs: Date.now() - started });
    return Response.json({ ok: false, status: "not_ready", checks: { env: "ok", db: "unreachable" } }, { status: 503, headers: NO_STORE });
  } finally {
    if (timer) clearTimeout(timer);
  }
}
