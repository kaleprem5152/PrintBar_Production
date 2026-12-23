/** Which deploy this server is, or null when unknown (local development). Railway injects the commit. */
export function buildId(): string | null {
  return process.env.RAILWAY_GIT_COMMIT_SHA?.trim() || process.env.RELEASE_VERSION?.trim() || null;
}
