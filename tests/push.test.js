// Phone notifications: who gets them, and that enabling them can never wait forever again.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import "./helpers/ts-resolve.mjs";
const { wantsPush, isGone } = await import("../src/lib/push-rules.ts");
const { b64ToU8, pushRegistration, subscribeDevice, withTimeout } = await import("../src/lib/push-client.ts");

const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");
const setNavigator = (value) => Object.defineProperty(globalThis, "navigator", { value, configurable: true });

test("a push follows the admin's preferences", () => {
  const n = { type: "paper_out", severity: "warning" };
  assert.equal(wantsPush({ push: true }, n), true);
  assert.equal(wantsPush({}, n), false);
  assert.equal(wantsPush(null, n), false);
  assert.equal(wantsPush({ push: true, types: { paper_out: false } }, n), false);
  assert.equal(wantsPush({ push: true, minSeverity: "critical" }, n), false);
  assert.equal(wantsPush({ push: true, minSeverity: "warning" }, n), true);
  assert.deepEqual([404, 410, 403, 500, undefined].map(isGone), [true, true, false, false, false]);
});

test("the service worker is registered before anything waits for it", async () => {
  const calls = [];
  const reg = {};
  setNavigator({ serviceWorker: { register: async (u) => { calls.push(u); return reg; }, ready: Promise.resolve(reg) } });
  assert.equal(await pushRegistration(), reg);
  assert.deepEqual(calls, ["/sw.js"]);
  assert.match(read("src/components/admin/shell.tsx"), /serviceWorker\.register\("\/sw\.js"\)/);
  assert.doesNotMatch(read("src/components/admin/pages/notifications.tsx"), /serviceWorker\.ready/);
});

test("a wait that never settles ends with a message", async () => {
  await assert.rejects(withTimeout(new Promise(() => {}), 10, "too slow"), /too slow/);
  assert.equal(await withTimeout(Promise.resolve(7), 1000, "x"), 7);
});

test("a subscription for the current key is kept and one for an old key is replaced", async () => {
  const run = async (oldKey) => {
    const did = [];
    const old = { options: { applicationServerKey: b64ToU8(oldKey).buffer }, unsubscribe: async () => did.push("unsubscribe") };
    const reg = { pushManager: { getSubscription: async () => old, subscribe: async () => { did.push("subscribe"); return "new"; } } };
    setNavigator({ serviceWorker: { register: async () => reg, ready: Promise.resolve(reg) } });
    return { got: await subscribeDevice("AQID"), did, old };
  };
  const same = await run("AQID");
  assert.equal(same.got, same.old);
  assert.deepEqual(same.did, []);
  const changed = await run("BAUG");
  assert.equal(changed.got, "new");
  assert.deepEqual(changed.did, ["unsubscribe", "subscribe"]);
});

test("raising a notification sends pushes without waiting for them", () => {
  assert.match(read("src/lib/alerts.ts"), /void pushNotification\(/);
  assert.match(read("src/instrumentation.ts"), /startOfflineWatch\(\)/);
});
