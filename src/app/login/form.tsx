"use client";

import Link from "next/link";
import { useId, useState, useSyncExternalStore } from "react";
import { Button, FOCUS, Icon, Input, cx } from "@/components/admin/ui";
import { HeroScene } from "@/components/site/HeroScene";
import { SUPPORT } from "@/components/site/site-config";
import { Logo } from "@/components/ui/Icon";
import { api } from "@/lib/client";

const WIDE = "(min-width: 1024px)";
/** The 3D kiosk is loaded only where it is shown, so phones get a light page. */
const useWide = () =>
  useSyncExternalStore(
    (cb) => { const m = window.matchMedia(WIDE); m.addEventListener("change", cb); return () => m.removeEventListener("change", cb); },
    () => window.matchMedia(WIDE).matches,
    () => false,
  );

export default function LoginForm({ next }: { next: string }) {
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [show, setShow] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const emailId = useId();
  const pwId = useId();
  const wide = useWide();

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError("");
    try {
      const r = await api<{ mustChangePassword?: boolean }>("/api/auth/login", {
        method: "POST",
        body: { email: email.trim(), password },
      });
      // Temporary / reset passwords must be changed before anything else works.
      window.location.href = r.mustChangePassword ? "/admin/settings?tab=profile" : next;
    } catch (err) {
      setError((err as Error).message);
      setBusy(false);
    }
  }

  return (
    <div className="pb-admin hero-glow flex min-h-dvh flex-col">
      <header className="mx-auto flex h-16 w-full max-w-7xl items-center justify-between px-5 lg:px-8">
        <Link href="/" aria-label="PrintBar home"><Logo /></Link>
        <Link href="/" className="inline-flex min-h-11 items-center text-[15px] font-medium text-ink/75 hover:text-ink">Back to website</Link>
      </header>
      <main className="mx-auto grid w-full max-w-7xl flex-1 items-center px-5 pb-10 pt-6 lg:grid-cols-[1fr_1.05fr] lg:gap-10 lg:px-8 lg:py-4">
        <div className="animate-fade-up w-full max-w-[460px] max-lg:mx-auto">
          <h1 className="text-[40px] font-semibold leading-[1.05] tracking-tight sm:text-5xl lg:text-[60px]">
            Sign in to <span className="block font-display font-normal italic text-signal">your PrintBar.</span>
          </h1>
          <p className="mt-4 text-[17px] leading-relaxed text-ink/70">See your earnings, your orders and how your kiosk is doing.</p>

          <form onSubmit={submit} className="mt-8 space-y-5">
            <div>
              <label htmlFor={emailId} className="mb-1.5 block text-[15px] font-medium text-ink">Email or username</label>
              <Input id={emailId} type="text" autoComplete="username" required value={email} onChange={(e) => setEmail(e.target.value)} autoCapitalize="off" spellCheck={false} className="min-h-14 text-[17px]" />
            </div>
            <div>
              <label htmlFor={pwId} className="mb-1.5 block text-[15px] font-medium text-ink">Password</label>
              <div className="relative">
                <Input id={pwId} type={show ? "text" : "password"} autoComplete="current-password" required value={password} onChange={(e) => setPassword(e.target.value)} className="min-h-14 pr-20 text-[17px]" />
                <button type="button" aria-pressed={show} aria-label="Show password" onClick={() => setShow((s) => !s)}
                  className={cx("absolute right-1.5 top-1/2 min-h-11 -translate-y-1/2 rounded-full px-4 text-[15px] font-semibold text-ink hover:bg-paper-2", FOCUS)}>
                  {show ? "Hide" : "Show"}
                </button>
              </div>
            </div>

            {error && <p role="alert" className="flex gap-2.5 rounded-2xl bg-bad-soft p-4 text-[15px] font-medium text-bad"><Icon name="alert" className="mt-px h-5 w-5" />{error}</p>}

            <Button type="submit" variant="primary" loading={busy} className="min-h-14 w-full text-[17px] shadow-[0_12px_30px_-10px_rgba(16,18,22,0.6)]">{busy ? "Signing in" : "Sign in"}</Button>
          </form>

          <p className="mt-6 text-[15px] leading-relaxed text-ink/70">
            Forgot your password? Ask the person who gave you this account{SUPPORT.phone && <>, or call <a href={`tel:${SUPPORT.phone}`} className="font-semibold text-ink underline underline-offset-2">{SUPPORT.phone}</a></>}.
          </p>
        </div>
        {wide && <div className="h-[min(780px,calc(100svh-6rem))]"><HeroScene /></div>}
      </main>
    </div>
  );
}
