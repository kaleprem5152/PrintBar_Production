import Link from "next/link";
import { SiteHeader } from "@/components/site/SiteHeader";
import { Icon } from "@/components/ui/Icon";
import { Benefits, ContactSection, Faq, HowItWorks, KioskInfo, PrivacySection, SiteFooter } from "@/components/site/Sections";

export default function Home() {
  return (
    <>
      <a
        href="#main"
        className="sr-only focus:not-sr-only focus:fixed focus:left-3 focus:top-3 focus:z-[60] focus:rounded-lg focus:bg-ink focus:px-4 focus:py-2 focus:text-paper"
      >
        Skip to content
      </a>
      <SiteHeader />
      <main id="main">
        <section className="mx-auto max-w-6xl px-5 pb-16 pt-12 lg:px-8 lg:pb-24 lg:pt-20">
          <div className="grid items-center gap-10 lg:grid-cols-[1.2fr_1fr]">
            <div>
              <p className="text-[14px] font-medium text-ink/70">Self-service printing kiosk at SGU Kolhapur</p>
              <h1 className="mt-4 text-4xl font-semibold leading-[1.1] tracking-tight sm:text-5xl lg:text-6xl">
                Print your documents from your phone.
              </h1>
              <p className="mt-5 max-w-xl text-[18px] leading-relaxed text-ink/75">
                Scan a QR code, upload your file, pay online and collect your prints from the kiosk with a one-time PIN.
              </p>
              <div className="mt-8 flex flex-col gap-3 sm:flex-row">
                <Link
                  href="/print"
                  className="inline-flex h-14 items-center justify-center gap-2 rounded-full bg-ink px-8 text-[16px] font-semibold text-paper transition hover:bg-ink-2"
                >
                  Start Printing <Icon name="arrow" size={18} aria-hidden="true" />
                </Link>
                <Link
                  href="/#how"
                  className="inline-flex h-14 items-center justify-center rounded-full border border-ink/30 px-8 text-[16px] font-semibold transition hover:bg-white"
                >
                  How It Works
                </Link>
              </div>
            </div>
            <aside aria-label="Printing in three moves" className="rounded-2xl border border-line bg-white p-6">
              <ul className="space-y-5">
                {[
                  { icon: "qr" as const, t: "Scan", d: "Open PrintBar from the QR code on the kiosk." },
                  { icon: "upload" as const, t: "Upload and pay", d: "Choose your settings and pay online." },
                  { icon: "keypad" as const, t: "Collect", d: "Enter your PIN at the kiosk to print." },
                ].map((s) => (
                  <li key={s.t} className="flex gap-4">
                    <span className="flex h-11 w-11 shrink-0 items-center justify-center rounded-xl bg-paper-2">
                      <Icon name={s.icon} size={22} aria-hidden="true" />
                    </span>
                    <div>
                      <p className="font-semibold">{s.t}</p>
                      <p className="text-[15px] text-ink/75">{s.d}</p>
                    </div>
                  </li>
                ))}
              </ul>
            </aside>
          </div>
        </section>

        <Benefits />
        <HowItWorks />
        <PrivacySection />
        <KioskInfo />
        <Faq />
        <ContactSection />
      </main>
      <SiteFooter />
    </>
  );
}
