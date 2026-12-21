// Liveness probe: proves the Node process serves requests. Deliberately no DB access,
// so a database outage does not make the platform restart a healthy web process.
export const dynamic = "force-dynamic";

/** Release id for incident/rollback tracking: RELEASE_VERSION, else Railway's commit SHA (short), else "unknown". */
function release(): string {
  const v = process.env.RELEASE_VERSION?.trim() || process.env.RAILWAY_GIT_COMMIT_SHA?.trim();
  return v ? v.slice(0, 40) : "unknown";
}

export function GET() {
  return Response.json(
    { ok: true, status: "live", version: release(), uptimeSeconds: Math.round(process.uptime()) },
    { headers: { "Cache-Control": "no-store" } },
  );
}

export function HEAD() {
  return new Response(null, { status: 200, headers: { "Cache-Control": "no-store" } });
}
