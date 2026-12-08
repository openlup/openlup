import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { createRepositoryCorpus } from "./repo-corpus.mjs";
import { auditRepositoryInventory } from "./repo-inventory-check.mjs";

const temporary: string[] = [];
function newRepo() {
  const root = mkdtempSync(join(realpathSync(tmpdir()), "openlup-context-corpus-"));
  temporary.push(root);
  git(root, "init", "-q");
  return root;
}

function git(root: string, ...args: string[]) {
  return execFileSync("git", ["-C", root, ...args], { encoding: "utf8" }).trim();
}

function put(root: string, path: string, content: string | Buffer) {
  writeFileSync(join(root, path), content);
}

afterEach(() => {
  for (const root of temporary.splice(0)) rmSync(root, { force: true, recursive: true });
});

describe("repository search corpus", () => {
  it("accounts for unfamiliar text, complete spans and path-only entries", () => {
    const root = newRepo();
    mkdirSync(join(root, "a-new-domain"));
    put(root, "a-new-domain/text", Array.from({ length: 115 }, (_, index) => `line ${index + 1}`).join("\n"));
    put(root, "a-new-domain/test.x-unfamiliar", "unregistered witness\n");
    put(root, "doc.md", "# Owner\nfirst\n\x60\x60\x60ts\n# inside a fence\n\x60\x60\x60\n## Witness\nsecond\n");
    put(root, "new-binary", Buffer.from([255, 0, 147]));
    put(root, "big-file", Buffer.alloc(512 * 1024 + 1, 97));
    put(root, "lfs-ref", "version https://git-lfs.github.com/spec/v1\noid sha256:xyz\n");
    put(root, ".env.local", "SHOULD_NEVER_ENTER_THE_CORPUS=fixture\n");
    put(root, "empty-file", "\n");
    symlinkSync("/etc/hosts", join(root, "tracked-symlink"));
    git(root, "add", ".");

    const { entries } = createRepositoryCorpus(root).snapshot();
    const byPath = new Map(entries.map(entry => [entry.path, entry]));
    expect([...byPath.keys()]).toEqual(git(root, "ls-files").split("\n"));
    expect(byPath.get("a-new-domain/text")?.spans.map(span => [span.start, span.end]))
      .toEqual([[1, 36], [31, 66], [61, 96], [91, 115]]);
    expect(byPath.get("a-new-domain/test.x-unfamiliar")?.disposition).toBe("text");
    expect(byPath.get("doc.md")?.spans.map(span => [span.start, span.end]))
      .toEqual([[1, 5], [6, 7]]);
    expect([...byPath].filter(([, entry]) => !entry.spans.length).map(([path, entry]) => [path, entry.disposition]))
      .toEqual([
        [".env.local", "credential-path"],
        ["big-file", "oversized"],
        ["empty-file", "empty"],
        ["lfs-ref", "lfs-pointer"],
        ["new-binary", "binary"],
        ["tracked-symlink", "symlink"],
      ]);
    expect(JSON.stringify(entries)).not.toContain("SHOULD_NEVER_ENTER_THE_CORPUS");
    expect(auditRepositoryInventory(root, entries).trackedPaths).toBe(entries.length);
  });

  it("refreshes edited, staged, renamed and deleted files and includes untracked files only by request", () => {
    const root = newRepo();
    put(root, ".gitignore", "excluded/\n");
    put(root, "old.rc", "old behavior\n");
    put(root, "to-delete", "soon removed\n");
    git(root, "add", ".");
    const corpus = createRepositoryCorpus(root);
    const generation = corpus.snapshot();
    const before = generation.entries.find(entry => entry.path === "old.rc")!;
    expect(corpus.isCurrent(generation)).toBe(true);
    expect(corpus.verify(before)).toBe(true);
    put(root, "old.rc", "new behavior\n");
    expect(corpus.verify(before)).toBe(false);
    expect(corpus.isCurrent(generation)).toBe(false);
    const after = corpus.snapshot().entries.find(entry => entry.path === "old.rc")!;
    expect(after.spans[0].text).toBe("new behavior");
    expect(after.contentId).not.toBe(before.contentId);

    renameSync(join(root, "old.rc"), join(root, "renamed.rc"));
    rmSync(join(root, "to-delete"));
    put(root, "work-in-progress", "unstaged file\n");
    mkdirSync(join(root, "excluded"));
    put(root, "excluded/content", "ignored file\n");
    git(root, "add", "-A", "old.rc", "renamed.rc");

    const tracked = corpus.snapshot().entries.map(entry => [entry.path, entry.disposition]);
    expect(tracked).toEqual([[".gitignore", "text"], ["renamed.rc", "text"], ["to-delete", "missing"]]);
    const combined = corpus.snapshot({ includeWorkingFiles: true }).entries;
    expect(combined.map(entry => [entry.path, entry.tracked]))
      .toEqual([[".gitignore", true], ["renamed.rc", true], ["to-delete", true], ["work-in-progress", false]]);
    expect(combined).toEqual(createRepositoryCorpus(root).snapshot({ includeWorkingFiles: true }).entries);
  });

  it("refuses a raw Git filename that would alias a valid replacement-character filename", () => {
    const root = newRepo();
    const path = "record-\uFFFD";
    put(root, path, "valid UTF-8 filename\n");
    git(root, "add", "--", path);
    const corpus = createRepositoryCorpus(root);
    const valid = corpus.snapshot();
    expect(valid.entries).toMatchObject([{ path, disposition: "text" }]);
    expect(auditRepositoryInventory(root, valid.entries)).toEqual({ trackedPaths: 1, spanCount: 1 });

    const oid = git(root, "rev-parse", `:${path}`);
    const rawPath = Buffer.concat([Buffer.from("record-"), Buffer.from([255, 0])]);
    execFileSync("git", ["-C", root, "update-index", "-z", "--index-info"], {
      input: Buffer.concat([Buffer.from(`100644 ${oid}\t`), rawPath]),
    });
    expect(execFileSync("git", ["-C", root, "ls-files", "-z"]))
      .toEqual(Buffer.concat([Buffer.from(`${path}\0`), rawPath]));
    expect(() => corpus.snapshot()).toThrow("filename with invalid UTF-8 bytes");
    expect(() => corpus.isCurrent(valid)).toThrow("filename with invalid UTF-8 bytes");
    expect(() => auditRepositoryInventory(root, valid.entries)).toThrow("filename with invalid UTF-8 bytes");
  });

  it("preserves literal BOM, Unicode and POSIX filename characters", () => {
    const root = newRepo();
    const trackedPath = "record-\t\n\\\uFFFD";
    const workingPath = "\uFEFFdraft";
    put(root, trackedPath, "tracked text\n");
    git(root, "add", "--", trackedPath);
    put(root, workingPath, "untracked text\n");

    const corpus = createRepositoryCorpus(root);
    const tracked = corpus.snapshot();
    expect(tracked.entries).toMatchObject([{ path: trackedPath, disposition: "text", spans: [{ path: trackedPath }] }]);
    expect(auditRepositoryInventory(root, tracked.entries)).toEqual({ trackedPaths: 1, spanCount: 1 });
    expect(corpus.snapshot({ includeWorkingFiles: true }).entries).toMatchObject([
      { path: trackedPath, disposition: "text" },
      { path: workingPath, disposition: "text", spans: [{ path: workingPath }] },
    ]);
  });

  it("runs the ordinary PR audit on a tree with only a previously unknown directory", () => {
    const root = newRepo();
    mkdirSync(join(root, "future-domain"));
    put(root, "future-domain/a new implementation", "a safe extensionless file\n");
    git(root, "add", "future-domain");
    const audit = fileURLToPath(new URL("./repo-inventory-check.mjs", import.meta.url));
    expect(execFileSync(process.execPath, [audit], { cwd: root, encoding: "utf8" }))
      .toContain("reconciled 1 tracked paths and 1 eligible spans");
  });

  it("refuses a silent exclusion of ordinary text for every path-only disposition", () => {
    const root = newRepo();
    mkdirSync(join(root, "future-domain"));
    put(root, "future-domain/implementation", "ordinary eligible authored text\n");
    git(root, "add", "future-domain");
    const { entries: [ordinary] } = createRepositoryCorpus(root).snapshot();
    expect(() => auditRepositoryInventory(root, [{ ...ordinary, lineCount: 0, spans: [] }]))
      .toThrow("Missing eligible lines");
    for (const disposition of ["binary", "empty", "oversized", "credential-path", "credential-content",
      "local-artifact", "lfs-pointer", "missing", "sparse", "symlink-ancestor", "symlink", "nonregular", "submodule", "unrecognized"]) {
      expect(() => auditRepositoryInventory(root, [{ ...ordinary, disposition, spans: [] }]))
        .toThrow(`Unexplained ${disposition} disposition`);
    }
  });

  it("rejects indexed exclusions, unbounded spans and citations from another path", () => {
    const root = newRepo();
    const lines = Array.from({ length: 100 }, (_, index) => `eligible line ${index + 1}`);
    put(root, "implementation", `${lines.join("\n")}\n`);
    put(root, ".env.fixture", "SYNTHETIC=true\n");
    put(root, "binary", Buffer.from([0]));
    git(root, "add", ".");
    const { entries } = createRepositoryCorpus(root).snapshot();
    const replace = (path: string, change: (entry: typeof entries[number]) => typeof entries[number]) =>
      entries.map(entry => entry.path === path ? change(entry) : entry);

    expect(() => auditRepositoryInventory(root, replace(".env.fixture", entry => ({ ...entry, disposition: "text" }))))
      .toThrow("Ineligible text path");
    expect(() => auditRepositoryInventory(root, replace("binary", entry => ({ ...entry, disposition: "text" }))))
      .toThrow("Ineligible text bytes");
    expect(() => auditRepositoryInventory(root, replace("implementation", entry => ({
      ...entry, spans: [{ ...entry.spans[0], end: 100, text: lines.join("\n") }],
    })))).toThrow("Invalid or discontinuous span");
    expect(() => auditRepositoryInventory(root, replace("implementation", entry => ({
      ...entry, spans: [{ ...entry.spans[0], path: "another-path" }, ...entry.spans.slice(1)],
    })))).toThrow("Invalid span provenance");
    expect(() => auditRepositoryInventory(root, replace("implementation", entry => ({
      ...entry, spans: [{ ...entry.spans[0], text: "different content" }, ...entry.spans.slice(1)],
    })))).toThrow("Span does not match working file");
  });

  it("reports a partial read without indexing bytes from the incomplete file", () => {
    const root = newRepo();
    put(root, "implementation", "ordinary text with a partial read\n");
    git(root, "add", ".");
    const corpusModule = new URL("./repo-corpus.mjs", import.meta.url).href;
    const script = `
      import { createRequire, syncBuiltinESMExports } from "node:module";
      const { createRepositoryCorpus } = await import(${JSON.stringify(corpusModule)});
      const fs = createRequire(import.meta.url)("node:fs");
      fs.readSync = () => 0;
      syncBuiltinESMExports();
      console.log(JSON.stringify(createRepositoryCorpus(process.cwd()).snapshot().entries));
    `;
    const entries = JSON.parse(execFileSync(process.execPath, ["--input-type=module", "-e", script], {
      cwd: root, encoding: "utf8",
    }));
    expect(entries).toMatchObject([{ path: "implementation", disposition: "changed-during-read", spans: [] }]);
  });

  it("does not enter a tracked file's symlinked ancestor", () => {
    const root = newRepo();
    const other = newRepo();
    mkdirSync(join(root, "tracked"));
    put(root, "tracked/owner", "inside fixture\n");
    put(other, "owner", "outside fixture\n");
    git(root, "add", ".");
    const corpus = createRepositoryCorpus(root);
    const original = corpus.snapshot().entries[0];
    rmSync(join(root, "tracked"), { recursive: true });
    symlinkSync(other, join(root, "tracked"));
    expect(corpus.verify(original)).toBe(false);
    expect(corpus.snapshot().entries[0]).toMatchObject({ disposition: "symlink-ancestor", spans: [] });
  });
});
