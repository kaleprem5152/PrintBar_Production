import type { Metadata } from "next";

export const metadata: Metadata = { title: "PrintBar", robots: { index: false, follow: false } };

export default function KioskUnavailable() {
  return (
    <main style={{ height: "100dvh", width: "100vw", overflow: "hidden", display: "grid", placeItems: "center", fontFamily: "system-ui, sans-serif", padding: 32, textAlign: "center", userSelect: "none" }}>
      <p style={{ fontSize: 32 }}>This page is only available on a PrintBar kiosk.</p>
    </main>
  );
}
