// Test helper: lets plain `node --experimental-strip-types` import this repo's TypeScript modules that use
// extensionless relative imports ("./quote") or the "@/" alias. Import it for its side effect BEFORE the module under test:
//   import "./helpers/ts-resolve.mjs";
// Uses synchronous module hooks (Node >= 22.15). Does not touch the real build.
import { registerHooks } from "node:module";
import { existsSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import { dirname, resolve } from "node:path";

const SRC = resolve(dirname(fileURLToPath(import.meta.url)), "../../src");
const tryExts = (base) => [base + ".ts", base + ".tsx", base + "/index.ts"].find((p) => existsSync(p));

if (!globalThis.__tsResolveRegistered) {
  globalThis.__tsResolveRegistered = true;
  registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier.startsWith("@/")) {
        const hit = tryExts(resolve(SRC, specifier.slice(2)));
        if (hit) return { url: pathToFileURL(hit).href, shortCircuit: true };
      } else if (
        (specifier.startsWith("./") || specifier.startsWith("../")) &&
        !/\.[a-z]+$/i.test(specifier) &&
        context.parentURL?.startsWith("file:")
      ) {
        const hit = tryExts(resolve(dirname(fileURLToPath(context.parentURL)), specifier));
        if (hit) return { url: pathToFileURL(hit).href, shortCircuit: true };
      }
      return nextResolve(specifier, context);
    },
  });
}
