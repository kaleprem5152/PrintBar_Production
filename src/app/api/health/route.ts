// Liveness probe: proves the Node process serves requests. Deliberately no DB access,
// so a database outage does not make the platform restart a healthy web process.
export const dynamic = "force-dynamic";

export function GET() {
  return Response.json({ ok: true, status: "live", uptimeSeconds: Math.round(process.uptime()) }, { headers: { "Cache-Control": "no-store" } });
}

export function HEAD() {
  return new Response(null, { status: 200, headers: { "Cache-Control": "no-store" } });
}
