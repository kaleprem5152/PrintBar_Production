import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { buildId } from "@/lib/server/build-id";
import { getKioskSession } from "@/lib/server/kiosk-identity";
import { FitStage } from "@/components/kiosk/FitStage";
import { KioskApp } from "@/components/kiosk/KioskApp";

export const metadata: Metadata = { title: "PrintBar Kiosk" };

export const dynamic = "force-dynamic";

export default async function KioskPage() {
  // Authoritative gate (proxy.ts only does the cheap cookie-presence check).
  if (!(await getKioskSession())) redirect("/kiosk-unavailable");
  return (
    <FitStage>
      <KioskApp build={buildId()} />
    </FitStage>
  );
}
