import path from "path";
import type { NextConfig } from "next";

const isDev = process.env.NODE_ENV !== "production";

/**
 * Content-Security-Policy.
 *
 * Next 16 (App Router) emits inline bootstrap scripts, and this app has no nonce middleware, so script-src has to
 * allow 'unsafe-inline'. That means CSP here is NOT an XSS backstop yet; it still blocks framing, plugin content,
 * <base> hijacking and foreign script/connect/frame hosts.
 *
 * Rollout: the always-enforced baseline only holds directives that cannot break pages (frame-ancestors, base-uri,
 * object-src). The full policy is sent as Content-Security-Policy-Report-Only (violations show in the browser console
 * and are POSTed to /api/auth/csp-report). Once staging shows no violations on /, /kiosk, checkout and /admin, build with
 * CSP_ENFORCE=1 to enforce the full policy.
 */
const SUPABASE = "https://*.supabase.co";
const CASHFREE = "https://*.cashfree.com";

function fullPolicy(frameAncestors: string): string {
  return [
    "default-src 'self'",
    `script-src 'self' 'unsafe-inline' ${isDev ? "'unsafe-eval' " : ""}https://sdk.cashfree.com`,
    "style-src 'self' 'unsafe-inline'",
    `img-src 'self' data: blob: ${SUPABASE} ${CASHFREE}`,
    "font-src 'self' data:",
    `connect-src 'self' ${SUPABASE} ${CASHFREE}${isDev ? " ws://localhost:* http://localhost:*" : ""}`,
    `frame-src 'self' ${CASHFREE}`,
    "worker-src 'self' blob:",
    "media-src 'self' blob:",
    "manifest-src 'self'",
    "object-src 'none'",
    "base-uri 'self'",
    `form-action 'self' ${CASHFREE}`,
    `frame-ancestors ${frameAncestors}`,
    "report-uri /api/auth/csp-report",
  ].join("; ");
}

const baseline = (frameAncestors: string) => `frame-ancestors ${frameAncestors}; base-uri 'self'; object-src 'none'`;
const enforceFull = process.env.CSP_ENFORCE === "1";

// The landing page's selfie box needs the camera. Pages that link to it client-side keep their own policy, so they
// need it too; the kiosk screen never does.
function securityHeaders(frameAncestors: "'none'" | "'self'", xfo: "DENY" | "SAMEORIGIN", camera: "(self)" | "()" = "(self)") {
  return [
    { key: "Content-Security-Policy", value: enforceFull ? fullPolicy(frameAncestors) : baseline(frameAncestors) },
    ...(enforceFull ? [] : [{ key: "Content-Security-Policy-Report-Only", value: fullPolicy(frameAncestors) }]),
    { key: "X-Frame-Options", value: xfo },
    { key: "X-Content-Type-Options", value: "nosniff" },
    { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
    { key: "Strict-Transport-Security", value: "max-age=31536000" },
    { key: "Permissions-Policy", value: `camera=${camera}, microphone=(), geolocation=(), usb=(), bluetooth=(), serial=(), payment=(self)` },
  ];
}

const nextConfig: NextConfig = {
  output: "standalone",
  turbopack: {
    root: path.resolve(__dirname),
  },
  async headers() {
    return [
      // The kiosk's idle film is large and the kiosk may be on mobile data: keep it across page reloads. File names are versioned.
      { source: "/media/:path*", headers: [{ key: "Cache-Control", value: "public, max-age=31536000, immutable" }] },
      // Everything except /kiosk and /track: never framable.
      { source: "/:path((?!(?:kiosk|track)(?:/|$)).*)", headers: securityHeaders("'none'", "DENY") },
      // The landing-page demo embeds /kiosk and /track/* from the same origin, so only same-origin framing is allowed there.
      { source: "/kiosk/:path*", headers: securityHeaders("'self'", "SAMEORIGIN", "()") },
      { source: "/track/:path*", headers: securityHeaders("'self'", "SAMEORIGIN") },
    ];
  },
};

export default nextConfig;
