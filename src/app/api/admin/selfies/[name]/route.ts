import { ApiError, audit, route } from "@/lib/api";
import { parseSelfieName } from "@/lib/server/selfie-core";
import { deleteSelfie, openSelfie } from "@/lib/server/selfie-storage";

export const dynamic = "force-dynamic";

function selfie(name: string) {
  const parsed = parseSelfieName(name);
  if (!parsed) throw new ApiError(404, "Selfie not found");
  return parsed;
}

/** The photo itself; `?download` saves it as a file. */
export const GET = route<{ name: string }>("customers.view", async ({ req, params }) => {
  const { code } = selfie(params.name);
  const photo = await openSelfie(params.name);
  if (!photo) throw new ApiError(404, "Selfie not found");
  const headers: Record<string, string> = { "Content-Type": "image/jpeg", "Cache-Control": "private, max-age=3600" };
  if (req.nextUrl.searchParams.has("download")) headers["Content-Disposition"] = `attachment; filename="printbar-selfie-${code}.jpg"`;
  return new Response(photo, { headers });
});

export const DELETE = route<{ name: string }>("settings.manage", async (c) => {
  const { code } = selfie(c.params.name);
  await deleteSelfie(c.params.name);
  await audit(c, "selfie.delete", "selfie", code);
});
