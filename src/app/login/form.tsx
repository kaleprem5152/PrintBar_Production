"use client";

import { useId, useState } from "react";
import { Button, FOCUS, Input, cx } from "@/components/admin/ui";
import { api } from "@/lib/client";

export default function LoginForm({ next }: { next: string }) {
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [show, setShow] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const emailId = useId();
  const pwId = useId();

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
    <main className="flex min-h-dvh flex-col justify-center bg-slate-50 px-5 py-8 sm:px-10">
      <div className="mx-auto w-full max-w-sm">
        <div className="mb-6 flex items-center gap-3">
          <div className="grid h-10 w-10 place-items-center rounded-md bg-slate-900 text-sm font-bold text-white" aria-hidden>PB</div>
          <div>
            <p className="font-semibold leading-tight text-slate-900">PrintBar</p>
            <p className="text-xs text-slate-500">Admin console</p>
          </div>
        </div>
        <h1 className="text-xl font-semibold tracking-tight text-slate-900">Sign in</h1>
        <p className="mt-1 text-[13px] text-slate-600">Authorised PrintBar staff only. Administrative sessions are audited.</p>

        <form onSubmit={submit} className="mt-5 space-y-4 rounded-lg border border-slate-200 bg-white p-5">
          <div>
            <label htmlFor={emailId} className="mb-1 block text-[13px] font-medium text-slate-700">Email or username</label>
            <Input id={emailId} type="text" autoComplete="username" required value={email} onChange={(e) => setEmail(e.target.value)} autoCapitalize="off" spellCheck={false} />
          </div>
          <div>
            <label htmlFor={pwId} className="mb-1 block text-[13px] font-medium text-slate-700">Password</label>
            <div className="relative">
              <Input id={pwId} type={show ? "text" : "password"} autoComplete="current-password" required value={password} onChange={(e) => setPassword(e.target.value)} className="pr-16" />
              <button type="button" aria-pressed={show} aria-label="Show password" onClick={() => setShow((s) => !s)}
                className={cx("absolute right-1 top-1/2 min-h-9 -translate-y-1/2 rounded px-3 text-xs font-medium text-blue-700 hover:text-blue-800", FOCUS)}>
                {show ? "Hide" : "Show"}
              </button>
            </div>
          </div>

          {error && <p role="alert" className="rounded-md bg-red-50 p-3 text-[13px] font-medium text-red-800 ring-1 ring-red-200">{error}</p>}

          <Button type="submit" variant="primary" loading={busy} className="w-full font-semibold">{busy ? "Signing in" : "Sign in"}</Button>
        </form>
      </div>
    </main>
  );
}
