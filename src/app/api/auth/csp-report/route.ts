export const dynamic = "force-dynamic";

// Best-effort, per-instance cap so a hostile client cannot flood the logs.
let windowStart = 0;
let seen = 0;

/** Receives Content-Security-Policy-Report-Only violation reports. Logs a trimmed line; never stores or echoes the body. */
export async function POST(req: Request) {
  const now = Date.now();
  if (now - windowStart > 60_000) {
    windowStart = now;
    seen = 0;
  }
  if (seen++ < 30) {
    const text = (await req.text().catch(() => "")).slice(0, 2000);
    try {
      const j = JSON.parse(text);
      const r = j["csp-report"] ?? j[0]?.body ?? j;
      console.warn("[csp]", JSON.stringify({ doc: r["document-uri"] ?? r.documentURL, directive: r["violated-directive"] ?? r.effectiveDirective, blocked: r["blocked-uri"] ?? r.blockedURL }).slice(0, 400));
    } catch {
      console.warn("[csp] unparseable report");
    }
  }
  return new Response(null, { status: 204 });
}
