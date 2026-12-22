import { lstat, readFile, stat } from "node:fs/promises";
import { join } from "node:path";

const MAX_BYTES = 5_000_000;
export type FileProblem = { code: string; observed: string; cause: string; fix: string };

/** Reads one file below `folder`. Only the brief itself (`followLinks`) may be a symbolic link. */
export async function readInput(folder: string, name: string, followLinks = false): Promise<{ bytes: Buffer } | { problem: FileProblem }> {
  const problem = (code: string, observed: string, cause: string, fix: string) => ({ problem: { code, observed, cause, fix } });
  let current = folder;
  try {
    for (const part of name.split("/")) {
      current = join(current, part);
      if (!followLinks && (await lstat(current)).isSymbolicLink()) {
        return problem("brief_file_refused", `${name} goes through a symbolic link.`, "A link can lead outside the brief's folder.", "Copy the real file into the brief's folder");
      }
    }
    const facts = await stat(current);
    if (!facts.isFile()) return problem("brief_file_refused", `${name} is not a regular file.`, "Only regular files are read.", "Name a file");
    if (facts.size > MAX_BYTES) return problem("brief_file_refused", `${name} has ${facts.size} bytes.`, `A file has at most ${MAX_BYTES} bytes (5 MB).`, "Make the file smaller");
    return { bytes: await readFile(current) };
  } catch (error) {
    const reason = (error as NodeJS.ErrnoException).code;
    return reason === "ENOENT" || reason === "ENOTDIR"
      ? problem("brief_file_missing", `${name} does not exist.`, "The named file must exist next to the brief.", "Add the file or correct its name")
      : problem("brief_file_unreadable", `${name} cannot be read (${reason ?? "unknown error"}).`, "The operating system refused to read the file.", "Use a shorter file name, or check the file's permissions");
  }
}

/** Decodes UTF-8, with or without a byte-order mark. */
export function decode(bytes: Buffer): string | undefined {
  try { return new TextDecoder("utf-8", { fatal: true }).decode(bytes); } catch { return undefined; }
}
