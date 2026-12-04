// Filesystem reader for a built static site, used by the Node runtime's static branch.

import { readFile, realpath, stat } from "node:fs/promises";
import { join, normalize, resolve, sep } from "node:path";

import { contentTypeFor, type StaticAssetReader } from "./security.js";

const SPA_FALLBACK_DOCUMENT = "spa-fallback.html";

class StaticAssetEscapeError extends Error {
  constructor(relative: string) {
    super(`static_asset_escapes_root:${relative}`);
  }
}

/** Read files below `distDir` (path-traversal safe; null for a missing file or a directory). */
export function createDistStaticReader(distDir: string): StaticAssetReader {
  const root = resolve(distDir);
  const rootPrefix = root.endsWith(sep) ? root : root + sep;
  const safe = (relative: string): string | null => {
    const full = normalize(join(root, relative));
    return full === root || full.startsWith(rootPrefix) ? full : null;
  };
  const resolveVerifiedRealPath = async (full: string): Promise<string | null> => {
    const [realRoot, realFull] = await Promise.all([realpath(root), realpath(full)]);
    const realRootPrefix = realRoot.endsWith(sep) ? realRoot : realRoot + sep;
    return realFull === realRoot || realFull.startsWith(realRootPrefix) ? realFull : null;
  };
  const readIndexDocument = async (relative: string): Promise<Buffer> => {
    const full = safe(relative);
    if (!full) throw new StaticAssetEscapeError(relative);
    const realFull = await resolveVerifiedRealPath(full);
    if (!realFull) throw new StaticAssetEscapeError(relative);
    return readFile(realFull);
  };
  return {
    async read(relative) {
      const full = safe(relative);
      if (!full) return null;
      try {
        const realFull = await resolveVerifiedRealPath(full);
        if (!realFull) return null;
        const info = await stat(realFull);
        if (!info.isFile()) return null;
        const body = await readFile(realFull);
        return { body, contentType: contentTypeFor(relative) };
      } catch {
        return null;
      }
    },
    async readIndex() {
      // Prefer the client fallback document; a build without a pre-render step has only
      // index.html, which then serves as the fallback.
      try {
        const body = await readIndexDocument(SPA_FALLBACK_DOCUMENT);
        return { body, contentType: "text/html; charset=utf-8" };
      } catch (error) {
        if (error instanceof StaticAssetEscapeError) throw error;
        const body = await readIndexDocument("index.html");
        return { body, contentType: "text/html; charset=utf-8" };
      }
    },
  };
}
