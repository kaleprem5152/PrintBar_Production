import { logoutResponse } from "@/lib/server/admin-auth";

export const dynamic = "force-dynamic";

export async function POST(req: Request) {
  return logoutResponse(req);
}
