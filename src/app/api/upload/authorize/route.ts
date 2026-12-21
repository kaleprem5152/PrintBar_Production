import { clientKey, errorResponse, uploadService } from "@/lib/server/upload-service";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/** Step 1: validate the request and hand back a short-lived signed Supabase upload URL. */
export async function POST(req: Request) {
  const raw = req.headers.get("content-length");
  if (raw && Number(raw) > 4096) return Response.json({ error: "Request too large." }, { status: 413 });
  const body = (await req.json().catch(() => null)) as Record<string, unknown> | null;
  if (!body || typeof body !== "object") return Response.json({ error: "Invalid request." }, { status: 400 });
  try {
    const out = await uploadService().authorize({
      filename: body.filename,
      size: body.size,
      type: body.type,
      draftToken: body.draftToken,
      clientKey: clientKey(req),
    });
    return Response.json(out, { headers: { "Cache-Control": "no-store" } });
  } catch (e) {
    return errorResponse(e);
  }
}
