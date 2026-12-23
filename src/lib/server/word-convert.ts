/**
 * Word (.doc/.docx) -> PDF with LibreOffice (installed in the Dockerfile). The printers cannot read Word files, and
 * only a real layout gives the true page count, so this runs at upload, before the customer sees a price.
 *
 * The file is untrusted: LibreOffice gets no app secrets in its environment, macros are off, linked content is not
 * fetched, and the whole process group is killed when it takes too long.
 */
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const TIMEOUT_MS = 45_000;

const item = (path: string, name: string, value: string) =>
  `<item oor:path="/org.openoffice.Office.${path}"><prop oor:name="${name}" oor:op="fuse"><value>${value}</value></prop></item>`;

const PROFILE = `<?xml version="1.0" encoding="UTF-8"?>
<oor:items xmlns:oor="http://openoffice.org/2001/registry" xmlns:xs="http://www.w3.org/2001/XMLSchema" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">
${item("Common/Security/Scripting", "DisableMacrosExecution", "true")}
${item("Common/Security/Scripting", "MacroSecurityLevel", "3")}
${item("Common/Security/Scripting", "DisableActiveContent", "true")}
${item("Common/Security/Scripting", "BlockUntrustedRefererLinks", "true")}
${item("Writer/Content/Update", "Link", "0")}
</oor:items>
`;

function runOffice(args: string[], home: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn("soffice", args, {
      cwd: home,
      detached: true, // own process group: `soffice` is a launcher, the real work is in a child process
      stdio: "ignore",
      env: { PATH: "/usr/local/bin:/usr/bin:/bin", HOME: home, TMPDIR: home, LANG: "C.UTF-8", NODE_ENV: "production" },
    });
    const timer = setTimeout(() => {
      try {
        if (child.pid) process.kill(-child.pid, "SIGKILL");
      } catch {
        /* already gone */
      }
      reject(new Error("Word conversion timed out."));
    }, TIMEOUT_MS);
    child.on("error", (e) => {
      clearTimeout(timer);
      reject(e);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code === 0) resolve();
      else reject(new Error(`soffice exited with ${code}`));
    });
  });
}

/** Rejects when the file cannot be opened (damaged, or locked with a password). */
export async function wordToPdf(bytes: Uint8Array, kind: "doc" | "docx"): Promise<Uint8Array> {
  const dir = await mkdtemp(join(tmpdir(), "pb-word-"));
  try {
    const input = join(dir, `in.${kind}`);
    const profile = join(dir, "profile");
    await mkdir(join(profile, "user"), { recursive: true });
    await writeFile(join(profile, "user", "registrymodifications.xcu"), PROFILE);
    await writeFile(input, bytes, { mode: 0o600 });
    await runOffice(
      [
        `-env:UserInstallation=${pathToFileURL(profile).href}`,
        "--headless", "--nologo", "--norestore", "--nolockcheck", "--nodefault",
        // Named explicitly, or a damaged file would be "opened" as plain text and print pages of garbage.
        `--infilter=${kind === "doc" ? "MS Word 97" : "MS Word 2007 XML"}`,
        "--convert-to", "pdf:writer_pdf_Export", "--outdir", dir, input,
      ],
      dir,
    );
    return new Uint8Array(await readFile(join(dir, "in.pdf"))); // missing when LibreOffice could not open the file
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
