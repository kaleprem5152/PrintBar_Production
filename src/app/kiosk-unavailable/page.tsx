import type { Metadata } from "next";

export const metadata: Metadata = { title: "PrintBar", robots: { index: false, follow: false } };

export default function KioskUnavailable() {
  return (
    <main style={{ minHeight: "100vh", display: "grid", placeItems: "center", fontFamily: "system-ui, sans-serif", padding: 24, textAlign: "center" }}>
      <p style={{ fontSize: 18 }}>This page is only available on a PrintBar kiosk.</p>
    </main>
  );
}
