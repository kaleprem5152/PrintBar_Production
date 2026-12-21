import { getAuth } from "@/lib/auth";
import { logoutResponse } from "@/lib/server/admin-auth";

export const dynamic = "force-dynamic";

export async function POST(req: Request) {
  return logoutResponse(req);
}

export async function GET() {
  const user = await getAuth();
  return Response.json({
    authenticated: Boolean(user),
    username: user ? user.email || user.name : null,
  });
}
