import { isUtf8 } from "node:buffer";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { accessSync, closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync, statSync } from "node:fs";
import { basename, delimiter, dirname, isAbsolute, join, parse, relative, sep } from "node:path";
import { env as processEnvironment, platform } from "node:process";

export const corpusPolicyVersion = 1;
export const maxFileBytes = 512 * 1024;
export const maxSpanLines = 36;
const overlap = 6;
const decoder = new TextDecoder("utf-8", { fatal: true });
export function runRepositoryGit(root, args) {
  return runRepositoryGitBytes(root, args).toString("utf8");
}

export function runRepositoryGitBytes(root, args) {
  // Resolve checkout and index identity from disk, even with ambient Git overrides.
  const windows = platform === "win32";
  const variables = Object.entries(processEnvironment);
  const pathName = windows ? variables.find(([name]) => name.toUpperCase() === "PATH")?.[0] ?? "PATH" : "PATH";
  const env = Object.fromEntries(variables.filter(([name]) => !(windows && name.toUpperCase() === "PATH") && !name.toUpperCase().startsWith("GIT_")));
  const searchPath = processEnvironment[pathName] ?? (windows ? "" : "/usr/bin:/bin");
  const directories = searchPath.split(delimiter)
    .map(directory => windows ? directory.replace(/^"([^"]+)"$/u, "$1") : directory)
    .filter(directory => isAbsolute(directory) && (!windows || parse(directory).root.length > 1));
  const filename = windows ? "git.exe" : "git";
  for (const directory of directories) {
    const binary = directory.endsWith(sep) ? directory + filename : directory + sep + filename;
    try {
      accessSync(binary, constants.X_OK);
      if (!statSync(binary).isFile()) continue;
    } catch {
      continue;
    }
    return execFileSync(binary, ["-C", root, ...args], {
      maxBuffer: 32 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"],
      env: { ...env, PATH: directories.join(delimiter) },
    });
  }
  throw Object.assign(new Error("Repository lookup requires Git. Add the absolute directory containing Git to PATH."), {
    code: "OPENLUP_REPOSITORY_GIT_NOT_FOUND",
  });
}

function readInventoryListing(root, args) {
  const listing = runRepositoryGitBytes(root, args);
  if (!isUtf8(listing)) {
    throw new Error("Git inventory contains a filename with invalid UTF-8 bytes. Rename it to a valid UTF-8 path or remove it from the selected inventory, then retry.");
  }
  return listing.toString("utf8").split("\0");
}

function collectInventory(root, includeWorkingFiles) {
  const members = new Map();
  for (const row of readInventoryListing(root, ["ls-files", "-t", "--stage", "-z"])) {
    if (!row) continue;
    const tab = row.indexOf("\t");
    const path = row.slice(tab + 1);
    const [tag, mode, oid, stage] = row.slice(0, tab).split(" ");
    members.set(path, { path, tracked: true, mode, oid, sparse: tag === "S", conflicted: stage !== "0" });
  }
  if (includeWorkingFiles) {
    for (const path of readInventoryListing(root, ["ls-files", "--others", "--exclude-standard", "-z"])) {
      if (path && !members.has(path)) members.set(path, { path, tracked: false });
    }
  }
  return members;
}

function readRevision(root) {
  try {
    return runRepositoryGit(root, ["rev-parse", "--verify", "--quiet", "HEAD"]).trim();
  } catch (error) {
    if (error.status === 1) return null;
    throw error;
  }
}

function credentialPath(path) {
  const name = basename(path).toLowerCase();
  return /^(?:\.env(?:\.|$)|\.npmrc$|\.netrc$|\.pypirc$|\.git-credentials$|id_(?:rsa|dsa|ecdsa|ed25519)$|credentials(?:\.json|\.ini|\.ya?ml)?$)/u.test(name)
    || /\.(?:key|pem|pfx|p12|keystore)$/u.test(name)
    || path.split("/").some(part => [".aws", ".gnupg", ".ssh"].includes(part));
}

function exclusion(path) {
  if (credentialPath(path)) return "credential-path";
  if (path.split("/").some(part => [".git", ".context", ".codex", "node_modules", ".cache", ".turbo", ".next", "coverage", "dist"].includes(part))) {
    return "local-artifact";
  }
  return undefined;
}

function classifyRole(path) {
  if (/^(?:docs\/(?:evidence|plans)\/|docs\/platform\/(?:evidence|plans)\/)|(?:^|\/)(?:CHANGELOG[^/]*\.md|v\d[^/]*\.md)$/iu.test(path)) return "history";
  if (/^(?:examples\/neutral-store\/release-inputs\/)|(?:^|\/)(?:package-lock\.json|.+\.generated\.[^/]+|.+\.api\.md)$/u.test(path)) return "generated";
  if (/(?:^|\/)(?:test|tests|smoke|__tests__)(?:\/|$)|\.(?:test|spec)\.[^/]+$/u.test(path)) return "test";
  if (/\.sql$/iu.test(path)) return "sql";
  if (/\.(?:md|mdx|rst)$/iu.test(path)) return "documentation";
  if (/^\.github\/(?:workflows|actions)\//u.test(path)) return "workflow";
  if (/\.(?:json|jsonc|ya?ml|toml|ini)$/iu.test(path)) return "configuration";
  return "source";
}

function stamp(stat) {
  return [stat.dev, stat.ino, stat.size, stat.ctimeNs, stat.mtimeNs, stat.mode].join(":");
}

function existsWithin(root, path) {
  const child = relative(root, path);
  return Boolean(child) && child !== ".." && !child.startsWith(`..${sep}`);
}

function ordinaryParent(root, parent, parents) {
  if (parent === root) return true;
  if (parents.has(parent)) return parents.get(parent);
  const ordinary = ordinaryParent(root, dirname(parent), parents) && lstatSync(parent).isDirectory();
  parents.set(parent, ordinary);
  return ordinary;
}

function inspectPath(root, path, parents) {
  const file = join(root, path);
  if (!existsWithin(root, file)) return { disposition: "outside-worktree" };
  const parent = dirname(file);
  if (!ordinaryParent(root, parent, parents)) return { disposition: "symlink-ancestor" };
  const stat = lstatSync(file, { bigint: true });
  const fingerprint = stamp(stat);
  if (stat.isSymbolicLink()) return { disposition: "symlink", stamp: fingerprint };
  if (!stat.isFile()) return { disposition: "nonregular", stamp: fingerprint };
  if (stat.size > maxFileBytes) return { disposition: "oversized", stamp: fingerprint };
  return { file, stat, stamp: fingerprint };
}

function readBounded(file, expected) {
  const handle = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    if (stamp(fstatSync(handle, { bigint: true })) !== expected.stamp) return undefined;
    if (realpathSync(dirname(file)) !== dirname(file)) return undefined;
    const bytes = Buffer.alloc(Number(expected.stat.size));
    let offset = 0;
    while (offset < bytes.length) {
      const read = readSync(handle, bytes, offset, bytes.length - offset, offset);
      if (!read) return undefined;
      offset += read;
    }
    if (stamp(fstatSync(handle, { bigint: true })) !== expected.stamp) return undefined;
    if (stamp(lstatSync(file, { bigint: true })) !== expected.stamp) return undefined;
    return bytes;
  } finally {
    closeSync(handle);
  }
}

function headings(lines, path) {
  const sections = [{ start: 0, title: basename(path) }];
  if (!/\.mdx?$/iu.test(path)) return sections;
  let fence;
  for (const [index, line] of lines.entries()) {
    const marker = line.match(/^ {0,3}(`{3,}|~{3,})(.*)$/u);
    if (fence) {
      if (marker?.[1][0] === fence[0] && marker[1].length >= fence.length && !marker[2].trim()) fence = undefined;
      continue;
    }
    if (marker) {
      fence = marker[1];
      continue;
    }
    const heading = line.match(/^ {0,3}#{1,6}\s+(.+)$/u);
    if (heading) {
      if (index === 0) sections[0].title = heading[1];
      else sections.push({ start: index, title: heading[1] });
    }
  }
  return sections;
}

function chunkText(text, member, role, contentId) {
  const lines = text.split(/\r?\n/u);
  if (lines.at(-1) === "") lines.pop();
  const sections = headings(lines, member.path);
  const spans = [];
  for (const [sectionIndex, section] of sections.entries()) {
    const sectionEnd = sections[sectionIndex + 1]?.start ?? lines.length;
    for (let offset = section.start; offset < sectionEnd; offset += maxSpanLines - overlap) {
      const end = Math.min(sectionEnd, offset + maxSpanLines);
      const start = offset + 1;
      spans.push({ path: member.path, tracked: member.tracked, role, contentId, id: JSON.stringify([member.path, contentId, start, end]), start, end, title: section.title, text: lines.slice(offset, end).join("\n") });
      if (end === sectionEnd) break;
    }
  }
  return spans;
}

// Spans overlap for lexical context. A source line has a single address.
export function* repositoryLines(entry) {
  let consumedThrough = 0;
  for (const span of entry.spans) {
    for (const [offset, line] of span.text.split("\n").entries()) {
      const number = span.start + offset;
      if (number <= consumedThrough) continue;
      consumedThrough = number;
      yield { line, number, span };
    }
  }
}

function classifyBytes(bytes, member, role) {
  let text;
  try {
    text = decoder.decode(bytes);
  } catch {
    return { disposition: "binary" };
  }
  if (/[\u0000-\u0008\u000e-\u001f]/u.test(text)) return { disposition: "binary" };
  if (/^version https:\/\/git-lfs\.github\.com\/spec\/v1\r?\n/u.test(text)) return { disposition: "lfs-pointer" };
  if (/^[ \t]*-----BEGIN (?:(?:RSA|DSA|EC|OPENSSH|ENCRYPTED) PRIVATE KEY|PGP PRIVATE KEY BLOCK|PRIVATE KEY)-----[ \t]*\r?$/mu.test(text)) {
    return { disposition: "credential-content" };
  }
  if (!text.trim()) return { disposition: "empty" };
  const contentId = createHash("sha256").update(bytes).digest("hex");
  const lineCount = text.split("\n").length - Number(text.endsWith("\n"));
  return { disposition: "text", contentId, lineCount, spans: chunkText(text, member, role, contentId) };
}

function materialize(root, member, previous, parents) {
  const { path, tracked, mode, sparse, conflicted } = member;
  const entry = { path, tracked, role: previous?.role ?? classifyRole(path), spans: [] };
  if (conflicted) return { ...entry, disposition: "unmerged" };
  try {
    const inspected = inspectPath(root, path, parents);
    const disposition = (mode === "160000" ? "submodule" : undefined) ?? exclusion(path) ?? inspected.disposition;
    if (disposition) return { ...entry, disposition, stamp: inspected.stamp };
    if (previous?.stamp === inspected.stamp && previous.tracked === tracked) return previous;
    const bytes = readBounded(inspected.file, inspected);
    if (!bytes) return { ...entry, disposition: "changed-during-read" };
    return { ...entry, stamp: inspected.stamp, ...classifyBytes(bytes, member, entry.role) };
  } catch (error) {
    if (error.code === "ENOENT") {
      const disposition = mode === "160000" ? "submodule" : sparse ? "sparse" : "missing";
      return { ...entry, disposition };
    }
    return { ...entry, disposition: "read-failed" };
  }
}

export function readRepositoryBytes(root, path) {
  const inspected = inspectPath(root, path, new Map());
  return inspected.file && readBounded(inspected.file, inspected);
}

export function createRepositoryCorpus(root) {
  if (realpathSync(root) !== root || runRepositoryGit(root, ["rev-parse", "--show-toplevel"]).trim() !== root) {
    throw new Error("Repository corpus requires the resolved worktree root");
  }
  let previous = new Map();
  function snapshot({ includeWorkingFiles = false } = {}) {
    const revision = readRevision(root);
    const members = collectInventory(root, includeWorkingFiles);
    const parents = new Map();
    const entries = Array.from(members.values(), member => materialize(root, member, previous.get(member.path), parents));
    previous = new Map(entries.map(entry => [entry.path, entry]));
    return { root, revision, includesWorkingFiles: includeWorkingFiles, corpusPolicyVersion, entries, members };
  }
  function isCurrent(snapshot) {
    if (readRevision(root) !== snapshot.revision) return false;
    const members = collectInventory(root, snapshot.includesWorkingFiles);
    if (members.size !== snapshot.members.size) return false;
    const parents = new Map();
    for (const entry of snapshot.entries) {
      const member = members.get(entry.path);
      const old = snapshot.members.get(entry.path);
      if (member?.tracked !== old.tracked || member.conflicted !== old.conflicted ||
          member.mode !== old.mode || member.oid !== old.oid || member.sparse !== old.sparse) return false;
      const current = materialize(root, member, entry, parents);
      if (current.stamp !== entry.stamp || current.disposition !== entry.disposition) return false;
    }
    return true;
  }
  function verify(entry) {
    if (!entry.stamp) return entry.disposition === "submodule";
    try {
      return inspectPath(root, entry.path, new Map()).stamp === entry.stamp;
    } catch {
      return false;
    }
  }
  return { snapshot, isCurrent, verify };
}
