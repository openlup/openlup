import { isUtf8 } from "node:buffer";
import assert from "node:assert/strict";
import { lstatSync, realpathSync } from "node:fs";
import { basename, join } from "node:path";
import { pathToFileURL } from "node:url";
import { createRepositoryCorpus, maxFileBytes, maxSpanLines, readRepositoryBytes, runRepositoryGit, runRepositoryGitBytes } from "./repo-corpus.mjs";

function pathState(root, path) {
  const parts = path.split("/");
  let current = root;
  for (const [index, part] of parts.entries()) {
    current = join(current, part);
    try {
      const stat = lstatSync(current);
      if (index === parts.length - 1) return { stat };
      if (!stat.isDirectory()) return { blockedAncestor: true };
    } catch (error) {
      if (error.code === "ENOENT") return { missing: true };
      throw error;
    }
  }
  throw new Error("Cannot inspect an empty repository path");
}

function knownCredentialPath(path) {
  const name = basename(path).toLowerCase();
  const exactNames = [".env", ".npmrc", ".netrc", ".pypirc", ".git-credentials", "id_rsa", "id_dsa", "id_ecdsa", "id_ed25519",
    "credentials", "credentials.json", "credentials.ini", "credentials.yml", "credentials.yaml"];
  const keyExtensions = [".key", ".pem", ".pfx", ".p12", ".keystore"];
  return exactNames.includes(name) || name.startsWith(".env.") || keyExtensions.some(extension => name.endsWith(extension))
    || path.split("/").some(part => [".aws", ".gnupg", ".ssh"].includes(part));
}

function localArtifactPath(path) {
  return path.split("/").some(part => [".git", ".context", ".codex", "node_modules", ".cache", ".turbo", ".next", "coverage", "dist"].includes(part));
}

function recognizedPrivateKey(text) {
  const pemLabels = ["PRIVATE KEY", "RSA PRIVATE KEY", "DSA PRIVATE KEY", "EC PRIVATE KEY", "OPENSSH PRIVATE KEY", "ENCRYPTED PRIVATE KEY", "PGP PRIVATE KEY BLOCK"];
  return text.split(/[\r\n\u2028\u2029]/u)
    .some(line => pemLabels.some(label => line.replace(/^[ \t]+|[ \t]+$/gu, "") === `-----BEGIN ${label}-----`));
}

function independentlyClassify(bytes) {
  if (!isUtf8(bytes) || bytes.some(byte => byte < 32 && (byte < 9 || byte > 13))) return { disposition: "binary" };
  const text = bytes.toString("utf8").replace(/^\uFEFF/u, "");
  const lines = text.split(/\r?\n/u);
  if (lines.length > 1 && lines[0] === "version https://git-lfs.github.com/spec/v1") return { disposition: "lfs-pointer" };
  if (recognizedPrivateKey(text)) return { disposition: "credential-content" };
  if (!text.trim()) return { disposition: "empty" };
  if (lines.at(-1) === "") lines.pop();
  return { disposition: "text", lines };
}

function justifyDisposition(root, entry, mode) {
  const { path, disposition } = entry;
  switch (disposition) {
    case "submodule":
      return mode === "160000";
    case "credential-path":
      return knownCredentialPath(path);
    case "local-artifact":
      return localArtifactPath(path);
    case "missing":
    case "sparse":
      return pathState(root, path).missing;
    case "symlink-ancestor":
      return pathState(root, path).blockedAncestor;
    case "symlink":
      return pathState(root, path).stat?.isSymbolicLink();
    case "nonregular": {
      const { stat } = pathState(root, path);
      return stat && !stat.isFile() && !stat.isSymbolicLink();
    }
    case "oversized":
      return pathState(root, path).stat?.size > maxFileBytes;
    case "binary":
    case "empty":
    case "credential-content":
    case "lfs-pointer": {
      const bytes = readRepositoryBytes(root, path);
      return Boolean(bytes) && independentlyClassify(bytes).disposition === disposition;
    }
    default:
      return false;
  }
}

export function auditRepositoryInventory(root, entries) {
  const inventory = runRepositoryGitBytes(root, ["ls-files", "--format=%(objectmode)%x09%(path)", "-z"]);
  assert(isUtf8(inventory), "Git audit inventory contains a filename with invalid UTF-8 bytes. Rename or remove that tracked path, then retry.");
  const paths = new Map(inventory.toString("utf8").split("\0").filter(Boolean).map(row => [row.slice(row.indexOf("\t") + 1), row.slice(0, row.indexOf("\t"))]));
  let spanCount = 0;
  for (const entry of entries) {
    const mode = paths.get(entry.path);
    assert(paths.delete(entry.path), `Unexpected or duplicate inventory path: ${entry.path}`);
    assert(entry.tracked, `Untracked inventory entry: ${entry.path}`);
    if (entry.disposition !== "text") {
      assert(justifyDisposition(root, entry, mode), `Unexplained ${entry.disposition} disposition: ${entry.path}`);
      assert.equal(entry.spans.length, 0, `Non-text entry contains spans: ${entry.path}`);
      continue;
    }
    assert(mode !== "160000" && !knownCredentialPath(entry.path) && !localArtifactPath(entry.path),
      `Ineligible text path: ${entry.path}`);
    const bytes = readRepositoryBytes(root, entry.path);
    assert(bytes, `Could not independently verify text span coverage: ${entry.path}`);
    const { disposition, lines } = independentlyClassify(bytes);
    assert.equal(disposition, "text", `Ineligible text bytes: ${entry.path}`);
    let covered = 0;
    for (const span of entry.spans) {
      assert(span.path === entry.path && span.tracked === true,
        `Invalid span provenance in ${entry.path} at line ${span.start}`);
      assert(Number.isInteger(span.start) && Number.isInteger(span.end) &&
        span.start > 0 && span.start <= covered + 1 && span.end > covered &&
        span.end <= lines.length && span.end - span.start + 1 <= maxSpanLines,
      `Invalid or discontinuous span in ${entry.path} at line ${span.start}`);
      assert(span.text === lines.slice(span.start - 1, span.end).join("\n"),
        `Span does not match working file ${entry.path} at line ${span.start}`);
      covered = span.end;
    }
    assert.equal(covered, lines.length, `Missing eligible lines in ${entry.path}`);
    assert.equal(entry.lineCount, lines.length, `Incorrect line count in ${entry.path}`);
    spanCount += entry.spans.length;
  }
  assert.equal(paths.size, 0, `Missing inventory paths: ${[...paths.keys()].slice(0, 5).join(", ")}`);
  return { trackedPaths: entries.length, spanCount };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const root = realpathSync(runRepositoryGit(process.cwd(), ["rev-parse", "--show-toplevel"]).trim());
  const { entries } = createRepositoryCorpus(root).snapshot();
  const { trackedPaths, spanCount } = auditRepositoryInventory(root, entries);
  console.log(`Repository context inventory reconciled ${trackedPaths} tracked paths and ${spanCount} eligible spans.`);
}
