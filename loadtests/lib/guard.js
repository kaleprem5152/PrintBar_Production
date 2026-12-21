// Safety guard shared by every scenario. Loadtests refuse to run unless the target is clearly a
// local/test environment, or the operator explicitly sets LOADTEST_ALLOW_PROD=true.

const LOCAL = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);
const TEST_LABEL = /(^|[.-])(staging|stage|test|dev|qa|sandbox|preview)([.-]|$)/i;

export function hostOf(baseUrl) {
  const m = /^https?:\/\/([^/:?#]+|\[[^\]]+\])/i.exec(String(baseUrl || ""));
  return m ? m[1].toLowerCase() : "";
}

/**
 * env: plain object ({BASE_URL, LOADTEST_ALLOW_PROD, LOADTEST_PROD_HOSTS}).
 * Returns the normalised base URL or throws. LOADTEST_PROD_HOSTS (comma list) always blocks
 * a host unless LOADTEST_ALLOW_PROD=true, even if its name looks like a test host.
 */
export function checkTarget(env) {
  const base = String(env.BASE_URL || "").replace(/\/+$/, "");
  if (!base) throw new Error("BASE_URL is required, e.g. BASE_URL=https://staging.example.com");
  const host = hostOf(base);
  if (!host) throw new Error("BASE_URL is not a valid http(s) URL: " + base);
  const allowProd = env.LOADTEST_ALLOW_PROD === "true";
  const blocked = String(env.LOADTEST_PROD_HOSTS || "")
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  if (!allowProd) {
    if (blocked.includes(host)) throw new Error("Refusing to load-test a host listed in LOADTEST_PROD_HOSTS: " + host);
    if (!LOCAL.has(host) && !TEST_LABEL.test(host)) {
      throw new Error(
        "Refusing to load-test " + host + ": it does not look like a local or staging host. " +
          "Set LOADTEST_ALLOW_PROD=true only if you are certain (this default protects production).",
      );
    }
  }
  return base;
}
