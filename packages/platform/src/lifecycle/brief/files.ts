import { lstat, readFile, stat } from "node:fs/promises";
import { join } from "node:path";

export const MAX_IMAGE_BYTES = 5_000_000;
/** Room for 500 products with every text at its longest in ASCII. Other characters take two to four bytes each, so fewer such products fit. */
export const MAX_TEXT_BYTES = 3_000_000;
export type FileProblem = { code: string; observed: string; cause: string; fix: string };

/** Reads one file below `folder`. Only the brief itself (`followLinks`) may be a symbolic link. */
export async function readInput(folder: string, name: string, maxBytes: number, followLinks = false): Promise<{ bytes: Buffer } | { problem: FileProblem }> {
  const problem = (code: string, observed: string, cause: string, fix: string) => ({ problem: { code, observed, cause, fix } });
  let current = folder;
  try {
    for (const part of name.split("/")) {
      current = join(current, part);
      if (!followLinks && (await lstat(current)).isSymbolicLink()) {
        return problem("brief_file_refused", "The path goes through a symbolic link.", "A link can lead outside the brief's folder.", "Copy the real file into the brief's folder");
      }
    }
    const facts = await stat(current);
    if (!facts.isFile()) return problem("brief_file_refused", "The path is not a regular file.", "Only regular files are read.", "Name a file");
    if (facts.size > maxBytes) return problem("brief_file_refused", `The file has ${facts.size} bytes.`, `This file has at most ${maxBytes} bytes.`, "Make the file smaller");
    return { bytes: await readFile(current) };
  } catch (error) {
    const reason = (error as NodeJS.ErrnoException).code;
    return reason === "ENOENT" || reason === "ENOTDIR"
      ? problem("brief_file_missing", "The file does not exist.", "The check reads the brief and each file that it names, from the folder of the brief.", "Add the file or correct its name")
      : problem("brief_file_unreadable", `The file cannot be read (${reason ?? "unknown error"}).`, "The operating system refused to read the file.", "Use a shorter file name, or check the file's permissions");
  }
}

/** Decodes UTF-8, with or without a byte-order mark. */
export function decode(bytes: Buffer): string | undefined {
  try { return new TextDecoder("utf-8", { fatal: true }).decode(bytes); } catch { return undefined; }
}
