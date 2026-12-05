"use client";

import { useState } from "react";
import { Button, Field, Input } from "@/components/ui";
import { api } from "@/lib/client";

export default function LoginForm({ next }: { next: string }) {
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [show, setShow] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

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
    <div className="grid min-h-dvh lg:grid-cols-[1.05fr_1fr]">
      {/* Brand Side Panel */}
      <div className="relative hidden overflow-hidden bg-navy-900 p-12 text-white lg:flex lg:flex-col lg:justify-between">
        <div className="relative flex items-center gap-3">
          <div className="grid h-10 w-10 place-items-center rounded-xl bg-brand-600 text-white font-bold">
            PB
          </div>
          <span className="text-lg font-semibold tracking-tight">PrintBar Operations</span>
        </div>
        <div className="relative max-w-md">
          <h1 className="text-4xl font-semibold leading-tight tracking-tight">
            Run every kiosk from your pocket.
          </h1>
          <p className="mt-4 text-slate-400 leading-relaxed">
            Hardware health, print queues, paper levels, payments and refunds in one place.
          </p>
        </div>
        <p className="relative text-xs text-slate-500">
          Authorised PrintBar staff only. All administrative sessions are audited.
        </p>
      </div>

      {/* Login Form */}
      <div className="flex min-h-dvh flex-col justify-center bg-[#f4f6fa] px-5 py-8 sm:px-10 overflow-y-auto">
        <div className="mx-auto w-full max-w-md">
          <div className="mb-6 flex items-center gap-3 lg:hidden">
            <div className="grid h-10 w-10 place-items-center rounded-xl bg-navy-900 text-white font-bold">
              PB
            </div>
            <div>
              <p className="font-semibold leading-tight text-slate-900">PrintBar</p>
              <p className="text-xs text-slate-500">Admin Control Centre</p>
            </div>
          </div>

          <div className="mb-6">
            <h2 className="text-2xl font-bold tracking-tight text-slate-900">Sign in to PrintBar</h2>
            <p className="mt-1 text-sm text-slate-600">Enter your staff email or username and password.</p>
          </div>

          <form onSubmit={submit} className="space-y-4 rounded-2xl border border-slate-200 bg-white p-5 shadow-sm">
            <Field label="Email or username">
              <Input
                type="text"
                autoComplete="username"
                required
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                autoCapitalize="off"
              />
            </Field>

            <Field label="Password">
              <div className="relative">
                <Input
                  type={show ? "text" : "password"}
                  autoComplete="current-password"
                  required
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  className="pr-16"
                />
                <button
                  type="button"
                  onClick={() => setShow((s) => !s)}
                  className="absolute right-1 top-1/2 min-h-11 -translate-y-1/2 px-3 text-xs font-medium text-brand-600 hover:text-brand-700"
                >
                  {show ? "Hide" : "Show"}
                </button>
              </div>
            </Field>

            {error && (
              <p role="alert" className="rounded-lg bg-red-50 p-3 text-xs font-medium text-red-700 ring-1 ring-red-200">
                {error}
              </p>
            )}

            <Button type="submit" variant="primary" loading={busy} className="w-full h-11 text-sm font-semibold">
              Sign In
            </Button>
          </form>
        </div>
      </div>
    </div>
  );
}
