// Filesystem adapter for the platform-runtime BlobStoragePort.
//
// Stores blobs as plain files under a root directory and serves them through a configurable
// public base URL (e.g. a static file server / nginx in a self-hosted node-postgres bundle).
// This is the credential-free adapter the per-adapter contract test runs against in CI.

import { promises as fs } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import type { BlobStoragePort } from "@openlup/core/platform-runtime";

import { assertSafeBlobKey } from "./assertSafeBlobKey.js";

export interface FilesystemBlobOptions {
  /** Absolute root directory blobs are written under. */
  root: string;
  /** Base URL prefix for urlFor()/upload() result URLs. No trailing slash required. */
  baseUrl: string;
}

function isWithinRoot(candidate: string, base: string): boolean {
  const prefix = base.endsWith(sep) ? base : base + sep;
  return candidate === base || candidate.startsWith(prefix);
}

async function lstatOrNull(targetPath: string) {
  try {
    return await fs.lstat(targetPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

export function createFilesystemBlobStorage(options: FilesystemBlobOptions): BlobStoragePort {
  const root = resolve(options.root);
  const baseUrl = options.baseUrl.replace(/\/$/, "");

  const resolveUnderRoot = (rawKey: string): string => {
    const target = resolve(root, normalizeKey(rawKey));
    if (!isWithinRoot(target, root)) {
      throw new Error(`filesystem_blob_key_escapes_root:${rawKey}`);
    }
    return target;
  };

  const pathFor = (key: string): string => {
    const target = resolveUnderRoot(key);
    assertSafeBlobKey(key);
    return target;
  };

  const assertRealWithinRoot = async (targetPath: string, keyForError: string): Promise<string> => {
    const [realRoot, realTarget] = await Promise.all([fs.realpath(root), fs.realpath(targetPath)]);
    if (!isWithinRoot(realTarget, realRoot)) {
      throw new Error(`filesystem_blob_key_escapes_root:${keyForError}`);
    }
    return realTarget;
  };

  const assertExistingAncestorsWithinRoot = async (
    targetDir: string,
    keyForError: string,
  ): Promise<boolean> => {
    let current = targetDir;
    while (true) {
      const info = await lstatOrNull(current);
      if (info) {
        try {
          await assertRealWithinRoot(current, keyForError);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === "ENOENT" && info.isSymbolicLink()) {
            throw new Error(`filesystem_blob_key_escapes_root:${keyForError}`);
          }
          throw error;
        }
        return true;
      }
      if (current === root) return false;
      const parent = dirname(current);
      if (parent === current) return false;
      current = parent;
    }
  };

  return {
    urlFor(key: string): string {
      const normalized = normalizeKey(key);
      assertSafeBlobKey(normalized);
      return `${baseUrl}/${normalized}`;
    },

    async upload(key, data, _opts) {
      const filePath = pathFor(key);
      const dir = dirname(filePath);
      const rootExists = await assertExistingAncestorsWithinRoot(dir, key);
      if (!rootExists) {
        await fs.mkdir(root, { recursive: true });
      }
      const existingTarget = await lstatOrNull(filePath);
      if (existingTarget?.isSymbolicLink()) {
        throw new Error(`filesystem_blob_key_escapes_root:${key}`);
      }
      await fs.mkdir(dir, { recursive: true });
      await assertRealWithinRoot(dir, key);
      const targetAfterMkdir = await lstatOrNull(filePath);
      if (targetAfterMkdir?.isSymbolicLink()) {
        throw new Error(`filesystem_blob_key_escapes_root:${key}`);
      }
      await fs.writeFile(filePath, data);
      return { url: this.urlFor(key), pathname: key };
    },

    async exists(key) {
      const filePath = pathFor(key);
      try {
        const rootExists = await assertExistingAncestorsWithinRoot(dirname(filePath), key);
        if (!rootExists) return false;
        const targetInfo = await lstatOrNull(filePath);
        if (!targetInfo) return false;
        const realTarget = await assertRealWithinRoot(filePath, key);
        await fs.access(realTarget);
        return true;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
        // A key that escapes the root is a caller error, not an unavailable store.
        if (error instanceof Error && error.message.startsWith("filesystem_blob_key_escapes_root")) throw error;
        throw new Error("blob_exists_unavailable", { cause: error });
      }
    },

    async read(key) {
      const target = pathFor(key);
      let realTarget: string;
      try {
        realTarget = await assertRealWithinRoot(target, key);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
        throw error;
      }
      try {
        const bytes = await fs.readFile(realTarget);
        return new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
        throw error;
      }
    },

    async delete(keyOrUrl) {
      const key = stripBaseUrl(keyOrUrl, baseUrl);
      const filePath = pathFor(key);
      const rootExists = await assertExistingAncestorsWithinRoot(dirname(filePath), key);
      if (!rootExists) return;
      const targetInfo = await lstatOrNull(filePath);
      if (!targetInfo) return;
      try {
        await assertRealWithinRoot(filePath, key);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT" && targetInfo.isSymbolicLink()) {
          throw new Error(`filesystem_blob_key_escapes_root:${key}`);
        }
        throw error;
      }
      await fs.rm(filePath, { force: true });
    },

    async list(prefix) {
      let dir = root;
      let keyForError = "";
      if (prefix) {
        const trimmed = prefix.endsWith("/") ? prefix.slice(0, -1) : prefix;
        if (trimmed.length > 0) {
          assertSafeBlobKey(trimmed);
          dir = resolveUnderRoot(trimmed);
          keyForError = prefix;
        }
      }
      const rootExists = await assertExistingAncestorsWithinRoot(dir, keyForError);
      if (!rootExists) return { keys: [] };
      const keys = await walk(dir).catch((error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return [];
        throw error;
      });
      return {
        keys: keys.map((absolute) => relative(root, absolute).split(sep).join("/")).sort(),
      };
    },
  };
}

function normalizeKey(key: string): string {
  return key.replace(/^\/+/, "");
}

function stripBaseUrl(keyOrUrl: string, baseUrl: string): string {
  return keyOrUrl.startsWith(`${baseUrl}/`) ? keyOrUrl.slice(baseUrl.length + 1) : keyOrUrl;
}

async function walk(dir: string): Promise<string[]> {
  const entries = await fs.readdir(dir, { withFileTypes: true });
  const out: string[] = [];
  for (const entry of entries) {
    if (entry.isSymbolicLink()) continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...(await walk(full)));
    else if (entry.isFile()) out.push(full);
  }
  return out;
}
