export const dynamic = "force-dynamic";

/** The buffered multipart upload was removed. Use POST /api/upload/authorize + /api/upload/finalize. */
export async function POST() {
  return Response.json(
    { error: "This upload endpoint has been retired. Please refresh the page and try again." },
    { status: 410 },
  );
}
