import { errorResponse, uploadService } from "@/lib/server/upload-service";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/** Deletes one of the caller's own uploads. Needs the draft token (x-upload-draft header). */
export async function DELETE(req: Request, ctx: { params: Promise<{ id: string }> }) {
  const { id } = await ctx.params;
  try {
    return Response.json(await uploadService().remove({ id, draftToken: req.headers.get("x-upload-draft") }));
  } catch (e) {
    return errorResponse(e);
  }
}
