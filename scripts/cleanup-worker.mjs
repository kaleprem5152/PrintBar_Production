#!/usr/bin/env node
// Standalone trigger for the PrintBar cleanup worker. No dependencies.
// Calls the authenticated internal endpoint, prints the metrics JSON, exits non-zero on failure.
//   CLEANUP_URL   e.g. https://printbar.up.railway.app   (required)
//   CRON_SECRET   same value as on the web service        (required)
//   --delete-orphans  also delete clearly-orphaned objects (default: report only)
const base = (process.env.CLEANUP_URL || "").replace(/\/+$/, "");
const secret = process.env.CRON_SECRET || "";
if (!base || !secret) {
  console.error(JSON.stringify({ svc: "cleanup-cron", evt: "config_missing", need: ["CLEANUP_URL", "CRON_SECRET"] }));
  process.exit(2);
}
const q = process.argv.includes("--delete-orphans") ? "?deleteOrphans=1" : "";
const ctrl = new AbortController();
const timer = setTimeout(() => ctrl.abort(), 110_000);
try {
  const res = await fetch(`${base}/api/internal/cleanup${q}`, {
    method: "POST",
    headers: { Authorization: `Bearer ${secret}` },
    signal: ctrl.signal,
  });
  const body = await res.text();
  console.log(JSON.stringify({ svc: "cleanup-cron", evt: "response", status: res.status, body: safe(body) }));
  process.exit(res.ok ? 0 : 1);
} catch (err) {
  console.error(JSON.stringify({ svc: "cleanup-cron", evt: "request_failed", error: String(err?.message || err) }));
  process.exit(1);
} finally {
  clearTimeout(timer);
}
function safe(t) { try { return JSON.parse(t); } catch { return t.slice(0, 500); } }
