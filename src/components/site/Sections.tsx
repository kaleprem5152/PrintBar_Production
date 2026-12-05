import Link from "next/link";
import { Icon, type IconName } from "@/components/ui/Icon";
import { CLEANUP_WORKER_DEPLOYED, KIOSK_SITE, SUPPORT } from "./site-config";

const EYEBROW = "text-[13px] font-semibold uppercase tracking-[0.14em] text-ink/70";

const DELETE_CLAIM = CLEANUP_WORKER_DEPLOYED
  ? "Documents are deleted from PrintBar storage after printing, and uploads that are never paid for are deleted within 30 minutes."
  : "PrintBar is designed to delete your document from storage after printing, and to remove uploads that are never paid for within 30 minutes.";

const BENEFITS: { icon: IconName; title: string; text: string }[] = [
  { icon: "qr", title: "Start from a QR code", text: "Scan the code on the kiosk or open the site on your phone. No app to install, no account to create." },
  { icon: "phone", title: "Convenient", text: "Upload from your phone or laptop, check the preview and pay online before you walk to the kiosk." },
  { icon: "keypad", title: "Self-service", text: "No queue at a counter. Enter your collection PIN on the kiosk and your pages are printed." },
  { icon: "lock", title: "Your document stays yours", text: "Nothing is left on a shared computer, and a job is released only with your one-time PIN." },
];

export function Benefits() {
  return (
    <section id="why" className="mx-auto max-w-6xl px-5 py-16 lg:px-8 lg:py-20">
      <p className={EYEBROW}>Why PrintBar</p>
      <h2 className="mt-3 max-w-2xl text-3xl font-semibold tracking-tight md:text-4xl">Printing without the shared computer.</h2>
      <ul className="mt-10 grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
        {BENEFITS.map((b) => (
          <li key={b.title} className="rounded-2xl border border-line bg-white p-6">
            <span className="flex h-11 w-11 items-center justify-center rounded-xl bg-paper-2 text-ink">
              <Icon name={b.icon} size={22} aria-hidden="true" />
            </span>
            <h3 className="mt-5 text-[17px] font-semibold">{b.title}</h3>
            <p className="mt-2 text-[15px] leading-relaxed text-ink/75">{b.text}</p>
          </li>
        ))}
      </ul>
    </section>
  );
}

const STEPS: { icon: IconName; title: string; text: string }[] = [
  { icon: "upload", title: "Upload your document", text: "PDF, Word or image files up to 25 MB from your phone or laptop." },
  { icon: "eye", title: "Preview and choose settings", text: "Check every page, then pick colour, copies and pages to print." },
  { icon: "card", title: "Pay online, get your PIN", text: "Pay with UPI and receive a 4-digit collection PIN. The total is shown before you pay." },
  { icon: "keypad", title: "Enter your PIN at the kiosk", text: "Type your PIN on the kiosk screen and collect your prints." },
];

export function HowItWorks() {
  return (
    <section id="how" className="border-y border-line bg-paper-2/50">
      <div className="mx-auto max-w-6xl px-5 py-16 lg:px-8 lg:py-20">
        <p className={EYEBROW}>How it works</p>
        <h2 className="mt-3 max-w-2xl text-3xl font-semibold tracking-tight md:text-4xl">From phone to printed page in four steps.</h2>
        <ol className="mt-10 grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
          {STEPS.map((s, i) => (
            <li key={s.title} className="rounded-2xl border border-line bg-white p-6">
              <div className="flex items-center gap-3">
                <span className="flex h-8 w-8 items-center justify-center rounded-full bg-ink text-[14px] font-semibold text-paper" aria-hidden="true">
                  {i + 1}
                </span>
                <Icon name={s.icon} size={22} className="text-ink/70" aria-hidden="true" />
              </div>
              <h3 className="mt-5 text-[17px] font-semibold leading-snug">
                <span className="sr-only">Step {i + 1}: </span>
                {s.title}
              </h3>
              <p className="mt-2 text-[15px] leading-relaxed text-ink/75">{s.text}</p>
            </li>
          ))}
        </ol>
      </div>
    </section>
  );
}

const PRIVACY_POINTS: { icon: IconName; t: string; d: string }[] = [
  { icon: "lock", t: "Released only with your PIN", d: "A job prints only after payment and only when its collection PIN is entered at the kiosk." },
  { icon: "trash", t: "Remove before paying", d: "Files you remove from your order before paying are deleted." },
  { icon: "database", t: "No library of your files", d: "Uploads are held so the kiosk can print them, not kept for future use." },
];

export function PrivacySection() {
  return (
    <section id="privacy" className="mx-auto max-w-6xl px-5 py-16 lg:px-8 lg:py-20">
      <div className="grid gap-8 lg:grid-cols-[1fr_1.1fr] lg:items-start">
        <div>
          <p className={EYEBROW}>Document privacy</p>
          <h2 className="mt-3 text-3xl font-semibold tracking-tight md:text-4xl">Temporary by design.</h2>
          <p className="mt-4 text-[16px] leading-relaxed text-ink/75">{DELETE_CLAIM}</p>
        </div>
        <ul className="space-y-3">
          {PRIVACY_POINTS.map((p) => (
            <li key={p.t} className="flex gap-4 rounded-2xl border border-line bg-white p-5">
              <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-paper-2">
                <Icon name={p.icon} size={20} aria-hidden="true" />
              </span>
              <div>
                <h3 className="text-[16px] font-semibold">{p.t}</h3>
                <p className="mt-1 text-[15px] leading-relaxed text-ink/75">{p.d}</p>
              </div>
            </li>
          ))}
        </ul>
      </div>
    </section>
  );
}

export function KioskInfo() {
  return (
    <section id="kiosks" className="border-y border-line bg-paper-2/50">
      <div className="mx-auto max-w-6xl px-5 py-16 lg:px-8 lg:py-20">
        <p className={EYEBROW}>Kiosk location</p>
        <h2 className="mt-3 text-3xl font-semibold tracking-tight md:text-4xl">Find us at SGU Kolhapur.</h2>
        <div className="mt-8 flex max-w-xl gap-4 rounded-2xl border border-line bg-white p-6">
          <span className="flex h-11 w-11 shrink-0 items-center justify-center rounded-xl bg-paper-2">
            <Icon name="pin" size={22} aria-hidden="true" />
          </span>
          <div>
            <p className="text-[17px] font-semibold">{KIOSK_SITE.name}</p>
            <p className="mt-1 text-[15px] text-ink/75">{KIOSK_SITE.detail}</p>
            <p className="mt-3 text-[14px] text-ink/70">{KIOSK_SITE.hours ?? "Opening hours will be announced at the kiosk."}</p>
          </div>
        </div>
      </div>
    </section>
  );
}

const FAQ = [
  { q: "Which files can I print?", a: "PDF, DOC, DOCX, JPG and PNG, up to 25 MB per file. Kiosks print on A4 paper, single- or double-sided." },
  { q: "What is the collection PIN?", a: "A 4-digit code shown after payment. Enter it on the kiosk to release your job. It is a collection code, not a login, and it expires after 24 hours." },
  { q: "Is my document stored?", a: `Your file is held temporarily so the kiosk can print it. ${DELETE_CLAIM}` },
  { q: "What happens if the printer stops?", a: "The kiosk shows what happened, for example paper out or a jam. Contact support from this page if your job does not complete." },
  { q: "How is the price calculated?", a: "The total is calculated from the pages, copies and colour option you choose, and is shown before you pay." },
];

export function Faq() {
  return (
    <section id="help" className="mx-auto max-w-3xl px-5 py-16 lg:px-8 lg:py-20">
      <p className={EYEBROW}>Help</p>
      <h2 className="mt-3 text-3xl font-semibold tracking-tight md:text-4xl">Quick answers.</h2>
      <div className="mt-8 divide-y divide-line border-y border-line">
        {FAQ.map((f) => (
          <details key={f.q} className="group py-5">
            <summary className="flex cursor-pointer list-none items-center justify-between gap-4 text-[17px] font-medium [&::-webkit-details-marker]:hidden">
              {f.q}
              <Icon name="chevD" size={20} className="shrink-0 text-ink/60 transition-transform group-open:rotate-180" aria-hidden="true" />
            </summary>
            <p className="mt-3 max-w-2xl text-[15px] leading-relaxed text-ink/75">{f.a}</p>
          </details>
        ))}
      </div>
    </section>
  );
}

export function ContactSection() {
  const { phone, email, hours } = SUPPORT;
  const configured = Boolean(phone || email);
  return (
    <section id="contact" className="bg-ink text-paper">
      <div className="mx-auto max-w-6xl px-5 py-14 lg:px-8">
        <h2 className="text-3xl font-semibold tracking-tight md:text-4xl">Need help?</h2>
        {configured ? (
          <div className="mt-6 flex flex-col gap-3 sm:flex-row">
            {phone && (
              <a href={`tel:${phone.replace(/[^+\d]/g, "")}`} className="rounded-xl border border-paper/30 px-5 py-4 text-lg font-semibold">
                <span className="block text-sm font-normal text-paper/75">Call</span>
                {phone}
              </a>
            )}
            {email && (
              <a href={`mailto:${email}`} className="break-all rounded-xl border border-paper/30 px-5 py-4 text-lg font-semibold">
                <span className="block text-sm font-normal text-paper/75">Email</span>
                {email}
              </a>
            )}
          </div>
        ) : (
          <p className="mt-4 max-w-xl text-[16px] text-paper/80">Support contact coming soon. For now, ask the PrintBar team at the kiosk.</p>
        )}
        {hours && <p className="mt-4 text-[14px] text-paper/75">{hours}</p>}
      </div>
    </section>
  );
}

export function SiteFooter() {
  return (
    <footer className="border-t border-line bg-paper-2/60">
      <div className="mx-auto flex max-w-6xl flex-col gap-4 px-5 py-8 text-[14px] text-ink/70 md:flex-row md:items-center md:justify-between lg:px-8">
        <p>&copy; 2026 PrintBar. Self-service document printing.</p>
        <Link href="/print" className="font-medium text-ink underline underline-offset-4">
          Start printing
        </Link>
      </div>
    </footer>
  );
}
