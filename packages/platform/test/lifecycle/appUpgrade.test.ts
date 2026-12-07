import { promises as fs } from "node:fs";
import { execFile, spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AppUpgradeConflictError,
  applyAppUpgrade,
  planAppUpgrade,
  type AppUpgradeInput,
  type AppVersionSnapshot,
} from "../../src/lifecycle/appUpgrade.js";

const temporary: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(temporary.splice(0).map(root => fs.rm(root, { recursive: true, force: true })));
});
async function scratch() {
  const root = await fs.mkdtemp(join(tmpdir(), "openlup-app-upgrade-"));
  temporary.push(root);
  return fs.realpath(root);
}
async function put(root: string, path: string, content: string | Buffer) {
  await fs.mkdir(dirname(join(root, path)), { recursive: true });
  await fs.writeFile(join(root, path), content);
}
async function tree(root: string) {
  const result: Record<string, string> = {};
  async function visit(directory: string, prefix = "") {
    for (const name of (await fs.readdir(directory)).sort()) {
      const path = prefix ? `${prefix}/${name}` : name;
      const absolute = join(root, path), stat = await fs.lstat(absolute);
      result[path] = stat.isSymbolicLink() ? `link:${await fs.readlink(absolute)}` : stat.isDirectory() ? "directory" : (await fs.readFile(absolute)).toString("hex");
      if (stat.isDirectory()) await visit(absolute, path);
    }
  }
  await visit(root);
  return result;
}
function versions(): { from: AppVersionSnapshot; to: AppVersionSnapshot } {
  return {
    from: { version: "0.1.0", schema: { min: 1, max: 2 }, files: { "generated/entry.ts": "export const revision = 1;\n", "generated/remove.ts": "obsolete\n", "theme.css": "original theme\n" } },
    to: { version: "0.2.0", schema: { min: 1, max: 2 }, files: { "generated/entry.ts": "export const revision = 2;\n", "generated/new.ts": "new file\n", "theme.css": "original theme\n" } },
  };
}
async function fixture(): Promise<AppUpgradeInput> {
  const root = await scratch(), snapshots = versions();
  for (const [path, content] of Object.entries(snapshots.from.files)) await put(root, path, content);
  await put(root, "theme.css", "adopter theme\n");
  await put(root, "src/local-policy.ts", "export const localPolicy = true;\n");
  return { root, ...snapshots, schemaVersion: 1 };
}

describe("application scaffold upgrade", () => {
  it("plans without writes, upgrades only changed managed files and preserves customizations", async () => {
    const input = await fixture(), original = await tree(input.root);
    const plan = await planAppUpgrade(input);
    expect(await tree(input.root)).toEqual(original);
    expect(plan).toEqual({ fromVersion: "0.1.0", toVersion: "0.2.0", schemaVersion: 1, conflicts: [], files: [
      { path: "generated/entry.ts", action: "replace" },
      { path: "generated/new.ts", action: "create" },
      { path: "generated/remove.ts", action: "remove" },
      { path: "theme.css", action: "preserved" },
    ] });
    expect((await applyAppUpgrade(input)).applied).toEqual(["generated/entry.ts", "generated/new.ts", "generated/remove.ts"]);
    expect(await fs.readFile(join(input.root, "generated/entry.ts"), "utf8")).toBe(input.to.files["generated/entry.ts"]);
    expect(await fs.readFile(join(input.root, "generated/new.ts"), "utf8")).toBe(input.to.files["generated/new.ts"]);
    expect(await fs.readFile(join(input.root, "theme.css"), "utf8")).toBe("adopter theme\n");
    expect(await fs.readFile(join(input.root, "src/local-policy.ts"), "utf8")).toBe("export const localPolicy = true;\n");
    await expect(fs.stat(join(input.root, "generated/remove.ts"))).rejects.toMatchObject({ code: "ENOENT" });
    const completed = await tree(input.root);
    expect((await applyAppUpgrade(input)).applied).toEqual([]);
    expect(await tree(input.root)).toEqual(completed);
  });

  it("refuses every divergent touched path before any file or directory mutation", async () => {
    const input = await fixture();
    await put(input.root, "generated/entry.ts", "customized changed file\n");
    await put(input.root, "generated/remove.ts", "customized obsolete file\n");
    await put(input.root, "generated/new.ts", "adopter owns this collision\n");
    input.to.files = { ...input.to.files, "new-parent/new.ts": "must not be created\n" };
    const before = await tree(input.root), plan = await planAppUpgrade(input);
    expect(plan.conflicts.map(({ path }) => path)).toEqual(["generated/entry.ts", "generated/new.ts", "generated/remove.ts"]);
    await expect(applyAppUpgrade(input)).rejects.toBeInstanceOf(AppUpgradeConflictError);
    expect(await tree(input.root)).toEqual(before);
  });

  it("groups line endings across the tree and keeps the repair limited to matching bytes", async () => {
    const input = await fixture();
    const inventory = '{"schemaVersion":1,"owned":[],"generated":[],"managed":["ownership.json","lifecycle.mjs"]}';
    await put(input.root, "ownership.json", inventory);
    await put(input.root, "lifecycle.mjs", "");
    await put(input.root, "theme.css", "original theme\r\n");
    await put(input.root, "generated/entry.ts", "export const revision = 1;\r\n");
    await put(input.root, "generated/remove.ts", "obsolete\r\n");
    // Before newline-specific admission, both of these changed files were divergent.
    const plan = await planAppUpgrade(input);
    expect(plan.conflicts).toEqual([expect.objectContaining({
      code: "upgrade_line_endings", paths: ["generated/entry.ts", "generated/remove.ts"],
      observed: expect.any(String), cause: expect.any(String), fix: expect.any(String), recheck: expect.any(String),
    })]);
    await applyAppUpgrade({ ...input, restore: { lineEndings: true } });
    expect((await planAppUpgrade(input)).conflicts).toEqual([]);
    expect(await fs.readFile(join(input.root, "theme.css"), "utf8")).toBe("original theme\r\n");
  });

  it("plans and applies an ordinary host's explicit snapshots even with a local ownership.json", async () => {
    const root = await scratch();
    const inventory = '{"owned":["report.txt"],"ownedPrefixes":["reserved/"]}\n';
    await put(root, "ownership.json", inventory);
    await put(root, "report.txt", "before\n");
    await put(root, "reserved/theme.txt", "before\n");
    await put(root, "local.txt", "local bytes\n");
    const schema = { min: 0, max: 0 };
    const input = {
      root, schemaVersion: 0,
      from: { version: "1.5.0", schema, files: { "report.txt": "before\n", "reserved/theme.txt": "before\n", "local.txt": "upstream\n" } },
      to: { version: "1.5.1", schema, files: { "report.txt": "after\n", "reserved/theme.txt": "after\n", "local.txt": "upstream\n" } },
    };
    const before = await tree(root);
    const read = vi.spyOn(fs, "readFile");
    expect(await planAppUpgrade(input)).toEqual({
      fromVersion: "1.5.0", toVersion: "1.5.1", schemaVersion: 0, conflicts: [],
      files: [{ path: "local.txt", action: "preserved" }, { path: "report.txt", action: "replace" }, { path: "reserved/theme.txt", action: "replace" }],
    });
    expect(read).not.toHaveBeenCalledWith(join(root, "ownership.json"));
    expect(await tree(root)).toEqual(before);
    read.mockClear();
    expect((await applyAppUpgrade(input)).applied).toEqual(["report.txt", "reserved/theme.txt"]);
    expect(read).not.toHaveBeenCalledWith(join(root, "ownership.json"));
    expect(await fs.readFile(join(root, "report.txt"), "utf8")).toBe("after\n");
    expect(await fs.readFile(join(root, "reserved/theme.txt"), "utf8")).toBe("after\n");
    expect(await fs.readFile(join(root, "local.txt"), "utf8")).toBe("local bytes\n");
    expect(await fs.readFile(join(root, "ownership.json"), "utf8")).toBe(inventory);
  });

  it("uses the released conflict shape and order for divergent bytes in ordinary hosts", async () => {
    const input = await fixture();
    await put(input.root, "generated/entry.ts", "export const revision = 1;\r\n");
    await put(input.root, "generated/new.ts", "local collision\n");
    await put(input.root, "generated/remove.ts", "obsolete\r\n");
    const before = await tree(input.root);
    const conflicts = ["generated/entry.ts", "generated/new.ts", "generated/remove.ts"].map(path => ({
      path, reason: "current bytes match neither predecessor nor candidate",
    }));
    expect(await planAppUpgrade(input)).toEqual({
      fromVersion: "0.1.0", toVersion: "0.2.0", schemaVersion: 1, conflicts,
      files: [{ path: "theme.css", action: "preserved" }],
    });
    await expect(applyAppUpgrade(input)).rejects.toMatchObject({
      name: "AppUpgradeConflictError", conflicts,
      message: `Application upgrade refused: ${conflicts.map(({ path, reason }) => `${path}: ${reason}`).join("; ")}`,
    });
    expect(await tree(input.root)).toEqual(before);
  });

  it("refuses an explicit starter restore on an ordinary host without applying the candidate", async () => {
    const input = await fixture();
    const before = await tree(input.root);
    await expect(applyAppUpgrade({ ...input, restore: { path: "generated/entry.ts" } })).rejects.toThrow("restore requires a starter application");
    expect(await tree(input.root)).toEqual(before);
  });

  it.each(["live", "predecessor", "target"])("keeps the owned client safeguard from the %s inventory without starter markers", async source => {
    const input = await fixture();
    const path = "owned/client/theme.txt";
    const inventory = '{"ownedClient":{"directory":"owned/client/","upgrade":"preserve"}}';
    const localInventory = source === "live" ? inventory : "{}";
    await put(input.root, path, "before\n");
    await put(input.root, "ownership.json", localInventory);
    input.from.files = { ...input.from.files, [path]: "before\n",
      ...(source !== "live" && { "ownership.json": source === "predecessor" ? inventory : localInventory }) };
    input.to.files = { ...input.to.files, [path]: "after\n",
      ...(source !== "live" && { "ownership.json": source === "target" ? inventory : localInventory }) };
    const before = await tree(input.root);
    const conflicts = [{ path, reason: "managed path overlaps the store-owned client directory" }];
    expect(await planAppUpgrade(input)).toEqual({
      fromVersion: "0.1.0", toVersion: "0.2.0", schemaVersion: 1, files: [], conflicts,
    });
    await expect(applyAppUpgrade(input)).rejects.toMatchObject({ name: "AppUpgradeConflictError", conflicts });
    expect(await tree(input.root)).toEqual(before);
  });

  it.each(["live", "predecessor", "target"])("refuses an absent managed file claimed by the %s owned inventory", async source => {
    const input = await fixture();
    const inventory = JSON.stringify({ owned: ["generated/new.ts"] });
    const ordinary = JSON.stringify({ schemaVersion: 1, owned: [], managed: ["ownership.json", "lifecycle.mjs"], generated: [] });
    input.from.files = { ...input.from.files, "ownership.json": source === "predecessor" ? inventory : ordinary };
    input.to.files = { ...input.to.files, "ownership.json": source === "target" ? inventory : ordinary };
    await put(input.root, "ownership.json", source === "live" ? inventory : input.from.files["ownership.json"]!);
    const before = await tree(input.root);
    expect((await planAppUpgrade(input)).conflicts).toEqual([
      expect.objectContaining({ code: "upgrade_owned_file", path: "generated/new.ts" }),
    ]);
    await expect(applyAppUpgrade(input)).rejects.toBeInstanceOf(AppUpgradeConflictError);
    expect(await tree(input.root)).toEqual(before);
  });

  it("refreshes the marked block and retains arbitrary bytes outside it", async () => {
    const input = await fixture();
    await put(input.root, "ownership.json", JSON.stringify({ owned: ["AGENTS.md"] }));
    const block = (rule: string) => `<!-- BEGIN:openlup-agent-rules -->\n${rule}\n<!-- END:openlup-agent-rules -->`;
    input.from.regions = { "AGENTS.md": block("old rule") };
    input.to.regions = { "AGENTS.md": block("next rule") };
    const prefix = Buffer.from([255, 13, 10]), suffix = Buffer.from("\r\nstore rules\r\n");
    const agent = (rule: string) => Buffer.concat([prefix, Buffer.from(block(rule)), suffix]);
    await put(input.root, "AGENTS.md", agent("local edit"));
    await expect(applyAppUpgrade(input)).rejects.toMatchObject({ conflicts: [expect.objectContaining({
      code: "upgrade_managed_region_edited", path: "AGENTS.md",
    })] });
    expect(await fs.readFile(join(input.root, "AGENTS.md"))).toEqual(agent("local edit"));
    await applyAppUpgrade({ ...input, restore: { path: "AGENTS.md" } });
    await applyAppUpgrade(input);
    expect(await fs.readFile(join(input.root, "AGENTS.md"))).toEqual(agent("next rule"));
    expect((await applyAppUpgrade(input)).applied).toEqual([]);
    input.from.regions = input.to.regions;
    const converted = Buffer.concat([prefix, Buffer.from(block("next rule").replaceAll("\n", "\r\n")), suffix]);
    await put(input.root, "AGENTS.md", converted);
    expect((await planAppUpgrade(input)).files).toContainEqual({ path: "AGENTS.md", action: "preserved" });
    await applyAppUpgrade({ ...input, restore: { lineEndings: true } });
    expect(await fs.readFile(join(input.root, "AGENTS.md"))).toEqual(converted);
  });

  it("preserves unlisted directory-entry spellings when the filesystem resolves managed aliases", async () => {
    const root = await scratch();
    await put(root, "MANAGED.txt", "local preserved bytes");
    await put(root, "PARENT/entry.txt", "nested preserved bytes");
    const input: AppUpgradeInput = {
      root, schemaVersion: 0,
      from: { version: "1", schema: { min: 0, max: 0 }, files: {
        "managed.txt": "local preserved bytes", "parent/entry.txt": "nested preserved bytes",
      } },
      to: { version: "2", schema: { min: 0, max: 0 }, files: {} },
    };
    const conflicts = [];
    // Observe this real filesystem rather than assuming its case semantics.
    for (const [component, path] of [["managed.txt", "managed.txt"], ["parent", "parent/entry.txt"]]) {
      try {
        await fs.lstat(join(root, component));
        conflicts.push({ path, reason: "managed path spelling differs from directory entry" });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
    }
    const before = await tree(root);
    expect((await planAppUpgrade(input)).conflicts).toEqual(conflicts);
    if (conflicts.length) await expect(applyAppUpgrade(input)).rejects.toMatchObject({ name: "AppUpgradeConflictError", conflicts });
    else expect((await applyAppUpgrade(input)).applied).toEqual([]);
    expect(await tree(root)).toEqual(before);

    await put(root, "exact.txt", "exact managed bytes");
    const exact = { ...input, from: { ...input.from, files: { "exact.txt": "exact managed bytes" } } };
    expect((await applyAppUpgrade(exact)).applied).toEqual(["exact.txt"]);
    expect(await tree(root)).toEqual(before);
  });

  it("rejects initially absent directory-prefix aliases before any write", async () => {
    for (const files of [
      { "A/one.txt": "one", "a/two.txt": "two" },
      { "shared/caf\u00e9/one.txt": "one", "shared/cafe\u0301/two.txt": "two" },
      { "\u03c3/one.txt": "one", "\u03c2/two.txt": "two" },
    ] as Record<string, string>[]) {
      const root = await scratch();
      const input: AppUpgradeInput = {
        root, schemaVersion: 0,
        from: { version: "1", schema: { min: 0, max: 0 }, files: {} },
        to: { version: "2", schema: { min: 0, max: 0 }, files },
      };
      await expect(planAppUpgrade(input)).rejects.toThrow("path alias");
      await expect(applyAppUpgrade(input)).rejects.toThrow("path alias");
      expect(await tree(root)).toEqual({});
    }
  });

  it("resumes and replays creation under one exact directory-prefix spelling", async () => {
    const root = await scratch();
    const input: AppUpgradeInput = {
      root, schemaVersion: 0,
      from: { version: "1", schema: { min: 0, max: 0 }, files: {} },
      to: { version: "2", schema: { min: 0, max: 0 }, files: { "A/one.txt": "one", "A/two.txt": "two" } },
    };
    const nativeRename = fs.rename.bind(fs);
    let renames = 0;
    vi.spyOn(fs, "rename").mockImplementation(async (source, destination) => {
      if (++renames === 2) throw new Error("interrupted same-prefix creation");
      await nativeRename(source, destination);
    });
    await expect(applyAppUpgrade(input)).rejects.toThrow("interrupted same-prefix creation");
    expect(await tree(root)).toEqual({ A: "directory", "A/one.txt": Buffer.from("one").toString("hex") });
    vi.restoreAllMocks();
    expect((await planAppUpgrade(input)).files).toEqual([
      { path: "A/one.txt", action: "already-applied" }, { path: "A/two.txt", action: "create" },
    ]);
    expect((await applyAppUpgrade(input)).applied).toEqual(["A/two.txt"]);
    expect((await applyAppUpgrade(input)).applied).toEqual([]);
    expect(await tree(root)).toEqual({ A: "directory", "A/one.txt": Buffer.from("one").toString("hex"), "A/two.txt": Buffer.from("two").toString("hex") });
  });

  it("resumes exact completed renames after an I/O interruption without a journal", async () => {
    const input = await fixture(), nativeRename = fs.rename.bind(fs);
    let renames = 0;
    vi.spyOn(fs, "rename").mockImplementation(async (source, destination) => {
      if (++renames === 2) throw Object.assign(new Error("interrupted rename"), { code: "EIO" });
      await nativeRename(source, destination);
    });
    await expect(applyAppUpgrade(input)).rejects.toThrow("interrupted rename");
    expect(await fs.readFile(join(input.root, "generated/entry.ts"), "utf8")).toBe(input.to.files["generated/entry.ts"]);
    expect(await fs.readFile(join(input.root, "generated/remove.ts"), "utf8")).toBe(input.from.files["generated/remove.ts"]);
    expect((await fs.readdir(join(input.root, "generated"))).some(path => path.endsWith(".tmp"))).toBe(false);
    vi.restoreAllMocks();
    expect((await planAppUpgrade(input)).files[0]).toEqual({ path: "generated/entry.ts", action: "already-applied" });
    expect((await applyAppUpgrade(input)).applied).toEqual(["generated/new.ts", "generated/remove.ts"]);
    expect((await applyAppUpgrade(input)).applied).toEqual([]);
  });

  it("resumes after an actual process dies immediately after its first file replacement", async () => {
    const input = await fixture();
    // Use the built module as a separate Node application would. The root
    // pretest prerequisite builds it before this suite; no production hook is needed.
    const moduleUrl = new URL("../../dist/lifecycle/appUpgrade.js", import.meta.url).href;
    const script = `
      import { promises as fs } from 'node:fs';
      import { applyAppUpgrade } from ${JSON.stringify(moduleUrl)};
      const rename = fs.rename.bind(fs);
      fs.rename = async (...args) => {
        await rename(...args);
        process.kill(process.pid, 'SIGKILL');
        await new Promise(() => {});
      };
      await applyAppUpgrade(JSON.parse(process.argv[1]));
    `;
    await expect(promisify(execFile)(process.execPath,
      ["--input-type=module", "-e", script, JSON.stringify(input)], { timeout: 5000 }))
      .rejects.toMatchObject({ signal: "SIGKILL" });
    expect(await fs.readFile(join(input.root, "generated/entry.ts"), "utf8")).toBe(input.to.files["generated/entry.ts"]);
    expect((await planAppUpgrade(input)).files[0].action).toBe("already-applied");
    expect((await applyAppUpgrade(input)).applied).toEqual(["generated/new.ts", "generated/remove.ts"]);
    expect(await fs.readFile(join(input.root, "theme.css"), "utf8")).toBe("adopter theme\n");
    expect((await applyAppUpgrade(input)).applied).toEqual([]);
  });

  it("rechecks a previously clean plan and refuses a stale changed-file observation", async () => {
    const input = await fixture();
    expect((await planAppUpgrade(input)).conflicts).toEqual([]);
    await put(input.root, "generated/entry.ts", "changed since planning\n");
    const current = await tree(input.root);
    await expect(applyAppUpgrade(input)).rejects.toBeInstanceOf(AppUpgradeConflictError);
    expect(await tree(input.root)).toEqual(current);
  });

  it("applies the umask to new files, preserves replacement permissions and leaves hardlink bytes untouched", async () => {
    const input = await fixture(), destination = join(input.root, "generated/entry.ts");
    await fs.chmod(destination, 0o754);
    await fs.link(destination, join(input.root, "adopter-hardlink.ts"));
    const umask = 0o027;
    const previousUmask = process.umask(umask);
    try {
      await applyAppUpgrade(input);
    } finally {
      process.umask(previousUmask);
    }
    expect((await fs.stat(destination)).mode & 0o777).toBe(0o754);
    expect((await fs.stat(join(input.root, "generated/new.ts"))).mode & 0o777).toBe(0o644 & ~umask);
    expect(await fs.readFile(join(input.root, "adopter-hardlink.ts"), "utf8")).toBe(input.from.files["generated/entry.ts"]);
  });

  it("preserves an adopter deletion when upstream leaves that file unchanged", async () => {
    const input = await fixture();
    await fs.unlink(join(input.root, "theme.css"));
    expect((await planAppUpgrade(input)).files.at(-1)).toEqual({ path: "theme.css", action: "preserved" });
    await applyAppUpgrade(input);
    await expect(fs.stat(join(input.root, "theme.css"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("compares bytes without accepting invalid UTF-8 through replacement decoding", async () => {
    const input = await fixture();
    input.from.files = { ...input.from.files, "generated/entry.ts": "\ufffd" };
    await put(input.root, "generated/entry.ts", Buffer.from([0xff]));
    expect((await planAppUpgrade(input)).conflicts).toContainEqual(expect.objectContaining({
      path: "generated/entry.ts", reason: "current bytes match neither predecessor nor candidate",
    }));
  });

  it("admits the N and N+1 expand window independently of app file reconciliation", async () => {
    const input = await fixture();
    for (const schemaVersion of [1, 2]) expect((await planAppUpgrade({ ...input, schemaVersion })).conflicts).toEqual([]);
    input.to.schema = { min: 2, max: 3 };
    const before = await tree(input.root);
    await expect(applyAppUpgrade(input)).rejects.toThrow("outside 0.2.0 range");
    expect(await tree(input.root)).toEqual(before);
    input.schemaVersion = 2;
    expect((await planAppUpgrade(input)).conflicts).toEqual([]);
    input.schemaVersion = 3;
    await expect(applyAppUpgrade(input)).rejects.toThrow("outside 0.1.0 range");
  });

  it.each(["../escape", "/absolute", "a//b", "a/./b", "a/../b", "a\\b", "C:drive", "a\u0000b", ".git/config", "node_modules/library/index.js"])("rejects unsafe path %j before writes", async path => {
    const input = await fixture(), before = await tree(input.root);
    input.to.files = { [path]: "unsafe" };
    await expect(applyAppUpgrade(input)).rejects.toThrow("Unsafe application upgrade path");
    expect(await tree(input.root)).toEqual(before);
  });

  it.each([{ "a": "x", "a/b": "y" }, { "A": "x", "a": "y" }, { "caf\u00e9.ts": "x", "cafe\u0301.ts": "y" }] as Record<string, string>[])("rejects file-parent and portable case/normalization aliases", async files => {
    const input = await fixture(), before = await tree(input.root);
    input.to.files = files;
    await expect(applyAppUpgrade(input)).rejects.toThrow(/collision|alias/u);
    expect(await tree(input.root)).toEqual(before);
  });

  it("rejects malformed UTF-16 paths that encode to an existing candidate filename", async () => {
    const input = await fixture(), before = await tree(input.root);
    input.to.files = { "\ud800.ts": "first", "\ufffd.ts": "second" };
    await expect(planAppUpgrade(input)).rejects.toThrow("Unsafe application upgrade path");
    await expect(applyAppUpgrade(input)).rejects.toThrow("Unsafe application upgrade path");
    expect(await tree(input.root)).toEqual(before);
  });

  it("refuses symlink roots, managed leaves and managed parents without modifying their destinations", async () => {
    const input = await fixture(), outside = await scratch(), linkedRoot = join(outside, "root-link");
    await fs.symlink(input.root, linkedRoot, "dir");
    await expect(applyAppUpgrade({ ...input, root: linkedRoot })).rejects.toThrow("ordinary directory");
    const aliasAncestor = join(outside, "alias");
    await fs.symlink(dirname(input.root), aliasAncestor, "dir");
    await expect(applyAppUpgrade({ ...input, root: join(aliasAncestor, input.root.split("/").at(-1)!) })).rejects.toThrow("absolute canonical path");
    await put(outside, "entry.ts", "outside bytes\n");
    await fs.unlink(join(input.root, "generated/entry.ts"));
    await fs.symlink(join(outside, "entry.ts"), join(input.root, "generated/entry.ts"));
    let before = await tree(input.root);
    await expect(applyAppUpgrade(input)).rejects.toThrow("symlink in managed path");
    expect(await tree(input.root)).toEqual(before);
    expect(await fs.readFile(join(outside, "entry.ts"), "utf8")).toBe("outside bytes\n");
    await fs.rm(join(input.root, "generated"), { recursive: true });
    await fs.symlink(outside, join(input.root, "generated"), "dir");
    before = await tree(input.root);
    await expect(applyAppUpgrade(input)).rejects.toThrow("symlink in managed path");
    expect(await tree(input.root)).toEqual(before);
  });

  it("refuses existing file parents and directory leaves before writing a different path", async () => {
    const input = await fixture();
    await fs.rm(join(input.root, "generated"), { recursive: true });
    await put(input.root, "generated", "regular parent\n");
    let before = await tree(input.root);
    await expect(applyAppUpgrade(input)).rejects.toThrow("managed parent is not a directory");
    expect(await tree(input.root)).toEqual(before);
    await fs.unlink(join(input.root, "generated"));
    await fs.mkdir(join(input.root, "generated/entry.ts"), { recursive: true });
    before = await tree(input.root);
    await expect(applyAppUpgrade(input)).rejects.toThrow("managed path is not a regular file");
    expect(await tree(input.root)).toEqual(before);
  });

  it.each([
    { version: "", schema: { min: 1, max: 2 } },
    { version: "candidate", schema: { min: 2, max: 1 } },
    { version: "candidate", schema: { min: -1, max: 2 } },
    { version: "candidate", schema: { min: 1, max: Infinity } },
    { version: "candidate", schema: { min: 1.5, max: 2 } },
  ])("rejects invalid snapshot identity or range", async snapshot => {
    const input = await fixture();
    input.to = { ...snapshot, files: {} };
    await expect(planAppUpgrade(input)).rejects.toThrow(/snapshot/u);
  });

  it.each([-1, 1.5, Infinity, NaN])("refuses invalid observed schema ordinal %j", async schemaVersion => {
    const input = await fixture();
    await expect(planAppUpgrade({ ...input, schemaVersion })).rejects.toThrow("nonnegative safe integer");
  });

  it("refuses snapshot strings that cannot represent exact UTF-8", async () => {
    const input = await fixture();
    input.to.files = { "invalid.ts": "\ud800" };
    await expect(planAppUpgrade(input)).rejects.toThrow("valid UTF-8");
  });

  it("delegates openlup upgrade impact, doctor, and agents sync to installed @openlup/core", async () => {
    const root = await scratch();
    const coreManifestPath = fileURLToPath(import.meta.resolve("@openlup/core/package.json"));
    const coreDir = dirname(coreManifestPath);
    const coreVersion = (JSON.parse(await fs.readFile(coreManifestPath, "utf8")) as { version: string }).version;
    await fs.mkdir(join(root, "node_modules/@openlup"), { recursive: true });
    await fs.symlink(coreDir, join(root, "node_modules/@openlup/core"), "dir");
    await put(root, "package.json", JSON.stringify({
      name: "platform-cli-delegation-fixture",
      private: true,
      type: "module",
      dependencies: { "@openlup/core": coreVersion },
    }));
    await put(root, "package-lock.json", JSON.stringify({
      name: "platform-cli-delegation-fixture",
      lockfileVersion: 3,
      packages: { "": {}, "node_modules/@openlup/core": { version: coreVersion } },
    }));
    await put(root, "src/index.ts", 'export * from "@openlup/core/subscription";\n');

    const cli = fileURLToPath(new URL("../../src/lifecycle/openlup.mjs", import.meta.url));
    const impact = spawnSync(process.execPath, [cli, "upgrade", "impact", "--from", "1.3.0", "--format", "json"], { cwd: root, encoding: "utf8" });
    expect(impact.status, impact.stderr).toBe(0);
    const impactJson = JSON.parse(impact.stdout);
    expect(impactJson.formatVersion).toBe(1);
    expect(impactJson.wildcardReexports).toEqual([{ file: "src/index.ts", line: 1, subpath: "@openlup/core/subscription" }]);

    const doctor = spawnSync(process.execPath, [cli, "doctor", "--json"], { cwd: root, encoding: "utf8" });
    expect(doctor.status, doctor.stderr).toBe(0);
    expect(JSON.parse(doctor.stdout).verdict).toBe("ready");

    const agentsSync = spawnSync(process.execPath, [cli, "agents", "sync", "--json"], { cwd: root, encoding: "utf8" });
    expect(agentsSync.status, agentsSync.stderr).toBe(0);
    expect(JSON.parse(agentsSync.stdout).status).toBe("updated");
    const agentsCheck = spawnSync(process.execPath, [cli, "agents", "sync", "--check", "--json"], { cwd: root, encoding: "utf8" });
    expect(agentsCheck.status, agentsCheck.stderr).toBe(0);
    expect(JSON.parse(agentsCheck.stdout).status).toBe("up_to_date");
  });

  it("resolves @openlup/core from --root before the module location or process.cwd()", async () => {
    const appRoot = await scratch();
    const otherCwd = await scratch();
    const coreDir = join(appRoot, "node_modules/@openlup/core");
    await put(coreDir, "package.json", JSON.stringify({
      name: "@openlup/core",
      version: "1.4.0",
      bin: { "openlup-context": "./bin/context.mjs" },
    }));
    await put(coreDir, "bin/context.mjs", [
      "#!/usr/bin/env node",
      'process.stdout.write(JSON.stringify({ resolvedFrom: "root-override", argv: process.argv.slice(2) }) + "\\n");',
      "",
    ].join("\n"));

    const cli = fileURLToPath(new URL("../../src/lifecycle/openlup.mjs", import.meta.url));
    const viaSeparateFlag = spawnSync(process.execPath, [cli, "upgrade", "impact", "--root", appRoot, "--from", "1.3.0"], {
      cwd: otherCwd,
      encoding: "utf8",
    });
    expect(viaSeparateFlag.status, viaSeparateFlag.stderr).toBe(0);
    expect(JSON.parse(viaSeparateFlag.stdout)).toEqual({
      resolvedFrom: "root-override",
      argv: ["impact", "--root", appRoot, "--from", "1.3.0"],
    });

    const viaEqualsFlag = spawnSync(process.execPath, [cli, "doctor", `--root=${appRoot}`, "--json"], {
      cwd: otherCwd,
      encoding: "utf8",
    });
    expect(viaEqualsFlag.status, viaEqualsFlag.stderr).toBe(0);
    expect(JSON.parse(viaEqualsFlag.stdout)).toEqual({
      resolvedFrom: "root-override",
      argv: ["doctor", `--root=${appRoot}`, "--json"],
    });

    // Reject symlinked bin escaping coreRoot via realpath containment check.
    const escapedTarget = join(otherCwd, "escaped-context.mjs");
    await put(otherCwd, "escaped-context.mjs", 'process.stdout.write("escaped\\n");\n');
    await fs.rm(join(coreDir, "bin/context.mjs"));
    await fs.symlink(escapedTarget, join(coreDir, "bin/context.mjs"));
    const escapedRun = spawnSync(process.execPath, [cli, "doctor", "--root", appRoot, "--json"], {
      cwd: otherCwd,
      encoding: "utf8",
    });
    expect(escapedRun.status).toBe(74);
    expect(escapedRun.stdout).not.toContain("escaped");
  });

  it("preserves a predecessor managed file handed off into candidate ownership.json#owned without conflicts", async () => {
    const root = await scratch();
    const prevOwnership = JSON.stringify({
      schemaVersion: 1,
      owned: [],
      generated: [],
      managed: ["ownership.json", "lifecycle.mjs", "package.json"],
    });
    const nextOwnership = JSON.stringify({
      schemaVersion: 1,
      owned: ["package.json"],
      generated: [],
      managed: ["ownership.json", "lifecycle.mjs"],
    });
    const prevPkg = '{"name":"starter","version":"1.0.0"}\n';
    const customizedPkg = '{"name":"starter","version":"1.0.0","dependencies":{"lucide-react":"^0.400.0"}}\r\n';
    await put(root, "ownership.json", prevOwnership);
    await put(root, "lifecycle.mjs", "export {};\n");
    await put(root, "package.json", customizedPkg);
    const input: AppUpgradeInput = {
      root,
      schemaVersion: 1,
      from: {
        version: "1.9.0",
        schema: { min: 1, max: 2 },
        files: { "ownership.json": prevOwnership, "lifecycle.mjs": "export {};\n", "package.json": prevPkg },
      },
      to: {
        version: "1.10.0",
        schema: { min: 1, max: 2 },
        files: { "ownership.json": nextOwnership, "lifecycle.mjs": "export {};\n" },
      },
    };
    const plan = await planAppUpgrade(input);
    expect(plan.conflicts).toEqual([]);
    expect(plan.files).toContainEqual({ path: "package.json", action: "preserved" });
    await applyAppUpgrade(input);
    expect(await fs.readFile(join(root, "package.json"), "utf8")).toBe(customizedPkg);
    expect(await fs.readFile(join(root, "ownership.json"), "utf8")).toBe(nextOwnership);
    // CRLF line-ending repair on an upstream-changed managed file never overwrites a handed-off owned file.
    const nextLifecycle = "export const v = 2;\n";
    const repairInput: AppUpgradeInput = {
      ...input,
      to: { ...input.to, files: { ...input.to.files, "lifecycle.mjs": nextLifecycle } },
      restore: { lineEndings: true },
    };
    await put(root, "ownership.json", prevOwnership);
    await put(root, "package.json", prevPkg.replace(/\n$/u, "\r\n"));
    await put(root, "lifecycle.mjs", "export {};\r\n");
    const repairPlan = await planAppUpgrade(repairInput);
    expect(repairPlan.conflicts).toEqual([]);
    await applyAppUpgrade(repairInput);
    expect(await fs.readFile(join(root, "package.json"), "utf8")).toBe(prevPkg.replace(/\n$/u, "\r\n"));
    expect(await fs.readFile(join(root, "lifecycle.mjs"), "utf8")).toBe("export {};\n");
    // Deleting the handed-off file or re-running after completion stays clean, while keeping it in to.files conflicts.
    await fs.rm(join(root, "package.json"));
    expect((await planAppUpgrade(input)).conflicts).toEqual([]);
    expect((await planAppUpgrade({ ...input, from: input.to })).conflicts).toEqual([]);
    const overlap = await planAppUpgrade({ ...input, to: { ...input.to, files: { ...input.to.files, "package.json": prevPkg } } });
    expect(overlap.conflicts).toContainEqual(expect.objectContaining({ path: "package.json" }));
  });
});
