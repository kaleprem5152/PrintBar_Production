import { getAuth } from "@/lib/auth";
import { clearAdminSessionCookie } from "@/lib/server/admin-auth";

export const dynamic = "force-dynamic";

export async function POST() {
  await clearAdminSessionCookie();
  return Response.json({ ok: true });
}

export async function GET() {
  const user = await getAuth();
  return Response.json({
    authenticated: Boolean(user),
    username: user ? user.email || user.name : null,
  });
}
