import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runCreate } from "../../src/lifecycle/openlup-cli/create.mjs";

const commit = "a".repeat(40);
const lock = JSON.stringify({ name: "store", lockfileVersion: 3, requires: true, packages: { "": { name: "store" } } });
// Stands in for the release's extractor: records its arguments and leaves an installable package.
const extractor = `import { mkdirSync, writeFileSync, copyFileSync } from "node:fs";
import { argv } from "node:process";
const [target, ...options] = argv.slice(2);
mkdirSync(target, { recursive: true });
writeFileSync(target + "/package.json", JSON.stringify({ name: "store", scripts: { postinstall: "node installed.mjs" } }));
writeFileSync(target + "/installed.mjs", 'import { writeFileSync } from "node:fs"; writeFileSync("installed", "");');
writeFileSync(target + "/options.json", JSON.stringify(options));
copyFileSync(options[options.indexOf("--lockfile") + 1], target + "/package-lock.json");`;

let root: string;
beforeEach(() => { root = mkdtempSync(join(tmpdir(), "create-store-")); vi.spyOn(process.stderr, "write").mockReturnValue(true); });
afterEach(() => { vi.restoreAllMocks(); rmSync(root, { recursive: true, force: true }); });

function sourceArchive(source: string): Buffer {
  const file = join(root, "source", `openlup-${commit}`, "examples/neutral-store/extract.mjs");
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, source);
  execFileSync("tar", ["-czf", join(root, "source.tar.gz"), "-C", join(root, "source"), `openlup-${commit}`]);
  return readFileSync(join(root, "source.tar.gz"));
}

interface Result { state: string; text?: string; operator?: Record<string, string>; brief?: Record<string, string>; recommendedStart?: string; exitCode: number; code?: string; release?: string; start?: string; composeProject?: string; addresses?: Record<string, string>; findings?: { fix: string; observed: string }[] }

/** `available` releases have both inputs; every other release answers 404 as before qualification. */
async function create(args: string[], available: string[], published = available, source = extractor) {
  const archive = sourceArchive(source);
  const urls: string[] = [];
  const results: Result[] = [];
  await runCreate(args, {
    emit: (value: Result, text: string) => { results.push({ ...value, text }); },
    refuse: (exitCode: number, code: string, observed: string, fix: string) => { results.push({ state: "refused", exitCode, code, findings: [{ observed, fix }] }); },
    renderFinding: () => "",
    cliFinding: (_code: string, observed: string, _cause: string, fix: string) => ({ observed, fix }),
    setJson: () => undefined,
    fetchImpl: async (url: string) => {
      urls.push(url);
      if (url.startsWith("https://registry.npmjs.org/")) return Response.json({ versions: Object.fromEntries(published.map(version => [version, {}])) });
      if (url === `https://github.com/openlup/openlup/archive/${commit}.tar.gz`) return new Response(new Uint8Array(archive));
      const release = /openlup-core-v([^/]+)\//.exec(url)?.[1] ?? "";
      if (!available.includes(release)) return new Response(null, { status: 404 });
      return new Response(url.endsWith("manifest.json") ? JSON.stringify({ commit }) : lock);
    },
  });
  expect(results).toHaveLength(1);
  return { result: results[0], urls };
}

describe("openlup create", () => {
  it("hands the release to its own extractor, installs, and says what runs next", async () => {
    const target = join(root, "my $HOME's store");
    const { result } = await create([target, "--release", "1.16.0"], ["1.16.0"]);
    expect(result).toMatchObject({ state: "complete", exitCode: 0, start: `cd '${root}/my $HOME'\\''s store' && COMPOSE_PROJECT_NAME=${result.composeProject} ./lifecycle up` });
    expect(new URL(result.addresses!.operator).pathname).toBe("/admin");
    expect(new URL(result.addresses!.customer).pathname).toBe("/account");
    const options = JSON.parse(readFileSync(join(target, "options.json"), "utf8")) as string[];
    expect(options.slice(0, 6)).toEqual(["--mode", "released", "--set-version", "1.16.0", "--source-revision", commit]);
    expect(existsSync(join(target, "installed"))).toBe(true);
  });

  it("creates the release of the installed package when none is named", async () => {
    const { version } = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")) as { version: string };
    const target = join(root, "store");
    const { result } = await create([target], [version, "1.0.0"]);
    expect(result).toMatchObject({ state: "complete", exitCode: 0, release: version, start: `cd ${target} && COMPOSE_PROJECT_NAME=${result.composeProject} ./lifecycle up` });
    const options = JSON.parse(readFileSync(join(target, "options.json"), "utf8")) as string[];
    expect(options[options.indexOf("--set-version") + 1]).toBe(version);
  });

  it.each([[true], [false]])("names the operator commands only when the created store has them (%s)", async has => {
    const source = has ? `${extractor}
mkdirSync(target + "/installation"); writeFileSync(target + "/installation/operator-roster.ts", "");` : extractor;
    const { result } = await create([join(root, "store"), "--release", "1.16.0"], ["1.16.0"], undefined, source);
    expect(result.state).toBe("complete");
    expect(result.operator).toEqual(has ? { create: "./lifecycle operator <e-mail>", signInCode: "./lifecycle sign-in-code <e-mail>" } : undefined);
    for (const command of ["./lifecycle operator <e-mail>", "./lifecycle sign-in-code <e-mail>"]) expect(result.text!.includes(command)).toBe(has);
    expect(result.text!.includes("bootstrapFirstAdministrator")).toBe(!has);
    for (const address of [result.addresses!.operator, result.addresses!.customer]) expect(result.text).toContain(address);
  });

  it.each([[true], [false]])("puts the start from a brief before the example store only when the created store has it (%s)", async has => {
    const source = has ? `${extractor}
mkdirSync(target + "/installation"); writeFileSync(target + "/installation/brief.ts", "");` : extractor;
    const { result } = await create([join(root, "store"), "--release", "1.16.0"], ["1.16.0"], undefined, source);
    const commands = result.text!.split("\n").filter(line => line.includes("./lifecycle up")).map(line => line.trim());
    expect(result.brief?.start).toBe(has ? `${result.start} --brief brief.json` : undefined);
    // The report has the recommended command in its own field, so a program does not rely on the order. `start` stays the start of the example store.
    const report = JSON.parse(JSON.stringify(result)) as Result;
    expect(report.recommendedStart).toBe(has ? report.brief!.start : report.start);
    expect(report.start).toMatch(/ \.\/lifecycle up$/u);
    const fields = Object.keys(report).filter(field => ["recommendedStart", "brief", "start"].includes(field));
    expect(fields).toEqual(has ? ["recommendedStart", "brief", "start"] : ["recommendedStart", "start"]);
    expect(commands).toEqual(has ? [result.brief!.start, result.start] : [`Start it (needs Docker): ${result.start}`]);
    expect(result.text!.includes("go in owned/")).toBe(!has);
    const guide = "node_modules/@openlup/core/docs/guide/start/store-from-a-brief.md";
    expect(result.text!.includes(guide)).toBe(has);
    if (has) expect(existsSync(new URL(guide.replace("node_modules/@openlup", "../../.."), import.meta.url))).toBe(true);
  });

  it("looks for a file of the starter that has these commands", () => {
    const starter = new URL("../../../../examples/neutral-store/", import.meta.url);
    expect(existsSync(new URL("installation/operator-roster.ts", starter))).toBe(true);
    expect(existsSync(new URL("installation/brief.ts", starter))).toBe(true);
    const usage = readFileSync(new URL("lifecycle.mjs", starter), "utf8");
    expect(usage).toContain("| operator <e-mail> | sign-in-code <e-mail> |");
  });

  it("gives each store its own Compose project, which its later commands keep", async () => {
    const parent = join(root, "a"), names: string[] = [];
    for (const directory of [join(root, "My Store"), join(parent, "My Store"), join(root, "---")]) {
      const { result } = await create([directory, "--release", "1.16.0"], ["1.16.0"]);
      expect(result.composeProject).toMatch(/^[a-z0-9]+(?:-[a-z0-9]+)*$/u);
      // A name that the shell exports for another store wins over the file, so the start commands have it too.
      for (const command of [result.start, result.recommendedStart]) expect(command).toContain(`&& COMPOSE_PROJECT_NAME=${result.composeProject} ./lifecycle up`);
      expect(result.text).toContain(`Docker Compose project ${result.composeProject}.`);
      expect(readFileSync(join(directory, ".env"), "utf8")).toBe(`COMPOSE_PROJECT_NAME=${result.composeProject}\n`);
      names.push(result.composeProject!);
    }
    expect(names[0]).toMatch(/^my-store-/u);
    expect(new Set([...names, "neutral-store"]).size).toBe(4);
  });

  it("offers the newest older release that has its inputs, and leaves no directory", async () => {
    const target = join(root, "store");
    const { result } = await create([target, "--release", "1.18.0"], ["1.9.0", "1.16.0"], ["1.9.0", "1.16.0", "1.17.0", "1.18.0", "1.19.0", "1.18.0-rc.1"]);
    expect(result).toMatchObject({ state: "failed", exitCode: 74 });
    expect(result.findings![0].fix).toContain(`create ${target} --release 1.16.0`);
    expect(existsSync(target)).toBe(false);
  });

  it("refuses a directory that holds files before any download", async () => {
    writeFileSync(join(root, "mine.txt"), "keep");
    const { result, urls } = await create([root, "--release", "1.16.0"], ["1.16.0"]);
    expect(result).toMatchObject({ state: "failed", exitCode: 74 });
    expect(urls).toEqual([]);
    expect(readdirSync(root)).toContain("mine.txt");
  });

  it.each([[[]], [["a", "b"]], [["a", "--release", "latest"]], [["a", "--release", "../1.0.0"]], [["a", "--relase", "1.0.0"]], [["a", "--release"]]])("refuses arguments %j before any download", async args => {
    const { result, urls } = await create(args, []);
    expect(result).toMatchObject({ state: "refused", exitCode: 64, code: "OPENLUP_E_CLI_INPUT" });
    expect(result.findings![0].fix).toContain("openlup create <directory> [--release X.Y.Z] [--json]");
    expect(urls).toEqual([]);
  });
});
