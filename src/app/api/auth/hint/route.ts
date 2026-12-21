export const dynamic = "force-dynamic";

/** Credentials are never revealed over the API. Kept so older clients get a harmless answer. */
export async function GET() {
  return Response.json({ show: false });
}
