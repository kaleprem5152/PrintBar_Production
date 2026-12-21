import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { DemoClient } from "@/components/site/DemoClient";

export const metadata: Metadata = { title: "Prototype demo — PrintBar" };
// Evaluated per request so the gate reads the runtime environment, not the build environment.
export const dynamic = "force-dynamic";

/** The prototype demo (hard-coded price, simulated printer, demo reset API) must not exist in production. */
export default function DemoPage() {
  if (process.env.NODE_ENV === "production") notFound();
  return <DemoClient />;
}
