/**
 * Removes the "owner" protection many bank, exam and receipt PDFs carry (they open without a password but are
 * encrypted inside). pdf-lib cannot decrypt, so such a file would otherwise print blank or garbled pages.
 * Uses the `qpdf` command (installed in the Dockerfile).
 */
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);

export class PdfLockedError extends Error {}

/** Returns the decrypted PDF. Throws PdfLockedError when it needs a password to open, or qpdf is unavailable. */
export async function unlockPdf(bytes: Uint8Array): Promise<Uint8Array> {
  const dir = await mkdtemp(join(tmpdir(), "pb-unlock-"));
  try {
    const input = join(dir, "in.pdf");
    const output = join(dir, "out.pdf");
    await writeFile(input, bytes, { mode: 0o600 });
    try {
      await run("qpdf", ["--decrypt", "--warning-exit-0", input, output], { timeout: 30_000 });
    } catch (e) {
      const err = e as NodeJS.ErrnoException & { stderr?: string };
      if (err.code === "ENOENT") console.error("[pdf-unlock] qpdf is not installed; protected PDFs are refused.");
      throw new PdfLockedError("This PDF is protected with a password.");
    }
    return new Uint8Array(await readFile(output));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
