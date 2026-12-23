import type { Metadata } from "next";
import Link from "next/link";
import { redirect } from "next/navigation";
import { getKioskSession } from "@/lib/server/kiosk-identity";
import { BreakPreview } from "@/components/kiosk/BreakScreen";
import { Scaled } from "@/components/kiosk/FitStage";
import {
  CompletedScreen,
  ConfirmScreen,
  PinScreen,
  PreparingScreen,
  PrintingScreen,
  ProblemScreen,
  ScanScreen,
  SummaryScreen,
  WelcomeScreen,
} from "@/components/kiosk/screens";
import { actionsFor, initialState, type KioskState } from "@/components/kiosk/state";
import { SAMPLE_ORDER, type ErrorKind } from "@/components/kiosk/types";
import { Logo } from "@/components/ui/Icon";

export const metadata: Metadata = { title: "Kiosk screens - PrintBar" };

const ORDER = SAMPLE_ORDER;
const URL = "https://printbar.example/print";

function Card({ n, title, children }: { n: string; title: string; children: React.ReactNode }) {
  return (
    <figure>
      <div className="overflow-hidden rounded-[14px] border-[6px] border-[#1a1c20] bg-white shadow-xl">
        <Scaled>{children}</Scaled>
      </div>
      <figcaption className="mt-3 flex items-baseline gap-3 text-sm">
        <span className="font-mono text-xs text-mute">{n}</span>
        <span className="font-medium">{title}</span>
      </figcaption>
    </figure>
  );
}

/** The real buttons for a representative state (same code path as the live kiosk). */
function acts(patch: Partial<KioskState>) {
  return actionsFor({ ...initialState(), ...patch });
}

function problem(kind: ErrorKind, screen: KioskState["screen"], patch: Partial<KioskState> = {}) {
  return <ProblemScreen kind={kind} order={ORDER} actions={acts({ screen, reason: kind, order: ORDER, ...patch })} />;
}

export const dynamic = "force-dynamic";

export default async function Gallery() {
  if (!(await getKioskSession())) redirect("/kiosk-unavailable");
  return (
    <div className="min-h-svh bg-paper">
      <header className="border-b border-line/70">
        <div className="mx-auto flex h-16 max-w-7xl items-center justify-between px-5">
          <Link href="/">
            <Logo />
          </Link>
          <Link href="/kiosk" className="text-sm font-semibold hover:underline">
            Open live kiosk
          </Link>
        </div>
      </header>
      <main className="mx-auto max-w-7xl px-5 py-10">
        <h1 className="text-4xl font-semibold tracking-tight">Kiosk screens</h1>
        <p className="mt-2 max-w-xl text-mute">Every state of the 10-inch (1280x800) landscape terminal, using the sample job PB-2026-00142.</p>
        <div className="mt-10 grid gap-x-8 gap-y-10 md:grid-cols-2">
          <Card n="01" title="Welcome">
            <WelcomeScreen url={URL} actions={acts({ screen: "welcome" })} />
          </Card>
          <Card n="02" title="Scan QR">
            <ScanScreen url={URL} actions={acts({ screen: "scan" })} />
          </Card>
          <Card n="03" title="Enter PIN">
            <PinScreen digits="48" actions={acts({ screen: "pin", pin: "48" })} />
          </Card>
          <Card n="03b" title="PIN invalid">
            <PinScreen digits="" notice="invalid" attemptsLeft={2} actions={acts({ screen: "pin" })} />
          </Card>
          <Card n="04" title="PIN verification">
            <PinScreen digits="****" checking actions={acts({ screen: "verifying", pending: "verify" })} />
          </Card>
          <Card n="05" title="Order summary">
            <SummaryScreen order={ORDER} actions={acts({ screen: "summary", order: ORDER })} />
          </Card>
          <Card n="06" title="Print confirmation">
            <ConfirmScreen order={ORDER} actions={acts({ screen: "print_confirm", order: ORDER, pending: "start" })} />
          </Card>
          <Card n="07" title="Printer preparation">
            <PreparingScreen order={{ ...ORDER, status: "queued", progress: 0, pagesPrinted: 0, pagesRemaining: 30 }} actions={acts({ screen: "preparing", order: ORDER })} />
          </Card>
          <Card n="08" title="Printing progress">
            <PrintingScreen order={ORDER} actions={acts({ screen: "printing", order: ORDER })} />
          </Card>
          <Card n="08b" title="A break while printing">
            <BreakPreview order={{ ...ORDER, status: "printing" }} actions={acts({ screen: "printing", order: ORDER, onBreak: true })} />
          </Card>
          <Card n="09" title="Completed">
            <CompletedScreen order={{ ...ORDER, pagesPrinted: 30, progress: 100, pagesRemaining: 0 }} secondsLeft={25} actions={acts({ screen: "completed", order: ORDER })} />
          </Card>
          <Card n="09b" title="Completed - rated">
            <CompletedScreen
              order={{ ...ORDER, pagesPrinted: 30, progress: 100, pagesRemaining: 0 }}
              rating={{ orderId: ORDER.orderId, stars: 4, status: "saved" }}
              secondsLeft={12}
              actions={acts({ screen: "completed", order: ORDER })}
            />
          </Card>
          <Card n="10a" title="Failed - PIN attempts used">
            {problem("invalid_pin", "failed", { order: null })}
          </Card>
          <Card n="10b" title="Failed - PIN expired">
            {problem("expired_pin", "failed", { order: null })}
          </Card>
          <Card n="10c" title="Failed - printing failed">
            {problem("print_failed", "failed")}
          </Card>
          <Card n="11a" title="Printer unavailable - offline">
            {problem("printer_offline", "printer_unavailable")}
          </Card>
          <Card n="11b" title="Printer unavailable - paper out">
            {problem("paper_out", "printer_unavailable")}
          </Card>
          <Card n="11c" title="Printer unavailable - paper jam">
            {problem("paper_jam", "printer_unavailable")}
          </Card>
          <Card n="12" title="Network unavailable">
            {problem("network", "network_unavailable", { order: null, online: false })}
          </Card>
          <Card n="13" title="Order or payment not found">
            {problem("order_not_found", "not_found", { order: null })}
          </Card>
          <Card n="14" title="Manual assistance required">
            {problem("needs_staff", "manual_assistance")}
          </Card>
        </div>
      </main>
    </div>
  );
}
