import { errorResponse, uploadService } from "@/lib/server/upload-service";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";
export const maxDuration = 60;

/** Step 3: server downloads the object once, verifies it, counts pages, records metadata. */
export async function POST(req: Request) {
  const raw = req.headers.get("content-length");
  if (raw && Number(raw) > 4096) return Response.json({ error: "Request too large." }, { status: 413 });
  const body = (await req.json().catch(() => null)) as Record<string, unknown> | null;
  if (!body || typeof body !== "object") return Response.json({ error: "Invalid request." }, { status: 400 });
  try {
    const meta = await uploadService().finalize({ id: body.id, draftToken: body.draftToken });
    return Response.json(meta, { headers: { "Cache-Control": "no-store" } });
  } catch (e) {
    return errorResponse(e);
  }
}
