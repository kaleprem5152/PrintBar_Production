#!/usr/bin/env node
// Pre-deploy environment check. Validates variables against src/lib/env.ts (ENV_SPECS) and the database TLS rule in
// src/db/connection-config.ts WITHOUT booting the app, touching a database, or printing any value (names only).
//   node --experimental-strip-types scripts/check-env.mjs --file railway-vars.env     # an env file (KEY=value lines)
//   node --experimental-strip-types scripts/check-env.mjs                            # the current process environment
//   railway variables --kv > railway-vars.env  (then delete the file: it contains secrets)
// Options:
//   --file <path>   read variables from a dotenv-style file INSTEAD of process.env
//   --mode <m>      production (default) | development. Production is the point of this tool: the checks that stop a
//                   deploy (required variables, weak secrets, remote DB without DATABASE_CA_CERT) apply only there.
// Exit code: 0 = the app would start, 1 = it would refuse to start (or the file/arguments are unusable).
import { readFileSync } from "node:fs";
import { parse } from "dotenv";
import { validateEnv, formatEnvProblems } from "../src/lib/env.ts";
import { resolveDbConnection } from "../src/db/connection-config.ts";

export function checkEnv(source, mode = "production") {
  const env = { ...source, NODE_ENV: mode };
  delete env.NEXT_PHASE; // a build-phase flag would make the validator skip everything
  const r = validateEnv(env);
  const lines = [];
  let ok = r.ok;
  if (!r.ok) lines.push(formatEnvProblems(r));
  // Same rule the running app applies when it opens its pool (throws in production on a remote DB without a CA cert).
  if (env.DATABASE_URL?.trim()) {
    try {
      resolveDbConnection(env);
    } catch (err) {
      ok = false;
      lines.push(`Database connection: ${err.message}`); // message never contains the URL or the password
    }
  }
  for (const w of r.warnings) lines.push(`warning: ${w}`);
  return { ok, lines, result: r };
}

function main(argv) {
  const get = (flag) => {
    const i = argv.indexOf(flag);
    return i >= 0 ? argv[i + 1] : undefined;
  };
  const mode = get("--mode") ?? "production";
  if (mode !== "production" && mode !== "development") {
    console.error("--mode must be production or development");
    return 1;
  }
  const file = get("--file");
  let source = process.env;
  if (argv.includes("--file")) {
    if (!file) {
      console.error("--file needs a path");
      return 1;
    }
    try {
      source = parse(readFileSync(file, "utf8"));
    } catch (err) {
      console.error(`cannot read ${file}: ${err.code ?? err.message}`);
      return 1;
    }
  }
  const { ok, lines } = checkEnv(source, mode);
  for (const l of lines) console.log(l);
  console.log(ok ? `OK: environment is valid for ${mode}.` : `FAILED: the app would refuse to start in ${mode}. Fix the variables above and re-run.`);
  return ok ? 0 : 1;
}

import { fileURLToPath } from "node:url";
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) process.exit(main(process.argv.slice(2)));
