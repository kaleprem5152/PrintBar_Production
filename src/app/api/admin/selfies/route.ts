import { route } from "@/lib/api";
import { SELFIE_STORE_LIMIT } from "@/lib/server/selfie-core";
import { listSelfies } from "@/lib/server/selfie-storage";

export const dynamic = "force-dynamic";

export const GET = route("customers.view", async () => {
  const rows = await listSelfies();
  return { rows, usedBytes: rows.reduce((sum, r) => sum + r.size, 0), limitBytes: SELFIE_STORE_LIMIT.bytes };
});
