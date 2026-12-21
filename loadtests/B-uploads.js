// Scenario B: simultaneous uploads through the direct-upload contract
//   POST /api/upload/authorize -> PUT <signed uploadUrl> -> POST /api/upload/finalize
// Files must exist first: node loadtests/scripts/make-files.js   (writes loadtests/.files/, not committed)
// Run: BASE_URL=https://staging.example.com UPLOAD_MB=5 VUS=100 k6 run loadtests/B-uploads.js
//   UPLOAD_MB: 1|5|10|20|25|mix   (mix = weighted blend of all sizes)
// NOTE: /api/upload/authorize is rate limited per client IP (40/min, in-memory, per instance).
// From one load generator this produces 429s. They are counted in rate_limited_429, retried after
// Retry-After like the real client, and reported; they are never silently treated as success.
import http from "k6/http";
import { check, sleep } from "k6";
import { BASE_URL, JSON_HEADERS, Counter, Rate, Trend, track, vus } from "./lib/common.js";

const SIZES = [1, 5, 10, 20, 25];
const files = {};
for (const mb of SIZES) files[mb] = open(`./.files/sample-${mb}mb.pdf`, "b");

const authorizeMs = new Trend("upload_authorize_ms", true);
const putMs = new Trend("upload_put_ms", true);
const finalizeMs = new Trend("upload_finalize_ms", true);
const totalMs = new Trend("upload_total_ms", true);
const uploadedBytes = new Counter("upload_bytes");
const uploadsStarted = new Counter("uploads_started");
const uploadsOk = new Counter("uploads_ok");
const uploadsFailed = new Counter("uploads_failed");
const storageOk = new Rate("storage_put_success_rate");
const finalizeBusy = new Counter("finalize_busy_503_409");
const e2eOk = new Rate("upload_e2e_success_rate");

export const options = {
  scenarios: {
    uploads: {
      executor: "ramping-vus",
      stages: [
        { duration: "30s", target: vus() },
        { duration: __ENV.HOLD || "3m", target: vus() },
        { duration: "30s", target: 0 },
      ],
      gracefulRampDown: "2m",
    },
  },
  thresholds: {
    upload_e2e_success_rate: ["rate>0.99"],
    storage_put_success_rate: ["rate>0.99"],
    upload_finalize_ms: ["p(95)<5000"],
    server_errors_5xx: ["count==0"],
    "http_req_duration{kind:authorize}": ["p(95)<800", "p(99)<2000"],
  },
  summaryTrendStats: ["avg", "min", "med", "p(90)", "p(95)", "p(99)", "max", "count"],
};

function pickMb() {
  const v = __ENV.UPLOAD_MB || "5";
  if (v !== "mix") return Number(v);
  const r = Math.random();
  return r < 0.35 ? 1 : r < 0.65 ? 5 : r < 0.85 ? 10 : r < 0.95 ? 20 : 25;
}

export default function () {
  const mb = pickMb();
  const body = files[mb];
  if (!body) throw new Error(`No file for ${mb} MB; allowed: ${SIZES.join(",")}`);
  uploadsStarted.add(1);
  const t0 = Date.now();

  // 1. authorize (retry on 429 honouring Retry-After, max 4 tries)
  let auth;
  for (let i = 0; i < 4; i++) {
    const payload = JSON.stringify({ filename: `loadtest-${mb}mb.pdf`, size: body.byteLength, type: "application/pdf" });
    const res = track(http.post(`${BASE_URL}/api/upload/authorize`, payload, { headers: JSON_HEADERS, tags: { kind: "authorize" } }));
    authorizeMs.add(res.timings.duration);
    if (res.status === 200) {
      auth = res.json();
      break;
    }
    if (res.status === 429) {
      sleep(Number(res.headers["Retry-After"] || 5));
      continue;
    }
    break;
  }
  if (!auth || !auth.uploadUrl) {
    uploadsFailed.add(1);
    e2eOk.add(false);
    return;
  }

  // 2. PUT to the signed URL (goes to Supabase Storage, not to the app)
  const put = http.put(auth.uploadUrl, body, {
    headers: { "Content-Type": auth.contentType || "application/pdf" },
    tags: { kind: "storage_put" },
    timeout: "10m",
  });
  putMs.add(put.timings.duration);
  const putOk = put.status >= 200 && put.status < 300;
  storageOk.add(putOk);
  if (!putOk) {
    uploadsFailed.add(1);
    e2eOk.add(false);
    return;
  }

  // 3. finalize (the real client retries 409 "not finished" and 503 busy, honouring Retry-After)
  let meta;
  for (let f = 0; f < 4 && !meta; f++) {
    const payload = JSON.stringify({ id: auth.id, draftToken: auth.draftToken });
    const res = track(http.post(`${BASE_URL}/api/upload/finalize`, payload, { headers: JSON_HEADERS, tags: { kind: "finalize" }, timeout: "70s" }));
    finalizeMs.add(res.timings.duration);
    if (res.status === 200) {
      meta = res.json();
      break;
    }
    if (res.status === 503 || res.status === 409) {
      finalizeBusy.add(1);
      sleep(Number(res.headers["Retry-After"] || f + 1));
      continue;
    }
    break;
  }
  const ok = !!meta && check(meta, { "pages counted": (m) => m.pages >= 1 });
  e2eOk.add(ok);
  if (ok) {
    uploadsOk.add(1);
    uploadedBytes.add(body.byteLength);
    totalMs.add(Date.now() - t0);
  } else {
    uploadsFailed.add(1);
  }
  sleep(1);
}
