import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { env as testProcessEnv } from "node:process";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { gzipSync } from "node:zlib";
import { inspectTarGz, runCreate, verifyExtractedArchive } from "../../src/lifecycle/openlup-cli/create.mjs";

const commit = "a".repeat(40);
const AGENT_RULES_BLOCK = "<!-- BEGIN:openlup-agent-rules -->\n# Fixture Rules\n<!-- END:openlup-agent-rules -->\n";
const DEFAULT_HELPER_FILES: Record<string, string> = {
  "scripts/packages/pack-manifest-input.ts": "export const packManifestHelper = 1;\n",
};
const DEFAULT_PACKAGES_CONFIG = JSON.stringify({
  schemaVersion: 2,
  packages: [
    { name: "@openlup/core", directory: "packages/core", publish: true },
    { name: "@openlup/outbox", directory: "packages/outbox", publish: true },
    { name: "@openlup/platform", directory: "packages/platform", publish: true },
  ],
});
const ARCHIVE_HELPER_PATHS = new Set([
  "scripts/packages/pack-manifest-input.ts",
  "scripts/packages/package-manifest-policy.ts",
  "config/openlup-packages.json",
]);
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
let fixtureSeq = 0;
beforeEach(() => { root = mkdtempSync(join(tmpdir(), "create-store-")); vi.spyOn(process.stderr, "write").mockReturnValue(true); });
afterEach(() => { vi.restoreAllMocks(); rmSync(root, { recursive: true, force: true }); });

const sha256Hex = (bytes: string | Buffer) => createHash("sha256").update(bytes).digest("hex");
const sha512Sri = (bytes: string | Buffer) => `sha512-${createHash("sha512").update(bytes).digest("base64")}`;
const sortPairs = <T extends string[]>(pairs: T[]) => pairs.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));

const DEFAULT_REGISTRY_DEPS: Record<string, Record<string, unknown>> = {
  "pg@8.16.3": { dependencies: { "pg-types": "2.2.0" } },
  "@playwright/test@1.62.0": { dependencies: { playwright: "1.62.0", rolldown: "1.0.0" } },
  "rolldown@1.0.0": { dependencies: { "@oxc-project/types": "=0.139.0", "undici-types": "~7.18.0", "pg-connection-string": "^2.14.0" } },
};

function sourceArchive(
  source: string,
  {
    extraFiles = {},
    helperFiles = DEFAULT_HELPER_FILES,
    rulesBlock = AGENT_RULES_BLOCK,
    archiveCommit = commit,
    releaseVersion = "1.16.0",
    omitFiles = [],
    packageVersions = {},
    fileModes = {},
  }: {
    extraFiles?: Record<string, string>;
    helperFiles?: Record<string, string>;
    rulesBlock?: string;
    archiveCommit?: string;
    releaseVersion?: string;
    omitFiles?: string[];
    packageVersions?: Record<string, string>;
    fileModes?: Record<string, number>;
  } = {},
): { archive: Buffer; extractorDigest: string; rulesDigest: string } {
  fixtureSeq += 1;
  const stage = join(root, `stage-${fixtureSeq}`);
  const prefix = `openlup-${archiveCommit}`;
  const omitted = new Set(omitFiles);
  const files: Record<string, string> = {
    "examples/neutral-store/extract.mjs": source,
    "examples/neutral-store/lifecycle": "#!/bin/sh\nexec node \"$(dirname \"$0\")/lifecycle.mjs\" \"$@\"\n",
    "examples/neutral-store/AGENTS.template.md": rulesBlock,
    "examples/neutral-store/package.json": JSON.stringify({
      name: "store",
      dependencies: {
        "@openlup/core": releaseVersion,
        "@openlup/outbox": releaseVersion,
        "@openlup/platform": releaseVersion,
      },
    }),
    "config/openlup-packages.json": DEFAULT_PACKAGES_CONFIG,
    "packages/core/package.json": JSON.stringify({ name: "@openlup/core", version: packageVersions["@openlup/core"] ?? releaseVersion }),
    "packages/outbox/package.json": JSON.stringify({ name: "@openlup/outbox", version: packageVersions["@openlup/outbox"] ?? releaseVersion }),
    "packages/platform/package.json": JSON.stringify({ name: "@openlup/platform", version: packageVersions["@openlup/platform"] ?? releaseVersion }),
    ...extraFiles,
    ...helperFiles,
  };
  const pairs: [string, string, string][] = [];
  for (const [relPath, content] of Object.entries(files)) {
    if (omitted.has(relPath)) continue;
    const dest = join(stage, prefix, relPath);
    mkdirSync(dirname(dest), { recursive: true });
    writeFileSync(dest, content);
    const mode = fileModes[relPath] ?? (relPath === "examples/neutral-store/lifecycle" ? 0o755 : 0o644);
    chmodSync(dest, mode);
    const inStarter = relPath.startsWith("examples/neutral-store/") && !relPath.startsWith("examples/neutral-store/release-inputs/");
    if (inStarter || ARCHIVE_HELPER_PATHS.has(relPath)) pairs.push([relPath, (mode & 0o100) ? "100755" : "100644", sha256Hex(content)]);
  }
  const tgz = join(root, `source-${fixtureSeq}.tar.gz`);
  execFileSync("tar", ["-czf", tgz, "-C", stage, prefix], { env: { COPYFILE_DISABLE: "1" } });
  return {
    archive: readFileSync(tgz),
    extractorDigest: sha256Hex(JSON.stringify(sortPairs(pairs))),
    rulesDigest: sha256Hex(rulesBlock.trimEnd()),
  };
}

function buildLockfile(
  release: string,
  integrities: Record<string, string>,
  overrides: Record<string, Record<string, unknown>> = {},
  {
    rootVersion,
    rootDependencies,
    rootDevDependencies,
    omitRootDependencies = false,
  }: {
    rootVersion?: string;
    rootDependencies?: Record<string, string>;
    rootDevDependencies?: Record<string, string>;
    omitRootDependencies?: boolean;
  } = {},
) {
  const rootPackage: Record<string, unknown> = { name: "store" };
  if (rootVersion !== undefined) rootPackage.version = rootVersion;
  if (!omitRootDependencies) {
    rootPackage.dependencies = {
      ...Object.fromEntries(Object.keys(integrities).map(name => [name, release])),
      ...(rootDependencies ?? {}),
    };
  }
  if (rootDevDependencies) rootPackage.devDependencies = rootDevDependencies;
  const extraDeps: Record<string, Record<string, unknown>> = {};
  for (const section of [rootDependencies, rootDevDependencies]) {
    for (const [name, depVer] of Object.entries(section ?? {})) {
      if (name.startsWith("@openlup/") || `node_modules/${name}` in overrides) continue;
      const pkgShort = name.includes("/") ? name.slice(name.indexOf("/") + 1) : name;
      extraDeps[`node_modules/${name}`] = {
        version: depVer,
        resolved: `https://registry.npmjs.org/${name}/-/${pkgShort}-${depVer}.tgz`,
        integrity: sha512Sri(`${name}-${depVer}`),
        ...(section === rootDevDependencies ? { dev: true } : {}),
      };
    }
  }
  return JSON.stringify({
    name: "store",
    ...(rootVersion !== undefined ? { version: rootVersion } : {}),
    lockfileVersion: 3,
    requires: true,
    packages: {
      "": rootPackage,
      ...extraDeps,
      ...Object.fromEntries(Object.entries(integrities).map(([name, integrity]) => [
        `node_modules/${name}`,
        {
          version: release,
          resolved: `https://registry.npmjs.org/${name}/-/${name.slice(9)}-${release}.tgz`,
          integrity,
          ...(overrides[name] ?? {}),
        },
      ])),
      ...Object.fromEntries(Object.entries(overrides).filter(([name]) => !name.startsWith("@openlup/")).map(([name, rec]) => [
        `node_modules/${name}`,
        rec,
      ])),
    },
  });
}

function buildManifest(release: string, integrities: Record<string, string>, commitSha = commit) {
  return JSON.stringify({
    schemaVersion: 2,
    commit: commitSha,
    packages: Object.entries(integrities).map(([name, integrity]) => ({ name, version: release, integrity })),
  });
}

function buildPlatformTgz(packageJson: Record<string, unknown>): Buffer {
  fixtureSeq += 1;
  const stage = join(root, `platform-stage-${fixtureSeq}`);
  mkdirSync(join(stage, "package"), { recursive: true });
  writeFileSync(join(stage, "package/package.json"), JSON.stringify(packageJson));
  const tgz = join(root, `platform-${fixtureSeq}.tar.gz`);
  execFileSync("tar", ["-czf", tgz, "-C", stage, "package"], { env: { COPYFILE_DISABLE: "1" } });
  return readFileSync(tgz);
}

function buildRawUstarEntry(name: string, typeflag: string, payload = Buffer.alloc(0), linkname = ""): Buffer {
  const header = Buffer.alloc(512, 0);
  Buffer.from(name, "utf8").copy(header, 0, 0, 100);
  Buffer.from("0000644\0", "ascii").copy(header, 100);
  Buffer.from("0000000\0", "ascii").copy(header, 108);
  Buffer.from("0000000\0", "ascii").copy(header, 116);
  Buffer.from(`${payload.length.toString(8).padStart(11, "0")}\0`, "ascii").copy(header, 124);
  Buffer.from("00000000000\0", "ascii").copy(header, 136);
  header.fill(0x20, 148, 156);
  header[156] = typeflag.charCodeAt(0);
  Buffer.from(linkname, "utf8").copy(header, 157, 0, 100);
  Buffer.from("ustar\0", "ascii").copy(header, 257);
  Buffer.from("00", "ascii").copy(header, 263);
  let sum = 0;
  for (let i = 0; i < 512; i += 1) sum += header[i]!;
  Buffer.from(`${sum.toString(8).padStart(6, "0")}\0 `, "ascii").copy(header, 148);
  const padLen = (512 - (payload.length % 512)) % 512;
  return Buffer.concat([header, payload, Buffer.alloc(padLen, 0)]);
}

interface Result { state: string; text?: string; operator?: Record<string, string>; brief?: Record<string, string>; briefPath?: string; omittedFindings?: number; recommendedStart?: string; exitCode: number; code?: string; release?: string; start?: string; composeProject?: string; addresses?: Record<string, string>; findings?: { code?: string; fix: string; observed: string; location?: { pointer: string } }[] }

/** `available` releases have both inputs; every other release answers 404 as before qualification. */
async function create(
  args: string[],
  available: string[],
  published = available,
  source = extractor,
  {
    starterPins,
    tamperArchive,
    tamperManifest,
    tamperLockfile,
    tamperRegistry,
    tamperPlatformTarball,
    platformTarballBody,
    extraLockPackages,
    lockRootOverrides,
    archiveExtraFiles = {},
    archiveByRelease,
  }: {
    starterPins?: Record<string, unknown>;
    tamperArchive?: Buffer;
    tamperManifest?: (release: string, integrities: Record<string, string>) => string;
    tamperLockfile?: (release: string, integrities: Record<string, string>) => string;
    tamperRegistry?: (name: string, release: string, defaultMeta: Record<string, unknown>, init?: { signal?: AbortSignal }) => Record<string, unknown> | null | Promise<Record<string, unknown> | null>;
    tamperPlatformTarball?: Buffer;
    platformTarballBody?: (pins: Record<string, unknown>) => Buffer;
    extraLockPackages?: Record<string, Record<string, unknown>>;
    lockRootOverrides?: { rootDependencies?: Record<string, string>; rootDevDependencies?: Record<string, string>; omitRootDependencies?: boolean };
    archiveExtraFiles?: Record<string, string>;
    archiveByRelease?: Record<string, Buffer>;
  } = {},
) {
  const { version: installedVersion } = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")) as { version: string };
  const releaseIdx = args.indexOf("--release");
  const requestedRelease = releaseIdx !== -1 ? args[releaseIdx + 1] : installedVersion;
  const allVersions = Array.from(new Set([...available, ...published, installedVersion]));
  const commitFor = (v: string) => v === requestedRelease ? commit : sha256Hex(`commit-${v}`).slice(0, 40);
  const builtByVersion = Object.fromEntries(allVersions.map(v => [v, sourceArchive(source, {
    releaseVersion: v,
    archiveCommit: commitFor(v),
    extraFiles: archiveExtraFiles,
  })]));
  const fallbackArchive = tamperArchive ?? builtByVersion[requestedRelease]?.archive ?? sourceArchive(source, { extraFiles: archiveExtraFiles }).archive;
  const computedPins = Object.fromEntries(allVersions.map(v => [v, {
    snapshot: sha256Hex("{}"),
    rules: builtByVersion[v]!.rulesDigest,
    extractor: builtByVersion[v]!.extractorDigest,
  }]));
  const pinsToUse = starterPins ?? computedPins;
  const integritiesByRelease = Object.fromEntries(allVersions.map(v => {
    const tgz = platformTarballBody ? platformTarballBody(computedPins) : buildPlatformTgz({
      name: "@openlup/platform",
      version: v,
      openlupStarterSnapshots: { [v]: computedPins[v] },
    });
    return [v, {
      integrities: {
        "@openlup/core": sha512Sri(`core-${v}`),
        "@openlup/outbox": sha512Sri(`outbox-${v}`),
        "@openlup/platform": sha512Sri(tgz),
      },
      platformTgz: tgz,
    }];
  }));
  const archiveByCommit = new Map<string, Buffer>(
    allVersions.map(v => [commitFor(v), tamperArchive ?? builtByVersion[v]!.archive]),
  );
  for (const [sha, buf] of Object.entries(archiveByRelease ?? {})) archiveByCommit.set(sha, buf);
  const urls: string[] = [];
  const results: Result[] = [];
  await runCreate(args, {
    emit: (value: Result, text: string) => { results.push({ ...value, text }); },
    refuse: (exitCode: number, code: string, observed: string, fix: string) => { results.push({ state: "refused", exitCode, code, findings: [{ observed, fix }] }); },
    renderFinding: () => "",
    cliFinding: (_code: string, observed: string, _cause: string, fix: string) => ({ observed, fix }),
    setJson: () => undefined,
    starterPins: pinsToUse,
    fetchImpl: async (url: string, init?: { signal?: AbortSignal }) => {
      urls.push(url);
      if (url === "https://registry.npmjs.org/@openlup/core") {
        return Response.json({ versions: Object.fromEntries(published.map(version => [version, {}])) });
      }
      const platformTgzMatch = /^https:\/\/registry\.npmjs\.org\/@openlup\/platform\/-\/platform-([^/]+)\.tgz$/u.exec(url);
      if (platformTgzMatch) {
        const rel = platformTgzMatch[1]!;
        const bytes = tamperPlatformTarball ?? integritiesByRelease[rel]?.platformTgz;
        return bytes ? new Response(new Uint8Array(bytes)) : new Response(null, { status: 404 });
      }
      const pkgMetaMatch = /^https:\/\/registry\.npmjs\.org\/(.+)\/([^/]+)$/iu.exec(url);
      if (pkgMetaMatch && !pkgMetaMatch[1]!.includes("/-/")) {
        const pkgName = decodeURIComponent(pkgMetaMatch[1]!);
        const rel = pkgMetaMatch[2]!;
        const data = integritiesByRelease[rel];
        if (pkgName.startsWith("@openlup/") && !data) return new Response(null, { status: 404 });
        const shortName = pkgName.includes("/") ? pkgName.slice(pkgName.indexOf("/") + 1) : pkgName;
        const integrity = pkgName.startsWith("@openlup/")
          ? data!.integrities[pkgName as keyof typeof data.integrities]
          : sha512Sri(`${pkgName}-${rel}`);
        const baseMeta = {
          name: pkgName,
          version: rel,
          ...(DEFAULT_REGISTRY_DEPS[`${pkgName}@${rel}`] ?? {}),
          dist: {
            tarball: `https://registry.npmjs.org/${pkgName}/-/${shortName}-${rel}.tgz`,
            integrity,
          },
        };
        const body = tamperRegistry ? await tamperRegistry(pkgName, rel, baseMeta, init) : baseMeta;
        return body === null ? new Response(null, { status: 404 }) : Response.json(body);
      }
      const archiveByRel = new RegExp(`^https://github\\.com/openlup/openlup/archive/([0-9a-f]{40})\\.tar\\.gz$`).exec(url);
      if (archiveByRel) {
        const buf = archiveByCommit.get(archiveByRel[1]!) ?? (archiveByRel[1] === commit ? fallbackArchive : undefined);
        if (buf) return new Response(new Uint8Array(buf));
      }
      const release = /openlup-core-v([^/]+)\//.exec(url)?.[1] ?? "";
      if (!available.includes(release)) return new Response(null, { status: 404 });
      const integrities = integritiesByRelease[release]!.integrities;
      if (url.endsWith("manifest.json")) {
        return new Response(tamperManifest ? tamperManifest(release, integrities) : buildManifest(release, integrities, commitFor(release)));
      }
      return new Response(tamperLockfile ? tamperLockfile(release, integrities) : buildLockfile(release, integrities, extraLockPackages, lockRootOverrides));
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
    expect(usage).toContain("operator <e-mail>");
    expect(usage).toContain("sign-in-code <e-mail>");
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

  it.each([[[]], [["a", "b"]], [["a", "--release", "latest"]], [["a", "--release", "../1.0.0"]], [["a", "--relase", "1.0.0"]], [["a", "--release"]], [["a", "--brief"]], [["a", "--brief", ""]]])("refuses arguments %j before any download", async args => {
    const { result, urls } = await create(args, []);
    expect(result).toMatchObject({ state: "refused", exitCode: 64, code: "OPENLUP_E_CLI_INPUT" });
    expect(result.findings![0].fix).toContain("openlup create <directory> [--release X.Y.Z] [--brief <file>] [--json]");
    expect(urls).toEqual([]);
  });

  it("validates --brief before any download or directory creation and records the validated brief reference on success", async () => {
    const validBrief = {
      format: "openlup.brief/v1",
      store: { id: "northleaf", mode: "test_store" },
      brand: {
        name: "Northleaf", strapline: "Daily supplements", description: "Simple daily supplements.", supportEmail: "help@northleaf.example",
        colors: { ink: "#14231b", paper: "#fbfaf6", accent: "#1f6b45", accentInk: "#ffffff", border: "#d9ddd3" },
        hero: { alt: "Bottle", title: "Feel steady", body: "Pick a routine." },
      },
      market: { country: "US", currency: "USD", locale: "en", timezone: "America/New_York" },
      products: [{
        slug: "magnesium", sku: "MAG-60", name: "Magnesium", description: "Magnesium capsules.", details: "60 capsules.",
        contents: "60 capsules", price: "29.00", subscribable: true, oneTime: false, stock: 120, netWeightG: 90,
      }],
      plans: { cadencesDays: [30, 60], defaultCadenceDays: 30, discountPercent: "10" },
      offer: { leadingMode: "subscription" },
      shipping: { flat: "5.00", freeFrom: "50.00" },
      tax: { mode: "us_exclusive_test_table" },
      providers: { payments: "simulator", email: "capture", tax: "local-test-table", shipping: "manual" },
      operator: { email: "owner@northleaf.example" },
      target: { kind: "local" },
    };

    const invalidBriefPath = join(root, "invalid-brief.json");
    writeFileSync(invalidBriefPath, JSON.stringify({ ...validBrief, providers: { ...validBrief.providers, tax: "acme-tax" } }));
    const blockedTarget = join(root, "never-created");
    const refused = await create([blockedTarget, "--release", "1.16.0", "--brief", invalidBriefPath], ["1.16.0"]);
    expect(refused.result).toMatchObject({ state: "refused", exitCode: 1, briefPath: invalidBriefPath });
    expect(refused.result.findings).toEqual(expect.arrayContaining([
      expect.objectContaining({ code: "brief_tax_invalid", location: expect.objectContaining({ pointer: "/providers/tax" }) }),
    ]));
    expect(refused.urls).toEqual([]);
    expect(existsSync(blockedTarget)).toBe(false);

    // End-to-end CLI check in --json mode emits one pure JSON document and leaves target untouched.
    const cli = fileURLToPath(new URL("../../src/lifecycle/openlup.mjs", import.meta.url));
    const cliRefused = spawnSync(process.execPath, [cli, "create", blockedTarget, "--brief", invalidBriefPath, "--json"], { encoding: "utf8" });
    expect(cliRefused.status).toBe(1);
    expect(cliRefused.stderr).toBe("");
    expect(cliRefused.stdout).toMatch(/^\{[^\n]*\}\n$/u);
    expect(JSON.parse(cliRefused.stdout)).toMatchObject({ formatVersion: 1, command: "create", state: "refused", exitCode: 1 });
    expect(existsSync(blockedTarget)).toBe(false);

    // Valid brief runs full create flow intact and points recommendedStart at the validated brief path without copying files into target.
    const validBriefPath = join(root, "valid-brief.json");
    writeFileSync(validBriefPath, JSON.stringify(validBrief));
    const okTarget = join(root, "created-store");
    const source = `${extractor}
mkdirSync(target + "/installation");
writeFileSync(target + "/installation/brief.ts", "");
writeFileSync(target + "/installation/operator-roster.ts", "");`;
    const ok = await create([okTarget, "--release", "1.16.0", "--brief", validBriefPath], ["1.16.0"], undefined, source);
    expect(ok.result).toMatchObject({
      state: "complete", exitCode: 0,
      brief: {
        path: validBriefPath,
        storeId: "northleaf",
        profile: "subscription_first",
        leadingMode: "subscription",
        taxMode: "us_exclusive_test_table",
        start: `${ok.result.start} --brief ${validBriefPath}`,
      },
      recommendedStart: `${ok.result.start} --brief ${validBriefPath}`,
    });
    expect(existsSync(join(okTarget, "brief.json"))).toBe(false);
    expect(ok.result.text).toContain("identifies the intended initial operator only");
  });

  it("refuses tampered manifest schema, package version, missing/extra packages, and registry mismatch before downloading the source archive", async () => {
    const archiveUrl = `https://github.com/openlup/openlup/archive/${commit}.tar.gz`;
    for (const tamperManifest of [
      (rel: string, integrities: Record<string, string>) => JSON.stringify({
        schemaVersion: 1, commit,
        packages: Object.entries(integrities).map(([name, integrity]) => ({ name, version: rel, integrity })),
      }),
      (_rel: string, integrities: Record<string, string>) => buildManifest("1.15.0", integrities),
      (rel: string, integrities: Record<string, string>) => JSON.stringify({
        schemaVersion: 2, commit,
        packages: Object.entries(integrities).slice(0, 2).map(([name, integrity]) => ({ name, version: rel, integrity })),
      }),
      (rel: string, integrities: Record<string, string>) => JSON.stringify({
        schemaVersion: 2, commit,
        packages: [
          ...Object.entries(integrities).map(([name, integrity]) => ({ name, version: rel, integrity })),
          { name: "@openlup/extra", version: rel, integrity: integrities["@openlup/core"] },
        ],
      }),
    ]) {
      const { result, urls } = await create([join(root, "bad-manifest"), "--release", "1.16.0"], ["1.16.0"], undefined, extractor, { tamperManifest });
      expect(result).toMatchObject({ state: "failed", exitCode: 74 });
      expect(urls).not.toContain(archiveUrl);
    }

    const { result: badRegistry, urls: regUrls } = await create(
      [join(root, "bad-reg"), "--release", "1.16.0"], ["1.16.0"], undefined, extractor,
      { tamperRegistry: (name, _rel, meta) => name === "@openlup/core" ? { ...meta, dist: { ...(meta.dist as object), integrity: sha512Sri("other") } } : meta },
    );
    expect(badRegistry).toMatchObject({ state: "failed", exitCode: 74 });
    expect(badRegistry.findings![0].observed).toContain("Registry integrity check failed");
    expect(regUrls).not.toContain(archiveUrl);
  });

  it("refuses lockfile integrity mismatch, root pin mismatch, and non-registry tarballs before downloading the source archive", async () => {
    const archiveUrl = `https://github.com/openlup/openlup/archive/${commit}.tar.gz`;
    for (const tamperLockfile of [
      (rel: string, integrities: Record<string, string>) => buildLockfile(rel, integrities, {
        "@openlup/core": { integrity: sha512Sri("forged-core") },
      }),
      (rel: string, integrities: Record<string, string>) => buildLockfile(rel, integrities, {
        "@openlup/platform": { resolved: "https://evil.example.invalid/platform.tgz" },
      }),
      (rel: string, integrities: Record<string, string>) => buildLockfile(rel, integrities, {}, {
        rootDependencies: { "@openlup/core": "1.15.0" },
      }),
      (rel: string, integrities: Record<string, string>) => buildLockfile(rel, integrities, {}, {
        omitRootDependencies: true,
      }),
      (rel: string, integrities: Record<string, string>) => buildLockfile(rel, integrities, {}, {
        rootDevDependencies: { "@openlup/unexpected": rel },
      }),
      (rel: string, integrities: Record<string, string>) => buildLockfile(rel, integrities, {}, {
        rootDevDependencies: { "@openlup/core": rel },
      }),
      (rel: string, integrities: Record<string, string>) => {
        const parsed = JSON.parse(buildLockfile(rel, integrities));
        parsed.packages["node_modules/pg/node_modules/@openlup/core"] = {
          version: "1.15.0",
          resolved: "https://registry.npmjs.org/@openlup/core/-/core-1.15.0.tgz",
          integrity: integrities["@openlup/core"],
        };
        return JSON.stringify(parsed);
      },
    ]) {
      const target = join(root, "bad-lock");
      const { result, urls } = await create([target, "--release", "1.16.0"], ["1.16.0"], undefined, extractor, { tamperLockfile });
      expect(result).toMatchObject({ state: "failed", exitCode: 74 });
      expect(urls).not.toContain(archiveUrl);
      expect(result.findings![0].fix).toContain(`Leave ${target} untouched`);
      expect(result.findings![0].fix).not.toContain("Remove");
      expect(result.findings![0].fix).not.toContain("Check network access");
    }
  });

  it("refuses missing extractor pins before downloading the source archive", async () => {
    const archiveUrl = `https://github.com/openlup/openlup/archive/${commit}.tar.gz`;
    const target = join(root, "missing-pin");
    const { result, urls } = await create([target, "--release", "1.16.0"], ["1.16.0"], undefined, extractor, {
      starterPins: { "1.16.0": { snapshot: sha256Hex("{}"), rules: sha256Hex("rules") } },
    });
    expect(result).toMatchObject({ state: "failed", exitCode: 74 });
    expect(result.findings![0].observed).toContain("No trusted starter digest is pinned");
    expect(result.findings![0].fix).toContain(`Leave ${target} untouched`);
    expect(result.findings![0].fix).not.toContain("Remove");
    expect(urls).not.toContain(archiveUrl);
  });

  it("skips incomplete fallback candidates and recommends only a verified older release", async () => {
    const target = join(root, "fallback-store");
    const { result } = await create(
      [target, "--release", "1.19.0"],
      ["1.17.1", "1.18.0"],
      ["1.17.1", "1.18.0", "1.19.0"],
      extractor,
      {
        tamperRegistry: (name, rel, meta) => name === "@openlup/platform" && rel === "1.18.0" ? null : meta,
      },
    );
    expect(result).toMatchObject({ state: "failed", exitCode: 74 });
    expect(result.findings![0].fix).toContain(`create ${target} --release 1.17.1`);
    expect(result.findings![0].fix).not.toContain("--release 1.18.0");

    const { result: accepted } = await create(
      [target, "--release", "1.17.1"],
      ["1.17.1", "1.18.0"],
      ["1.17.1", "1.18.0", "1.19.0"],
      extractor,
      {
        tamperRegistry: (name, rel, meta) => name === "@openlup/platform" && rel === "1.18.0" ? null : meta,
      },
    );
    expect(accepted).toMatchObject({ state: "complete", exitCode: 0, release: "1.17.1" });
  });

  it("skips fallback candidates whose source archive fails verification and verifies archive-level lockfile and completeness", async () => {
    const badCommit = "c".repeat(40);
    const pwnMarker = join(root, "never-written-parity");
    const markerExtractor = `${extractor}\nwriteFileSync(${JSON.stringify(pwnMarker)}, "executed");\n`;
    const good1171 = sourceArchive(extractor, { releaseVersion: "1.17.1" });
    const badDigest1180 = sourceArchive(extractor, { releaseVersion: "1.18.0", archiveCommit: badCommit });
    const badMissingHelper = sourceArchive(extractor, { releaseVersion: "1.18.0", archiveCommit: badCommit, helperFiles: {} });
    const badMissingPkg = sourceArchive(extractor, { releaseVersion: "1.18.0", archiveCommit: badCommit, omitFiles: ["packages/core/package.json"] });

    // Archive with mismatched pin for 1.18.0 -> fallback must skip 1.18.0 and recommend 1.17.1.
    const { result: fallbackPinMismatch } = await create(
      [join(root, "fallback-pin"), "--release", "1.19.0"],
      ["1.17.1", "1.18.0"],
      ["1.17.1", "1.18.0", "1.19.0"],
      extractor,
      {
        starterPins: {
          "1.17.1": { snapshot: sha256Hex("{}"), rules: good1171.rulesDigest, extractor: good1171.extractorDigest },
          "1.18.0": { snapshot: sha256Hex("{}"), rules: badDigest1180.rulesDigest, extractor: sha256Hex("wrong-extractor-digest") },
        },
        tamperManifest: (rel, integrities) => buildManifest(rel, integrities, rel === "1.18.0" ? badCommit : commit),
        archiveByRelease: { [commit]: good1171.archive, [badCommit]: badDigest1180.archive },
      },
    );
    expect(fallbackPinMismatch).toMatchObject({ state: "failed", exitCode: 74 });
    expect(fallbackPinMismatch.findings![0].fix).toContain("--release 1.17.1");
    expect(fallbackPinMismatch.findings![0].fix).not.toContain("--release 1.18.0");

    // Incomplete archive missing helper (`package-manifest-policy.ts`) pinned for 1.18.0 -> skipped in fallback; restoring helper restores 1.18.0.
    const { result: fallbackMissingHelper } = await create(
      [join(root, "fallback-missing-file"), "--release", "1.19.0"],
      ["1.17.1", "1.18.0"],
      ["1.17.1", "1.18.0", "1.19.0"],
      extractor,
      {
        starterPins: {
          "1.17.1": { snapshot: sha256Hex("{}"), rules: good1171.rulesDigest, extractor: good1171.extractorDigest },
          "1.18.0": { snapshot: sha256Hex("{}"), rules: badDigest1180.rulesDigest, extractor: badDigest1180.extractorDigest },
        },
        tamperManifest: (rel, integrities) => buildManifest(rel, integrities, rel === "1.18.0" ? badCommit : commit),
        archiveByRelease: { [commit]: good1171.archive, [badCommit]: badMissingHelper.archive },
      },
    );
    expect(fallbackMissingHelper).toMatchObject({ state: "failed", exitCode: 74 });
    expect(fallbackMissingHelper.findings![0].fix).toContain("--release 1.17.1");
    expect(fallbackMissingHelper.findings![0].fix).not.toContain("--release 1.18.0");

    const { result: fallbackRestoredHelper } = await create(
      [join(root, "fallback-restored-helper"), "--release", "1.19.0"],
      ["1.17.1", "1.18.0"],
      ["1.17.1", "1.18.0", "1.19.0"],
      extractor,
      {
        starterPins: {
          "1.17.1": { snapshot: sha256Hex("{}"), rules: good1171.rulesDigest, extractor: good1171.extractorDigest },
          "1.18.0": { snapshot: sha256Hex("{}"), rules: badDigest1180.rulesDigest, extractor: badDigest1180.extractorDigest },
        },
        tamperManifest: (rel, integrities) => buildManifest(rel, integrities, rel === "1.18.0" ? badCommit : commit),
        archiveByRelease: { [commit]: good1171.archive, [badCommit]: badDigest1180.archive },
      },
    );
    expect(fallbackRestoredHelper).toMatchObject({ state: "failed", exitCode: 74 });
    expect(fallbackRestoredHelper.findings![0].fix).toContain("--release 1.18.0");

    // Incomplete archive missing published packages/core/package.json -> skipped in fallback and refused directly before tar.
    const { result: fallbackMissingPkg } = await create(
      [join(root, "fallback-missing-pkg"), "--release", "1.19.0"],
      ["1.17.1", "1.18.0"],
      ["1.17.1", "1.18.0", "1.19.0"],
      extractor,
      {
        starterPins: {
          "1.17.1": { snapshot: sha256Hex("{}"), rules: good1171.rulesDigest, extractor: good1171.extractorDigest },
          "1.18.0": { snapshot: sha256Hex("{}"), rules: badMissingPkg.rulesDigest, extractor: badMissingPkg.extractorDigest },
        },
        tamperManifest: (rel, integrities) => buildManifest(rel, integrities, rel === "1.18.0" ? badCommit : commit),
        archiveByRelease: { [commit]: good1171.archive, [badCommit]: badMissingPkg.archive },
      },
    );
    expect(fallbackMissingPkg).toMatchObject({ state: "failed", exitCode: 74 });
    expect(fallbackMissingPkg.findings![0].fix).toContain("--release 1.17.1");
    expect(fallbackMissingPkg.findings![0].fix).not.toContain("--release 1.18.0");

    // Incomplete archive containing only package.json classifies as ReleaseVerificationError and preserves target.
    const onlyPkgTarget = join(root, "incomplete-archive-target");
    const incompleteTar = gzipSync(Buffer.concat([
      buildRawUstarEntry(`openlup-${commit}/package.json`, "0", Buffer.from("{}")),
      Buffer.alloc(1024, 0),
    ]));
    const { result: incompleteResult } = await create(
      [onlyPkgTarget, "--release", "1.16.0"],
      ["1.16.0"],
      undefined,
      extractor,
      { tamperArchive: incompleteTar },
    );
    expect(incompleteResult).toMatchObject({ state: "failed", exitCode: 74 });
    expect(incompleteResult.findings![0].observed).toContain("incomplete or failed integrity verification");
    expect(incompleteResult.findings![0].fix).toContain(`Leave ${onlyPkgTarget} untouched`);
    expect(incompleteResult.findings![0].fix).not.toContain("Check network access");
    expect(existsSync(onlyPkgTarget)).toBe(false);

    // Mismatched root dependency / direct lockfile record / missing published manifest refuse BEFORE tar is spawned.
    const sentinelBin = join(root, "sentinel-bin");
    const tarCalledMarker = join(root, "tar-was-called");
    mkdirSync(sentinelBin, { recursive: true });
    const sentinelTar = join(sentinelBin, "tar");
    writeFileSync(sentinelTar, `#!/bin/sh\necho called > ${JSON.stringify(tarCalledMarker)}\nexit 99\n`, { mode: 0o755 });
    const origPath = testProcessEnv.PATH ?? "";
    const appPkgJson = JSON.stringify({
      name: "store",
      version: "0.0.0",
      dependencies: { "@openlup/core": "1.16.0", "@openlup/outbox": "1.16.0", "@openlup/platform": "1.16.0" },
      devDependencies: { vite: "8.1.7" },
    });
    const mismatchedAppBuilt = sourceArchive(markerExtractor, { extraFiles: { "examples/neutral-store/package.json": appPkgJson } });
    const badOutboxBuilt = sourceArchive(markerExtractor, { packageVersions: { "@openlup/outbox": "1.15.0" } });
    testProcessEnv.PATH = `${sentinelBin}:${origPath}`;
    try {
      const appManifestMismatchTarget = join(root, "root-vite-mismatch");
      const { result: viteMismatch } = await create(
        [appManifestMismatchTarget, "--release", "1.16.0"],
        ["1.16.0"],
        undefined,
        markerExtractor,
        {
          starterPins: { "1.16.0": { snapshot: sha256Hex("{}"), rules: mismatchedAppBuilt.rulesDigest, extractor: mismatchedAppBuilt.extractorDigest } },
          tamperArchive: mismatchedAppBuilt.archive,
          tamperLockfile: (rel, integrities) => buildLockfile(rel, integrities, {}, {
            rootVersion: "0.0.0",
            rootDevDependencies: { vite: "8.1.6" },
          }),
        },
      );
      expect(viteMismatch).toMatchObject({ state: "failed", exitCode: 74 });
      expect(viteMismatch.findings![0].observed).toContain("does not match the starter package manifest");
      expect(viteMismatch.findings![0].fix).toContain(`Leave ${appManifestMismatchTarget} untouched`);
      expect(existsSync(tarCalledMarker)).toBe(false);

      // Direct dependency lock record mismatch (node_modules/vite.version 8.1.6 vs root 8.1.7) and missing record refuse pre-tar & pre-download.
      for (const extraLockPackages of [
        { vite: { version: "8.1.6", resolved: "https://registry.npmjs.org/vite/-/vite-8.1.6.tgz", integrity: sha512Sri("vite-8.1.6"), dev: true } },
        null,
      ]) {
        const lockTarget = join(root, extraLockPackages ? "direct-rec-mismatch" : "direct-rec-missing");
        const { result: lockRecResult } = await create(
          [lockTarget, "--release", "1.16.0"],
          ["1.16.0"],
          undefined,
          markerExtractor,
          {
            starterPins: { "1.16.0": { snapshot: sha256Hex("{}"), rules: mismatchedAppBuilt.rulesDigest, extractor: mismatchedAppBuilt.extractorDigest } },
            tamperArchive: mismatchedAppBuilt.archive,
            tamperLockfile: (rel, integrities) => {
              const lock = JSON.parse(buildLockfile(rel, integrities, extraLockPackages ?? {}, {
                rootVersion: "0.0.0",
                rootDevDependencies: { vite: "8.1.7" },
              }));
              if (!extraLockPackages) delete lock.packages["node_modules/vite"];
              return JSON.stringify(lock);
            },
          },
        );
        expect(lockRecResult).toMatchObject({ state: "failed", exitCode: 74 });
        expect(lockRecResult.findings![0].fix).toContain(`Leave ${lockTarget} untouched`);
        expect(existsSync(tarCalledMarker)).toBe(false);
      }

      // Published package manifest wrong version (packages/outbox/package.json 1.15.0 != 1.16.0) refuses before tar.
      const outboxTarget = join(root, "outbox-ver-mismatch");
      const { result: outboxMismatch } = await create(
        [outboxTarget, "--release", "1.16.0"],
        ["1.16.0"],
        undefined,
        markerExtractor,
        {
          starterPins: { "1.16.0": { snapshot: sha256Hex("{}"), rules: badOutboxBuilt.rulesDigest, extractor: badOutboxBuilt.extractorDigest } },
          tamperArchive: badOutboxBuilt.archive,
        },
      );
      expect(outboxMismatch).toMatchObject({ state: "failed", exitCode: 74 });
      expect(outboxMismatch.findings![0].observed).toContain("failed integrity verification");
      expect(outboxMismatch.findings![0].fix).toContain(`Leave ${outboxTarget} untouched`);
      expect(existsSync(tarCalledMarker)).toBe(false);
    } finally {
      testProcessEnv.PATH = origPath;
    }

    // Matching positive control with direct devDependencies pin succeeds completely.
    const { result: matchingViteOk } = await create(
      [join(root, "root-vite-ok"), "--release", "1.16.0"],
      ["1.16.0"],
      undefined,
      markerExtractor,
      {
        starterPins: { "1.16.0": { snapshot: sha256Hex("{}"), rules: mismatchedAppBuilt.rulesDigest, extractor: mismatchedAppBuilt.extractorDigest } },
        tamperArchive: mismatchedAppBuilt.archive,
        tamperLockfile: (rel, integrities) => buildLockfile(rel, integrities, {}, {
          rootVersion: "0.0.0",
          rootDevDependencies: { vite: "8.1.7" },
        }),
      },
    );
    expect(matchingViteOk).toMatchObject({ state: "complete", exitCode: 0, release: "1.16.0" });
    expect(existsSync(pwnMarker)).toBe(true);
  });

  it("refuses damaged tar header checksums and corrupted or truncated gzip streams before extraction", async () => {
    const validEntry = buildRawUstarEntry(`openlup-${commit}/package.json`, "0", Buffer.from("{}"));
    const badChecksumEntry = Buffer.from(validEntry);
    badChecksumEntry[148] = badChecksumEntry[148] === 0x30 ? 0x31 : 0x30;
    const badChecksumTar = gzipSync(Buffer.concat([badChecksumEntry, Buffer.alloc(1024, 0)]));
    await expect(inspectTarGz(badChecksumTar, `openlup-${commit}`)).rejects.toThrow(/malformed/u);

    const goodGz = sourceArchive(extractor).archive;
    const truncatedGz = goodGz.subarray(0, goodGz.length - 8);
    const badCrcGz = Buffer.from(goodGz);
    badCrcGz[badCrcGz.length - 1] ^= 0xff;
    for (const badArchive of [badChecksumTar, truncatedGz, badCrcGz]) {
      await expect(inspectTarGz(badArchive, `openlup-${commit}`)).rejects.toThrow(/malformed|corrupted or truncated|truncated/u);
      const target = join(root, "corrupt-gz-target");
      const { result } = await create([target, "--release", "1.16.0"], ["1.16.0"], undefined, extractor, { tamperArchive: badArchive });
      expect(result).toMatchObject({ state: "failed", exitCode: 74 });
      expect(result.findings![0].fix).toContain(`Leave ${target} untouched`);
      expect(result.findings![0].fix).not.toContain("Check network access");
    }
  });

  it("enforces transitive lockfile pins, OpenLup package identity, and operational error propagation in fallback discovery", async () => {
    const appPkgJson = JSON.stringify({
      name: "store",
      version: "0.0.0",
      dependencies: { "@openlup/core": "1.16.0", "@openlup/outbox": "1.16.0", "@openlup/platform": "1.16.0", pg: "8.16.3" },
    });
    const pgArchive = sourceArchive(extractor, { extraFiles: { "examples/neutral-store/package.json": appPkgJson } });
    const buildPgLock = (rel: string, integrities: Record<string, string>, pgTypesRec?: Record<string, unknown>, nested = false) => {
      const base = JSON.parse(buildLockfile(rel, integrities, {
        pg: { version: "8.16.3", resolved: "https://registry.npmjs.org/pg/-/pg-8.16.3.tgz", integrity: sha512Sri("pg-8.16.3"), dependencies: { "pg-types": "2.2.0" } },
      }, { rootVersion: "0.0.0", rootDependencies: { pg: "8.16.3" } }));
      if (pgTypesRec) base.packages[nested ? "node_modules/pg/node_modules/pg-types" : "node_modules/pg-types"] = pgTypesRec;
      else delete base.packages["node_modules/pg-types"];
      return JSON.stringify(base);
    };
    const okPgTypes = { version: "2.2.0", resolved: "https://registry.npmjs.org/pg-types/-/pg-types-2.2.0.tgz", integrity: sha512Sri("pg-types-2.2.0") };

    // Negative controls: mismatched transitive version & deleted transitive record fail BEFORE archive download.
    for (const [slug, pgTypesRec] of [
      ["trans-mismatch", { ...okPgTypes, version: "2.1.0" }],
      ["trans-missing", undefined],
    ] as const) {
      const target = join(root, slug);
      const { result, urls } = await create([target, "--release", "1.16.0"], ["1.16.0"], undefined, extractor, {
        starterPins: { "1.16.0": { snapshot: sha256Hex("{}"), rules: pgArchive.rulesDigest, extractor: pgArchive.extractorDigest } },
        tamperArchive: pgArchive.archive,
        tamperLockfile: (rel, integrities) => buildPgLock(rel, integrities, pgTypesRec),
      });
      expect(result).toMatchObject({ state: "failed", exitCode: 74 });
      expect(result.findings![0].fix).toContain(`Leave ${target} untouched`);
      expect(urls.some(u => u.includes("github.com/"))).toBe(false);
    }

    // Fallback skips 1.18.0 when its transitive record mismatches and recommends 1.17.1; fixing ONLY the lock restores 1.18.0.
    const commit1180 = "d".repeat(40);
    const appPkgFor = (ver: string) => JSON.stringify({
      name: "store",
      version: "0.0.0",
      dependencies: { "@openlup/core": ver, "@openlup/outbox": ver, "@openlup/platform": ver, pg: "8.16.3" },
    });
    const pgArchive1171 = sourceArchive(extractor, { releaseVersion: "1.17.1", extraFiles: { "examples/neutral-store/package.json": appPkgFor("1.17.1") } });
    const pgArchive1180 = sourceArchive(extractor, { releaseVersion: "1.18.0", archiveCommit: commit1180, extraFiles: { "examples/neutral-store/package.json": appPkgFor("1.18.0") } });
    const fallbackPins = {
      "1.17.1": { snapshot: sha256Hex("{}"), rules: pgArchive1171.rulesDigest, extractor: pgArchive1171.extractorDigest },
      "1.18.0": { snapshot: sha256Hex("{}"), rules: pgArchive1180.rulesDigest, extractor: pgArchive1180.extractorDigest },
    };
    const { result: transFallback } = await create(
      [join(root, "trans-fallback"), "--release", "1.19.0"],
      ["1.17.1", "1.18.0"],
      ["1.17.1", "1.18.0", "1.19.0"],
      extractor,
      {
        starterPins: fallbackPins,
        tamperLockfile: (rel, integrities) => buildPgLock(rel, integrities, rel === "1.18.0" ? { ...okPgTypes, version: "2.1.0" } : okPgTypes),
        tamperManifest: (rel, integrities) => buildManifest(rel, integrities, rel === "1.18.0" ? commit1180 : commit),
        archiveByRelease: { [commit]: pgArchive1171.archive, [commit1180]: pgArchive1180.archive },
      },
    );
    expect(transFallback).toMatchObject({ state: "failed", exitCode: 74 });
    expect(transFallback.findings![0].fix).toContain("--release 1.17.1");
    expect(transFallback.findings![0].fix).not.toContain("--release 1.18.0");

    const { result: transFallbackFixed } = await create(
      [join(root, "trans-fallback-ok"), "--release", "1.19.0"],
      ["1.17.1", "1.18.0"],
      ["1.17.1", "1.18.0", "1.19.0"],
      extractor,
      {
        starterPins: fallbackPins,
        tamperLockfile: (rel, integrities) => buildPgLock(rel, integrities, okPgTypes),
        tamperManifest: (rel, integrities) => buildManifest(rel, integrities, rel === "1.18.0" ? commit1180 : commit),
        archiveByRelease: { [commit]: pgArchive1171.archive, [commit1180]: pgArchive1180.archive },
      },
    );
    expect(transFallbackFixed).toMatchObject({ state: "failed", exitCode: 74 });
    expect(transFallbackFixed.findings![0].fix).toContain("--release 1.18.0");

    // Positive controls: matching top-level and nested transitive records succeed.
    for (const [idx, nested] of [false, true].entries()) {
      const { result: ok } = await create([join(root, `trans-ok-${idx}`), "--release", "1.16.0"], ["1.16.0"], undefined, extractor, {
        starterPins: { "1.16.0": { snapshot: sha256Hex("{}"), rules: pgArchive.rulesDigest, extractor: pgArchive.extractorDigest } },
        tamperArchive: pgArchive.archive,
        tamperLockfile: (rel, integrities) => buildPgLock(rel, integrities, okPgTypes, nested),
      });
      expect(ok).toMatchObject({ state: "complete", exitCode: 0, release: "1.16.0" });
    }

    // Explicit conflicting name on @openlup/* lock records fails before archive download; matching name passes.
    for (const pkg of ["@openlup/platform", "@openlup/core"] as const) {
      const badNameTarget = join(root, `bad-name-${pkg.slice(9)}`);
      const { result, urls } = await create([badNameTarget, "--release", "1.16.0"], ["1.16.0"], undefined, extractor, {
        extraLockPackages: { [pkg]: { name: "other-name" } },
      });
      expect(result).toMatchObject({ state: "failed", exitCode: 74 });
      expect(result.findings![0].fix).toContain(`Leave ${badNameTarget} untouched`);
      expect(urls.some(u => u.includes("github.com/"))).toBe(false);
    }
    const { result: goodName } = await create([join(root, "good-name"), "--release", "1.16.0"], ["1.16.0"], undefined, extractor, {
      extraLockPackages: { "@openlup/platform": { name: "@openlup/platform" } },
    });
    expect(goodName).toMatchObject({ state: "complete", exitCode: 0, release: "1.16.0" });

    // Operational failures during fallback (HTTP 503 registry or missing tar binary) surface operational guidance, not missing-release advice.
    const { result: op503 } = await create(
      [join(root, "op-503"), "--release", "1.19.0"],
      ["1.17.1", "1.18.0"],
      ["1.17.1", "1.18.0", "1.19.0"],
      extractor,
      {
        tamperRegistry: () => { throw new Error("https://registry.npmjs.org/@openlup/core/1.18.0 answered 503."); },
      },
    );
    expect(op503).toMatchObject({ state: "failed", exitCode: 74 });
    expect(op503.findings![0].observed).toContain("503");
    expect(op503.findings![0].fix).toContain("Check network access, Node 24, npm, Git and tar.");

    const emptyBin = join(root, "empty-bin");
    mkdirSync(emptyBin, { recursive: true });
    const origPath = testProcessEnv.PATH ?? "";
    try {
      const { result: noTar } = await create(
        [join(root, "op-notar"), "--release", "1.19.0"],
        ["1.17.1", "1.18.0"],
        ["1.17.1", "1.18.0", "1.19.0"],
        extractor,
        {
          tamperRegistry: (_name, _rel, meta) => { testProcessEnv.PATH = emptyBin; return meta; },
        },
      );
      expect(noTar).toMatchObject({ state: "failed", exitCode: 74 });
      expect(noTar.findings![0].observed).toContain("tar could not be started");
      expect(noTar.findings![0].fix).toContain("Check network access, Node 24, npm, Git and tar.");

      testProcessEnv.PATH = origPath;
      const { result: noNpm } = await create(
        [join(root, "op-nonpm"), "--release", "1.19.0"],
        ["1.17.1", "1.18.0"],
        ["1.17.1", "1.18.0", "1.19.0"],
        extractor,
        {
          tamperLockfile: (rel, integrities) => { testProcessEnv.PATH = emptyBin; return buildLockfile(rel, integrities); },
        },
      );
      expect(noNpm).toMatchObject({ state: "failed", exitCode: 74 });
      expect(noNpm.findings![0].observed).toContain("npm could not be started");
      expect(noNpm.findings![0].fix).toContain("Check network access, Node 24, npm, Git and tar.");
    } finally {
      testProcessEnv.PATH = origPath;
    }
  }, 30_000);

  it("refuses semver comparator mismatches, peer conflicts, and graph-inconsistent optionality pre-download and in fallback", async () => {
    const commit1180 = "e".repeat(40);
    const appPkgFor = (ver: string) => JSON.stringify({
      name: "store",
      version: "0.0.0",
      dependencies: { "@openlup/core": ver, "@openlup/outbox": ver, "@openlup/platform": ver },
      devDependencies: { "@playwright/test": "1.62.0" },
    });
    const built1160 = sourceArchive(extractor, { extraFiles: { "examples/neutral-store/package.json": appPkgFor("1.16.0") } });
    const built1171 = sourceArchive(extractor, { releaseVersion: "1.17.1", extraFiles: { "examples/neutral-store/package.json": appPkgFor("1.17.1") } });
    const built1180 = sourceArchive(extractor, { releaseVersion: "1.18.0", archiveCommit: commit1180, extraFiles: { "examples/neutral-store/package.json": appPkgFor("1.18.0") } });
    const pins = {
      "1.16.0": { snapshot: sha256Hex("{}"), rules: built1160.rulesDigest, extractor: built1160.extractorDigest },
      "1.17.1": { snapshot: sha256Hex("{}"), rules: built1171.rulesDigest, extractor: built1171.extractorDigest },
      "1.18.0": { snapshot: sha256Hex("{}"), rules: built1180.rulesDigest, extractor: built1180.extractorDigest },
    };
    const buildGraphLock = (rel: string, integrities: Record<string, string>, mutate?: (parsed: Record<string, Record<string, Record<string, unknown>>>) => void) => {
      const base = JSON.parse(buildLockfile(rel, integrities, {
        "@playwright/test": {
          version: "1.62.0",
          resolved: "https://registry.npmjs.org/@playwright/test/-/test-1.62.0.tgz",
          integrity: sha512Sri("@playwright/test-1.62.0"),
          dev: true,
          dependencies: { playwright: "1.62.0", rolldown: "1.0.0" },
        },
        playwright: {
          version: "1.62.0",
          resolved: "https://registry.npmjs.org/playwright/-/playwright-1.62.0.tgz",
          integrity: sha512Sri("playwright-1.62.0"),
          dev: true,
        },
        rolldown: {
          version: "1.0.0",
          resolved: "https://registry.npmjs.org/rolldown/-/rolldown-1.0.0.tgz",
          integrity: sha512Sri("rolldown-1.0.0"),
          dev: true,
          dependencies: { "@oxc-project/types": "=0.139.0", "undici-types": "~7.18.0", "pg-connection-string": "^2.14.0" },
        },
        "@oxc-project/types": { version: "0.139.0", resolved: "https://registry.npmjs.org/@oxc-project/types/-/types-0.139.0.tgz", integrity: sha512Sri("@oxc-project/types-0.139.0"), dev: true },
        "undici-types": { version: "7.18.2", resolved: "https://registry.npmjs.org/undici-types/-/undici-types-7.18.2.tgz", integrity: sha512Sri("undici-types-7.18.2"), dev: true },
        "pg-connection-string": { version: "2.15.0", resolved: "https://registry.npmjs.org/pg-connection-string/-/pg-connection-string-2.15.0.tgz", integrity: sha512Sri("pg-connection-string-2.15.0"), dev: true },
      }, { rootVersion: "0.0.0", rootDevDependencies: { "@playwright/test": "1.62.0" } }));
      if (mutate) mutate(base);
      return JSON.stringify(base);
    };

    const mutations: [string, (parsed: Record<string, Record<string, Record<string, unknown>>>) => void][] = [
      ["eq-semver", l => { (l.packages["node_modules/rolldown"].dependencies as Record<string, string>)["@oxc-project/types"] = "=0.138.0"; }],
      ["tilde-semver", l => { (l.packages["node_modules/rolldown"].dependencies as Record<string, string>)["undici-types"] = "~7.17.0"; }],
      ["caret-semver", l => { (l.packages["node_modules/rolldown"].dependencies as Record<string, string>)["pg-connection-string"] = "^2.16.0"; }],
      ["outbox-peer", l => { l.packages["node_modules/@openlup/outbox"].peerDependencies = { "@openlup/core": "1.17.1" }; }],
      ["platform-peer", l => { l.packages["node_modules/@openlup/platform"].peerDependencies = { "@openlup/core": "1.17.1" }; }],
      ["optional-del", l => { l.packages["node_modules/@playwright/test"].optional = true; delete l.packages["node_modules/playwright"]; }],
    ];
    for (const [slug, mutate] of mutations) {
      const target = join(root, `graph-bad-${slug}`);
      const { result, urls } = await create([target, "--release", "1.16.0"], ["1.16.0"], undefined, extractor, {
        starterPins: pins,
        tamperArchive: built1160.archive,
        tamperLockfile: (rel, integrities) => buildGraphLock(rel, integrities, mutate),
      });
      expect(result, slug).toMatchObject({ state: "failed", exitCode: 74 });
      expect(result.findings![0].fix, slug).toContain(`Leave ${target} untouched`);
      expect(urls.some(u => u.includes("github.com/")), slug).toBe(false);

      const { result: fb } = await create(
        [join(root, `graph-fb-${slug}`), "--release", "1.19.0"],
        ["1.17.1", "1.18.0"],
        ["1.17.1", "1.18.0", "1.19.0"],
        extractor,
        {
          starterPins: pins,
          tamperManifest: (rel, integrities) => buildManifest(rel, integrities, rel === "1.18.0" ? commit1180 : commit),
          archiveByRelease: { [commit]: built1171.archive, [commit1180]: built1180.archive },
          tamperLockfile: (rel, integrities) => buildGraphLock(rel, integrities, rel === "1.18.0" ? mutate : undefined),
        },
      );
      expect(fb, `fb-${slug}`).toMatchObject({ state: "failed", exitCode: 74 });
      expect(fb.findings![0].fix, `fb-${slug}`).toContain("--release 1.17.1");
      expect(fb.findings![0].fix, `fb-${slug}`).not.toContain("--release 1.18.0");
    }

    // Positive control: exact (=), tilde (~), caret (^), matching peers, and complete optionality pass and install cleanly.
    const { result: graphOk } = await create([join(root, "graph-ok"), "--release", "1.16.0"], ["1.16.0"], undefined, extractor, {
      starterPins: pins,
      tamperArchive: built1160.archive,
      tamperRegistry: (name, _rel, meta) => (name === "@openlup/outbox" || name === "@openlup/platform")
        ? { ...meta, peerDependencies: { "@openlup/core": "1.16.0" } }
        : meta,
      tamperLockfile: (rel, integrities) => buildGraphLock(rel, integrities, l => {
        l.packages["node_modules/@openlup/outbox"].peerDependencies = { "@openlup/core": "1.16.0" };
        l.packages["node_modules/@openlup/platform"].peerDependencies = { "@openlup/core": "1.16.0" };
      }),
    });
    expect(graphOk).toMatchObject({ state: "complete", exitCode: 0, release: "1.16.0" });

    // Lock-only root overrides mismatch refuses pre-tar and is skipped in fallback; matching recursive overrides pass.
    const pgAppPkg = (ver: string, overrides?: Record<string, unknown>) => JSON.stringify({
      name: "store",
      version: "0.0.0",
      dependencies: { "@openlup/core": ver, "@openlup/outbox": ver, "@openlup/platform": ver, pg: "8.16.3" },
      ...(overrides ? { overrides } : {}),
    });
    const pgNoOvr1160 = sourceArchive(extractor, { extraFiles: { "examples/neutral-store/package.json": pgAppPkg("1.16.0") } });
    const pgNoOvr1171 = sourceArchive(extractor, { releaseVersion: "1.17.1", extraFiles: { "examples/neutral-store/package.json": pgAppPkg("1.17.1") } });
    const pgNoOvr1180 = sourceArchive(extractor, { releaseVersion: "1.18.0", archiveCommit: commit1180, extraFiles: { "examples/neutral-store/package.json": pgAppPkg("1.18.0") } });
    const pgWithOvr1160 = sourceArchive(extractor, {
      extraFiles: { "examples/neutral-store/package.json": pgAppPkg("1.16.0", { "pg-types": "2.1.0", pg: { a: "1.0.0", b: "2.1.0" } }) },
    });
    const buildOvrLock = (rel: string, integrities: Record<string, string>, rootOverrides?: Record<string, unknown>, pgTypesVer: unknown = "2.1.0") => {
      const lock = JSON.parse(buildLockfile(rel, integrities, {
        pg: { version: "8.16.3", resolved: "https://registry.npmjs.org/pg/-/pg-8.16.3.tgz", integrity: sha512Sri("pg-8.16.3"), dependencies: { "pg-types": "2.2.0" } },
        "pg-types": { version: pgTypesVer, resolved: `https://registry.npmjs.org/pg-types/-/pg-types-${String(pgTypesVer)}.tgz`, integrity: sha512Sri(`pg-types-${String(pgTypesVer)}`) },
      }, { rootVersion: "0.0.0", rootDependencies: { pg: "8.16.3" } }));
      if (rootOverrides) lock.packages[""].overrides = rootOverrides;
      return JSON.stringify(lock);
    };
    const ovrPins = {
      "1.16.0": { snapshot: sha256Hex("{}"), rules: pgNoOvr1160.rulesDigest, extractor: pgNoOvr1160.extractorDigest },
      "1.17.1": { snapshot: sha256Hex("{}"), rules: pgNoOvr1171.rulesDigest, extractor: pgNoOvr1171.extractorDigest },
      "1.18.0": { snapshot: sha256Hex("{}"), rules: pgNoOvr1180.rulesDigest, extractor: pgNoOvr1180.extractorDigest },
    };
    const ovrSentinelBin = join(root, "ovr-sentinel-bin");
    const ovrTarCalled = join(root, "ovr-tar-called");
    mkdirSync(ovrSentinelBin, { recursive: true });
    writeFileSync(join(ovrSentinelBin, "tar"), `#!/bin/sh\necho called > ${JSON.stringify(ovrTarCalled)}\nexit 99\n`, { mode: 0o755 });
    const savedPath = testProcessEnv.PATH ?? "";
    testProcessEnv.PATH = `${ovrSentinelBin}:${savedPath}`;
    try {
      const ovrTarget = join(root, "lock-only-override");
      const { result: lockOnlyOvr } = await create([ovrTarget, "--release", "1.16.0"], ["1.16.0"], undefined, extractor, {
        starterPins: ovrPins,
        tamperArchive: pgNoOvr1160.archive,
        tamperLockfile: (rel, integrities) => buildOvrLock(rel, integrities, { "pg-types": "2.1.0" }),
      });
      expect(lockOnlyOvr).toMatchObject({ state: "failed", exitCode: 74 });
      expect(lockOnlyOvr.findings![0].observed).toContain("does not match the starter package manifest");
      expect(lockOnlyOvr.findings![0].fix).toContain(`Leave ${ovrTarget} untouched`);
      expect(existsSync(ovrTarCalled)).toBe(false);
    } finally {
      testProcessEnv.PATH = savedPath;
    }

    const { result: ovrFallback } = await create(
      [join(root, "ovr-fallback"), "--release", "1.19.0"],
      ["1.17.1", "1.18.0"],
      ["1.17.1", "1.18.0", "1.19.0"],
      extractor,
      {
        starterPins: ovrPins,
        tamperManifest: (rel, integrities) => buildManifest(rel, integrities, rel === "1.18.0" ? commit1180 : commit),
        archiveByRelease: { [commit]: pgNoOvr1171.archive, [commit1180]: pgNoOvr1180.archive },
        tamperLockfile: (rel, integrities) => rel === "1.18.0"
          ? buildOvrLock(rel, integrities, { "pg-types": "2.1.0" }, "2.1.0")
          : buildOvrLock(rel, integrities, undefined, "2.2.0"),
      },
    );
    expect(ovrFallback).toMatchObject({ state: "failed", exitCode: 74 });
    expect(ovrFallback.findings![0].fix).toContain("--release 1.17.1");
    expect(ovrFallback.findings![0].fix).not.toContain("--release 1.18.0");

    // Matching nested overrides in reversed key order succeed.
    const { result: ovrMatchOk } = await create([join(root, "ovr-match-ok"), "--release", "1.16.0"], ["1.16.0"], undefined, extractor, {
      starterPins: { "1.16.0": { snapshot: sha256Hex("{}"), rules: pgWithOvr1160.rulesDigest, extractor: pgWithOvr1160.extractorDigest } },
      tamperArchive: pgWithOvr1160.archive,
      tamperLockfile: (rel, integrities) => buildOvrLock(rel, integrities, { "pg-types": "2.1.0", pg: { a: "1.0.0", b: "2.1.0" } }, "2.1.0"),
    });
    expect(ovrMatchOk).toMatchObject({ state: "complete", exitCode: 0, release: "1.16.0" });

    // Non-string/numeric lockfile version classifies as ReleaseVerificationError pre-download and is skipped in fallback.
    const numTarget = join(root, "numeric-lock-ver");
    const { result: numVer, urls: numUrls } = await create([numTarget, "--release", "1.16.0"], ["1.16.0"], undefined, extractor, {
      starterPins: ovrPins,
      tamperArchive: pgNoOvr1160.archive,
      tamperLockfile: (rel, integrities) => buildOvrLock(rel, integrities, undefined, 2),
    });
    expect(numVer).toMatchObject({ state: "failed", exitCode: 74 });
    expect(numVer.findings![0].fix).toContain(`Leave ${numTarget} untouched`);
    expect(numVer.findings![0].fix).not.toContain("Check network access");
    expect(numVer.findings![0].observed).not.toContain("npm ci dry-run ended with");
    expect(numUrls.some(u => u.includes("github.com/"))).toBe(false);

    const { result: numFallback } = await create(
      [join(root, "numeric-lock-fb"), "--release", "1.19.0"],
      ["1.17.1", "1.18.0"],
      ["1.17.1", "1.18.0", "1.19.0"],
      extractor,
      {
        starterPins: ovrPins,
        tamperManifest: (rel, integrities) => buildManifest(rel, integrities, rel === "1.18.0" ? commit1180 : commit),
        archiveByRelease: { [commit]: pgNoOvr1171.archive, [commit1180]: pgNoOvr1180.archive },
        tamperLockfile: (rel, integrities) => buildOvrLock(rel, integrities, undefined, rel === "1.18.0" ? 2 : "2.2.0"),
      },
    );
    expect(numFallback).toMatchObject({ state: "failed", exitCode: 74 });
    expect(numFallback.findings![0].fix).toContain("--release 1.17.1");
    expect(numFallback.findings![0].fix).not.toContain("--release 1.18.0");

    // Lockfile record whose resolved tarball URL contradicts its declared package/version (e.g. vite@8.1.7 -> vite-8.1.6.tgz) refuses pre-download & in fallback.
    const viteBadUrlTarget = join(root, "vite-bad-url");
    const vitePkgJson = (ver: string) => JSON.stringify({
      name: "store",
      version: "0.0.0",
      dependencies: { "@openlup/core": ver, "@openlup/outbox": ver, "@openlup/platform": ver },
      devDependencies: { vite: "8.1.7" },
    });
    const vite1160 = sourceArchive(extractor, { extraFiles: { "examples/neutral-store/package.json": vitePkgJson("1.16.0") } });
    const vite1171 = sourceArchive(extractor, { releaseVersion: "1.17.1", extraFiles: { "examples/neutral-store/package.json": vitePkgJson("1.17.1") } });
    const vite1180 = sourceArchive(extractor, { releaseVersion: "1.18.0", archiveCommit: commit1180, extraFiles: { "examples/neutral-store/package.json": vitePkgJson("1.18.0") } });
    const vitePins = {
      "1.16.0": { snapshot: sha256Hex("{}"), rules: vite1160.rulesDigest, extractor: vite1160.extractorDigest },
      "1.17.1": { snapshot: sha256Hex("{}"), rules: vite1171.rulesDigest, extractor: vite1171.extractorDigest },
      "1.18.0": { snapshot: sha256Hex("{}"), rules: vite1180.rulesDigest, extractor: vite1180.extractorDigest },
    };
    const { result: badViteUrl, urls: badViteUrls } = await create([viteBadUrlTarget, "--release", "1.16.0"], ["1.16.0"], undefined, extractor, {
      starterPins: vitePins,
      tamperArchive: vite1160.archive,
      tamperLockfile: (rel, integrities) => buildLockfile(rel, integrities, {
        vite: { version: "8.1.7", resolved: "https://registry.npmjs.org/vite/-/vite-8.1.6.tgz", integrity: sha512Sri("vite-8.1.6"), dev: true },
      }, { rootVersion: "0.0.0", rootDevDependencies: { vite: "8.1.7" } }),
    });
    expect(badViteUrl).toMatchObject({ state: "failed", exitCode: 74 });
    expect(badViteUrl.findings![0].fix).toContain(`Leave ${viteBadUrlTarget} untouched`);
    expect(badViteUrls.some(u => u.includes("github.com/"))).toBe(false);

    const { result: badViteFb } = await create(
      [join(root, "vite-bad-url-fb"), "--release", "1.19.0"],
      ["1.17.1", "1.18.0"],
      ["1.17.1", "1.18.0", "1.19.0"],
      extractor,
      {
        starterPins: vitePins,
        tamperManifest: (rel, integrities) => buildManifest(rel, integrities, rel === "1.18.0" ? commit1180 : commit),
        archiveByRelease: { [commit]: vite1171.archive, [commit1180]: vite1180.archive },
        tamperLockfile: (rel, integrities) => buildLockfile(rel, integrities, rel === "1.18.0" ? {
          vite: { version: "8.1.7", resolved: "https://registry.npmjs.org/vite/-/vite-8.1.6.tgz", integrity: sha512Sri("vite-8.1.6"), dev: true },
        } : {}, { rootVersion: "0.0.0", rootDevDependencies: { vite: "8.1.7" } }),
      },
    );
    expect(badViteFb).toMatchObject({ state: "failed", exitCode: 74 });
    expect(badViteFb.findings![0].fix).toContain("--release 1.17.1");
    expect(badViteFb.findings![0].fix).not.toContain("--release 1.18.0");

    // Overlapping overrides in reversed insertion order fail pre-tar and in fallback; identical order passes.
    const fwdOvr = { "pg-types": "2.2.0", "pg-types@^2": "2.1.0" };
    const revOvr = { "pg-types@^2": "2.1.0", "pg-types": "2.2.0" };
    const ovrOrd1160 = sourceArchive(extractor, { extraFiles: { "examples/neutral-store/package.json": pgAppPkg("1.16.0", revOvr) } });
    const ovrOrd1171 = sourceArchive(extractor, { releaseVersion: "1.17.1", extraFiles: { "examples/neutral-store/package.json": pgAppPkg("1.17.1", revOvr) } });
    const ovrOrd1180 = sourceArchive(extractor, { releaseVersion: "1.18.0", archiveCommit: commit1180, extraFiles: { "examples/neutral-store/package.json": pgAppPkg("1.18.0", revOvr) } });
    const ovrOrdPins = {
      "1.16.0": { snapshot: sha256Hex("{}"), rules: ovrOrd1160.rulesDigest, extractor: ovrOrd1160.extractorDigest },
      "1.17.1": { snapshot: sha256Hex("{}"), rules: ovrOrd1171.rulesDigest, extractor: ovrOrd1171.extractorDigest },
      "1.18.0": { snapshot: sha256Hex("{}"), rules: ovrOrd1180.rulesDigest, extractor: ovrOrd1180.extractorDigest },
    };
    const revTarget = join(root, "ovr-order-rev");
    const { result: ovrRev } = await create([revTarget, "--release", "1.16.0"], ["1.16.0"], undefined, extractor, {
      starterPins: ovrOrdPins,
      tamperArchive: ovrOrd1160.archive,
      tamperLockfile: (rel, integrities) => buildOvrLock(rel, integrities, fwdOvr, "2.2.0"),
    });
    expect(ovrRev).toMatchObject({ state: "failed", exitCode: 74 });
    expect(ovrRev.findings![0].observed).toContain("does not match the starter package manifest");
    expect(ovrRev.findings![0].fix).toContain(`Leave ${revTarget} untouched`);

    const { result: ovrOrdFb } = await create(
      [join(root, "ovr-order-fb"), "--release", "1.19.0"],
      ["1.17.1", "1.18.0"],
      ["1.17.1", "1.18.0", "1.19.0"],
      extractor,
      {
        starterPins: ovrOrdPins,
        tamperManifest: (rel, integrities) => buildManifest(rel, integrities, rel === "1.18.0" ? commit1180 : commit),
        archiveByRelease: { [commit]: ovrOrd1171.archive, [commit1180]: ovrOrd1180.archive },
        tamperLockfile: (rel, integrities) => rel === "1.18.0"
          ? buildOvrLock(rel, integrities, fwdOvr, "2.2.0")
          : buildOvrLock(rel, integrities, revOvr, "2.1.0"),
      },
    );
    expect(ovrOrdFb).toMatchObject({ state: "failed", exitCode: 74 });
    expect(ovrOrdFb.findings![0].fix).toContain("--release 1.17.1");
    expect(ovrOrdFb.findings![0].fix).not.toContain("--release 1.18.0");

    const { result: ovrOrdOk } = await create([join(root, "ovr-order-ok"), "--release", "1.16.0"], ["1.16.0"], undefined, extractor, {
      starterPins: ovrOrdPins,
      tamperArchive: ovrOrd1160.archive,
      tamperLockfile: (rel, integrities) => buildOvrLock(rel, integrities, revOvr, "2.1.0"),
    });
    expect(ovrOrdOk).toMatchObject({ state: "complete", exitCode: 0, release: "1.16.0" });

    // Unresolved lockfile override reference (`$missing`) classifies as ReleaseVerificationError pre-download and in fallback.
    const unresTarget = join(root, "ovr-unresolved");
    const { result: unresOvr, urls: unresUrls } = await create([unresTarget, "--release", "1.16.0"], ["1.16.0"], undefined, extractor, {
      starterPins: ovrPins,
      tamperArchive: pgNoOvr1160.archive,
      tamperLockfile: (rel, integrities) => buildOvrLock(rel, integrities, { "pg-types": "$missing" }, "2.2.0"),
    });
    expect(unresOvr).toMatchObject({ state: "failed", exitCode: 74 });
    expect(unresOvr.findings![0].fix).toContain(`Leave ${unresTarget} untouched`);
    expect(unresOvr.findings![0].fix).not.toContain("Check network access");
    expect(unresUrls.some(u => u.includes("github.com/"))).toBe(false);

    const { result: unresFb } = await create(
      [join(root, "ovr-unresolved-fb"), "--release", "1.19.0"],
      ["1.17.1", "1.18.0"],
      ["1.17.1", "1.18.0", "1.19.0"],
      extractor,
      {
        starterPins: ovrPins,
        tamperManifest: (rel, integrities) => buildManifest(rel, integrities, rel === "1.18.0" ? commit1180 : commit),
        archiveByRelease: { [commit]: pgNoOvr1171.archive, [commit1180]: pgNoOvr1180.archive },
        tamperLockfile: (rel, integrities) => buildOvrLock(rel, integrities, rel === "1.18.0" ? { "pg-types": "$missing" } : undefined, "2.2.0"),
      },
    );
    expect(unresFb).toMatchObject({ state: "failed", exitCode: 74 });
    expect(unresFb.findings![0].fix).toContain("--release 1.17.1");
    expect(unresFb.findings![0].fix).not.toContain("--release 1.18.0");

    // Third-party integrity-only mismatch refuses against npm registry metadata before archive download & in fallback; restoring integrity restores 1.18.0.
    const viteBadIntegTarget = join(root, "vite-bad-integrity");
    const { result: viteBadInteg, urls: viteBadIntegUrls } = await create([viteBadIntegTarget, "--release", "1.16.0"], ["1.16.0"], undefined, extractor, {
      starterPins: vitePins,
      tamperArchive: vite1160.archive,
      tamperLockfile: (rel, integrities) => buildLockfile(rel, integrities, {
        vite: { version: "8.1.7", resolved: "https://registry.npmjs.org/vite/-/vite-8.1.7.tgz", integrity: sha512Sri("vite-8.1.6"), dev: true },
      }, { rootVersion: "0.0.0", rootDevDependencies: { vite: "8.1.7" } }),
    });
    expect(viteBadInteg).toMatchObject({ state: "failed", exitCode: 74 });
    expect(viteBadInteg.findings![0].observed).toContain("Registry integrity check failed for vite@8.1.7");
    expect(viteBadInteg.findings![0].fix).toContain(`Leave ${viteBadIntegTarget} untouched`);
    expect(viteBadIntegUrls.some(u => u.includes("github.com/"))).toBe(false);

    const { result: viteBadIntegFb } = await create(
      [join(root, "vite-bad-integ-fb"), "--release", "1.19.0"],
      ["1.17.1", "1.18.0"],
      ["1.17.1", "1.18.0", "1.19.0"],
      extractor,
      {
        starterPins: vitePins,
        tamperManifest: (rel, integrities) => buildManifest(rel, integrities, rel === "1.18.0" ? commit1180 : commit),
        archiveByRelease: { [commit]: vite1171.archive, [commit1180]: vite1180.archive },
        tamperLockfile: (rel, integrities) => buildLockfile(rel, integrities, rel === "1.18.0" ? {
          vite: { version: "8.1.7", resolved: "https://registry.npmjs.org/vite/-/vite-8.1.7.tgz", integrity: sha512Sri("vite-8.1.6"), dev: true },
        } : {}, { rootVersion: "0.0.0", rootDevDependencies: { vite: "8.1.7" } }),
      },
    );
    expect(viteBadIntegFb).toMatchObject({ state: "failed", exitCode: 74 });
    expect(viteBadIntegFb.findings![0].fix).toContain("--release 1.17.1");
    expect(viteBadIntegFb.findings![0].fix).not.toContain("--release 1.18.0");

    // Undeclared third-party package alias (`node_modules/react-dom.name = "react"`) refuses pre-download & in fallback; restoring react-dom restores 1.18.0.
    const reactPkgJson = (ver: string) => JSON.stringify({
      name: "store",
      version: "0.0.0",
      dependencies: { "@openlup/core": ver, "@openlup/outbox": ver, "@openlup/platform": ver, react: "18.3.1", "react-dom": "18.3.1" },
    });
    const react1160 = sourceArchive(extractor, { extraFiles: { "examples/neutral-store/package.json": reactPkgJson("1.16.0") } });
    const react1171 = sourceArchive(extractor, { releaseVersion: "1.17.1", extraFiles: { "examples/neutral-store/package.json": reactPkgJson("1.17.1") } });
    const react1180 = sourceArchive(extractor, { releaseVersion: "1.18.0", archiveCommit: commit1180, extraFiles: { "examples/neutral-store/package.json": reactPkgJson("1.18.0") } });
    const reactPins = {
      "1.16.0": { snapshot: sha256Hex("{}"), rules: react1160.rulesDigest, extractor: react1160.extractorDigest },
      "1.17.1": { snapshot: sha256Hex("{}"), rules: react1171.rulesDigest, extractor: react1171.extractorDigest },
      "1.18.0": { snapshot: sha256Hex("{}"), rules: react1180.rulesDigest, extractor: react1180.extractorDigest },
    };
    const aliasTarget = join(root, "undeclared-alias");
    const aliasOverride = {
      "react-dom": { name: "react", version: "18.3.1", resolved: "https://registry.npmjs.org/react/-/react-18.3.1.tgz", integrity: sha512Sri("react-18.3.1") },
    };
    const { result: aliasBad, urls: aliasUrls } = await create([aliasTarget, "--release", "1.16.0"], ["1.16.0"], undefined, extractor, {
      starterPins: reactPins,
      tamperArchive: react1160.archive,
      tamperLockfile: (rel, integrities) => buildLockfile(rel, integrities, aliasOverride, { rootVersion: "0.0.0", rootDependencies: { react: "18.3.1", "react-dom": "18.3.1" } }),
    });
    expect(aliasBad).toMatchObject({ state: "failed", exitCode: 74 });
    expect(aliasBad.findings![0].fix).toContain(`Leave ${aliasTarget} untouched`);
    expect(aliasUrls.some(u => u.includes("github.com/"))).toBe(false);

    const { result: aliasFb } = await create(
      [join(root, "alias-fb"), "--release", "1.19.0"],
      ["1.17.1", "1.18.0"],
      ["1.17.1", "1.18.0", "1.19.0"],
      extractor,
      {
        starterPins: reactPins,
        tamperManifest: (rel, integrities) => buildManifest(rel, integrities, rel === "1.18.0" ? commit1180 : commit),
        archiveByRelease: { [commit]: react1171.archive, [commit1180]: react1180.archive },
        tamperLockfile: (rel, integrities) => buildLockfile(rel, integrities, rel === "1.18.0" ? aliasOverride : {}, { rootVersion: "0.0.0", rootDependencies: { react: "18.3.1", "react-dom": "18.3.1" } }),
      },
    );
    expect(aliasFb).toMatchObject({ state: "failed", exitCode: 74 });
    expect(aliasFb.findings![0].fix).toContain("--release 1.17.1");
    expect(aliasFb.findings![0].fix).not.toContain("--release 1.18.0");

    const { result: aliasRestored } = await create(
      [join(root, "alias-restored-fb"), "--release", "1.19.0"],
      ["1.17.1", "1.18.0"],
      ["1.17.1", "1.18.0", "1.19.0"],
      extractor,
      {
        starterPins: reactPins,
        tamperManifest: (rel, integrities) => buildManifest(rel, integrities, rel === "1.18.0" ? commit1180 : commit),
        archiveByRelease: { [commit]: react1171.archive, [commit1180]: react1180.archive },
        tamperLockfile: (rel, integrities) => buildLockfile(rel, integrities, {}, { rootVersion: "0.0.0", rootDependencies: { react: "18.3.1", "react-dom": "18.3.1" } }),
      },
    );
    expect(aliasRestored).toMatchObject({ state: "failed", exitCode: 74 });
    expect(aliasRestored.findings![0].fix).toContain("--release 1.18.0");
  }, 60_000);

  it("independently refuses tampered extractor, helper, starter tree, agent rules, and snapshot before executing extract.mjs", async () => {
    const pwnMarker = join(root, "executed-by-marker-extractor");
    const markerExtractor = `${extractor}\nwriteFileSync(${JSON.stringify(pwnMarker)}, "executed");\n`;
    const snapshotJson = JSON.stringify({ version: "1.16.0" });
    const extraSnapshot = { "examples/neutral-store/release-inputs/openlup-core-v1.16.0/snapshot.json": snapshotJson };
    const trustedBuilt = sourceArchive(markerExtractor, { extraFiles: extraSnapshot });
    const trustedPin = {
      extractor: trustedBuilt.extractorDigest,
      rules: trustedBuilt.rulesDigest,
      snapshot: sha256Hex(snapshotJson),
    };

    const baselineBuilt = sourceArchive(extractor, { extraFiles: extraSnapshot });
    const { result: extractorMismatch } = await create(
      [join(root, "tampered-extractor"), "--release", "1.16.0"], ["1.16.0"], undefined, extractor,
      {
        starterPins: { "1.16.0": { extractor: baselineBuilt.extractorDigest, rules: trustedPin.rules, snapshot: trustedPin.snapshot } },
        tamperArchive: trustedBuilt.archive,
      },
    );
    expect(extractorMismatch).toMatchObject({ state: "failed", exitCode: 74 });
    expect(extractorMismatch.findings![0].observed).toContain("failed integrity verification");
    expect(existsSync(pwnMarker)).toBe(false);

    const independentCases = [
      {
        name: "helper-only",
        archive: sourceArchive(markerExtractor, {
          helperFiles: { "scripts/packages/pack-manifest-input.ts": "// tampered helper\n" },
          extraFiles: extraSnapshot,
        }).archive,
        pin: trustedPin,
      },
      {
        name: "starter-tree-only",
        archive: sourceArchive(markerExtractor, {
          extraFiles: { ...extraSnapshot, "examples/neutral-store/unexpected.mjs": "// injected\n" },
        }).archive,
        pin: trustedPin,
      },
      {
        name: "rules-only",
        archive: trustedBuilt.archive,
        pin: { ...trustedPin, rules: sha256Hex("mismatched-rules") },
      },
      {
        name: "snapshot-only",
        archive: trustedBuilt.archive,
        pin: { ...trustedPin, snapshot: sha256Hex("mismatched-snapshot") },
      },
    ];
    for (const item of independentCases) {
      const { result } = await create(
        [join(root, `ind-${item.name}`), "--release", "1.16.0"], ["1.16.0"], undefined, markerExtractor,
        { starterPins: { "1.16.0": item.pin }, tamperArchive: item.archive },
      );
      expect(result, item.name).toMatchObject({ state: "failed", exitCode: 74 });
      expect(result.findings![0].observed, item.name).toContain("failed integrity verification");
      expect(existsSync(pwnMarker), item.name).toBe(false);
    }

    // Positive control: the exact same marker extractor runs and writes the marker once all layers match.
    const { result: admitted } = await create(
      [join(root, "admitted-marker"), "--release", "1.16.0"], ["1.16.0"], undefined, markerExtractor,
      { starterPins: { "1.16.0": trustedPin }, tamperArchive: trustedBuilt.archive },
    );
    expect(admitted).toMatchObject({ state: "complete", exitCode: 0, release: "1.16.0" });
    expect(existsSync(pwnMarker)).toBe(true);
  });

  it("refuses tar symlinks and path traversal entries before disk extraction", async () => {
    const symlinkTar = gzipSync(Buffer.concat([
      buildRawUstarEntry(`openlup-${commit}/examples/neutral-store/extract.mjs`, "2", Buffer.alloc(0), "/etc/passwd"),
      Buffer.alloc(1024, 0),
    ]));
    const traversalTar = gzipSync(Buffer.concat([
      buildRawUstarEntry(`openlup-${commit}/../escape.txt`, "0", Buffer.from("x")),
      Buffer.alloc(1024, 0),
    ]));
    for (const [idx, tamperArchive] of [symlinkTar, traversalTar].entries()) {
      const { result } = await create([join(root, `unsafe-tar-${idx}`), "--release", "1.16.0"], ["1.16.0"], undefined, extractor, { tamperArchive });
      expect(result).toMatchObject({ state: "failed", exitCode: 74 });
      expect(result.findings![0].observed).toContain("unsafe");
    }
  });

  it("resolves newer release pins from an integrity-checked @openlup/platform tarball and refuses a tampered tarball", async () => {
    const { result } = await create([join(root, "newer-ok"), "--release", "1.99.0"], ["1.99.0"], undefined, extractor, {
      starterPins: {},
    });
    expect(result).toMatchObject({ state: "complete", exitCode: 0, release: "1.99.0" });

    const forgedTgz = buildPlatformTgz({
      name: "@openlup/platform",
      version: "1.99.0",
      openlupStarterSnapshots: { "1.99.0": { snapshot: sha256Hex("{}"), rules: sha256Hex("x"), extractor: sha256Hex("y") } },
    });
    const { result: refused } = await create([join(root, "newer-bad"), "--release", "1.99.0"], ["1.99.0"], undefined, extractor, {
      starterPins: {},
      tamperPlatformTarball: forgedTgz,
    });
    expect(refused).toMatchObject({ state: "failed", exitCode: 74 });
    expect(refused.findings![0].observed).toContain("No trusted starter digest is pinned");
  });

  it("verifies openlup-core-v1.18.0 platform digest pins match real git archive extraction", async () => {
    const repoRoot = join(dirname(fileURLToPath(new URL("../../package.json", import.meta.url))), "../..");
    const platformPkg = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")) as {
      openlupStarterSnapshots: Record<string, { snapshot: string; rules: string; extractor: string }>;
    };
    const pin = platformPkg.openlupStarterSnapshots["1.18.0"];
    expect(pin).toBeDefined();
    expect(pin.snapshot).toMatch(/^[a-f0-9]{64}$/u);
    expect(pin.rules).toMatch(/^[a-f0-9]{64}$/u);
    expect(pin.extractor).toMatch(/^[a-f0-9]{64}$/u);

    const manifest = JSON.parse(readFileSync(join(repoRoot, "examples/neutral-store/release-inputs/openlup-core-v1.18.0/manifest.json"), "utf8")) as {
      commit: string;
    };
    const prefix = `openlup-${manifest.commit}`;
    const archive = execFileSync("git", ["archive", "--format=tar.gz", `--prefix=${prefix}/`, "openlup-core-v1.18.0"], {
      cwd: repoRoot,
      maxBuffer: 128 * 1024 * 1024,
    });
    await inspectTarGz(archive, prefix);

    const work = join(root, "real-tag-1-18-0");
    mkdirSync(work, { recursive: true });
    const tgz = join(work, "archive.tar.gz");
    writeFileSync(tgz, archive);
    execFileSync("tar", ["-xzf", tgz, "-C", work]);
    const realLockRaw = readFileSync(join(repoRoot, "examples/neutral-store/release-inputs/openlup-core-v1.18.0/package-lock.json"), "utf8");
    const realManifestRaw = readFileSync(join(repoRoot, "examples/neutral-store/release-inputs/openlup-core-v1.18.0/manifest.json"), "utf8");
    const realLock = JSON.parse(realLockRaw) as { packages: Record<string, Record<string, unknown>> };
    await expect(verifyExtractedArchive(join(work, prefix), "1.18.0", pin, realLock)).resolves.toBeUndefined();

    // Exercise the real 1.18.0 manifest, lockfile, platform pin, and git archive through full admission (including npm ci, npm ls, reachability, and mode-sensitive digest checks).
    const realMetaByPkg = new Map<string, Record<string, unknown>>();
    for (const [pkgPath, entry] of Object.entries(realLock.packages)) {
      if (!pkgPath) continue;
      const name = pkgPath.slice(pkgPath.lastIndexOf("node_modules/") + 13);
      realMetaByPkg.set(`${name}@${String(entry.version)}`, {
        name,
        version: entry.version,
        dependencies: entry.dependencies,
        optionalDependencies: entry.optionalDependencies,
        peerDependencies: entry.peerDependencies,
        peerDependenciesMeta: entry.peerDependenciesMeta,
        bin: entry.bin,
        cpu: entry.cpu,
        os: entry.os,
        libc: entry.libc,
        engines: entry.engines,
        hasInstallScript: entry.hasInstallScript,
        bundleDependencies: entry.bundleDependencies ?? entry.bundledDependencies,
        license: entry.license,
        funding: entry.funding,
        dist: { tarball: entry.resolved, integrity: entry.integrity },
      });
    }
    const admissionResults: Result[] = [];
    await runCreate([join(root, "real-admission-probe"), "--release", "1.19.0"], {
      emit: (value: Result, text: string) => { admissionResults.push({ ...value, text }); },
      refuse: (exitCode: number, code: string, observed: string, fix: string) => { admissionResults.push({ state: "refused", exitCode, code, findings: [{ observed, fix }] }); },
      renderFinding: () => "",
      cliFinding: (_code: string, observed: string, _cause: string, fix: string) => ({ observed, fix }),
      setJson: () => undefined,
      starterPins: { "1.18.0": pin },
      fetchImpl: async (url: string) => {
        if (url === "https://registry.npmjs.org/@openlup/core") return Response.json({ versions: { "1.18.0": {}, "1.19.0": {} } });
        if (url.endsWith("/openlup-core-v1.18.0/manifest.json")) return new Response(realManifestRaw);
        if (url.endsWith("/openlup-core-v1.18.0/package-lock.json")) return new Response(realLockRaw);
        if (url === `https://github.com/openlup/openlup/archive/${manifest.commit}.tar.gz`) return new Response(new Uint8Array(archive));
        const m = /^https:\/\/registry\.npmjs\.org\/(.+)\/([^/]+)$/u.exec(url);
        if (m && !m[1]!.includes("/-/")) {
          const rec = realMetaByPkg.get(`${decodeURIComponent(m[1]!)}@${m[2]!}`);
          if (rec) return Response.json(rec);
        }
        return new Response(null, { status: 404 });
      },
    });
    expect(admissionResults).toHaveLength(1);
    expect(admissionResults[0]).toMatchObject({ state: "failed", exitCode: 74 });
    expect(admissionResults[0]!.findings![0].fix).toContain("--release 1.18.0");
  });

  it("refuses missing transitive dependency declarations against registry metadata while accepting optional-only lock entries", async () => {
    const commit1180 = "f".repeat(40);
    const reactAppPkg = (ver: string) => JSON.stringify({
      name: "store",
      version: "0.0.0",
      dependencies: { "@openlup/core": ver, "@openlup/outbox": ver, "@openlup/platform": ver, pg: "8.22.0", "react-dom": "18.3.1" },
    });
    const arch1160 = sourceArchive(extractor, { extraFiles: { "examples/neutral-store/package.json": reactAppPkg("1.16.0") } });
    const arch1171 = sourceArchive(extractor, { releaseVersion: "1.17.1", extraFiles: { "examples/neutral-store/package.json": reactAppPkg("1.17.1") } });
    const arch1180 = sourceArchive(extractor, { releaseVersion: "1.18.0", archiveCommit: commit1180, extraFiles: { "examples/neutral-store/package.json": reactAppPkg("1.18.0") } });
    const pins = {
      "1.16.0": { snapshot: sha256Hex("{}"), rules: arch1160.rulesDigest, extractor: arch1160.extractorDigest },
      "1.17.1": { snapshot: sha256Hex("{}"), rules: arch1171.rulesDigest, extractor: arch1171.extractorDigest },
      "1.18.0": { snapshot: sha256Hex("{}"), rules: arch1180.rulesDigest, extractor: arch1180.extractorDigest },
    };
    const buildDepsLock = (rel: string, integrities: Record<string, string>, { omitPgConn = false, omitScheduler = false } = {}) => buildLockfile(rel, integrities, {
      pg: {
        version: "8.22.0",
        resolved: "https://registry.npmjs.org/pg/-/pg-8.22.0.tgz",
        integrity: sha512Sri("pg-8.22.0"),
        dependencies: omitPgConn ? {} : { "pg-connection-string": "^2.14.0" },
        optionalDependencies: { "pg-cloudflare": "^1.4.0" },
      },
      "pg-connection-string": {
        version: "2.15.0",
        resolved: "https://registry.npmjs.org/pg-connection-string/-/pg-connection-string-2.15.0.tgz",
        integrity: sha512Sri("pg-connection-string-2.15.0"),
      },
      "pg-cloudflare": {
        version: "1.4.0",
        resolved: "https://registry.npmjs.org/pg-cloudflare/-/pg-cloudflare-1.4.0.tgz",
        integrity: sha512Sri("pg-cloudflare-1.4.0"),
        optional: true,
      },
      "react-dom": {
        version: "18.3.1",
        resolved: "https://registry.npmjs.org/react-dom/-/react-dom-18.3.1.tgz",
        integrity: sha512Sri("react-dom-18.3.1"),
        dependencies: omitScheduler ? {} : { scheduler: "^0.23.2" },
      },
      scheduler: {
        version: "0.23.2",
        resolved: "https://registry.npmjs.org/scheduler/-/scheduler-0.23.2.tgz",
        integrity: sha512Sri("scheduler-0.23.2"),
      },
    }, { rootVersion: "0.0.0", rootDependencies: { pg: "8.22.0", "react-dom": "18.3.1" } });

    const metaWithPgCloudflare = (name: string, _rel: string, meta: Record<string, unknown>) => {
      if (name === "pg") {
        return {
          ...meta,
          dependencies: { "pg-connection-string": "^2.14.0", "pg-cloudflare": "^1.4.0" },
          optionalDependencies: { "pg-cloudflare": "^1.4.0" },
        };
      }
      if (name === "react-dom") return { ...meta, dependencies: { scheduler: "^0.23.2" } };
      return meta;
    };

    for (const [slug, opts] of [["omit-pg-conn", { omitPgConn: true }], ["omit-scheduler", { omitScheduler: true }]] as const) {
      const target = join(root, slug);
      const { result, urls } = await create([target, "--release", "1.16.0"], ["1.16.0"], undefined, extractor, {
        starterPins: pins,
        tamperArchive: arch1160.archive,
        tamperRegistry: metaWithPgCloudflare,
        tamperLockfile: (rel, integrities) => buildDepsLock(rel, integrities, opts),
      });
      expect(result, slug).toMatchObject({ state: "failed", exitCode: 74 });
      expect(result.findings![0].fix, slug).toContain(`Leave ${target} untouched`);
      expect(urls.some(u => u.includes("github.com/")), slug).toBe(false);

      const { result: fb } = await create([join(root, `fb-${slug}`), "--release", "1.19.0"], ["1.17.1", "1.18.0"], ["1.17.1", "1.18.0", "1.19.0"], extractor, {
        starterPins: pins,
        tamperManifest: (rel, integrities) => buildManifest(rel, integrities, rel === "1.18.0" ? commit1180 : commit),
        archiveByRelease: { [commit]: arch1171.archive, [commit1180]: arch1180.archive },
        tamperRegistry: metaWithPgCloudflare,
        tamperLockfile: (rel, integrities) => buildDepsLock(rel, integrities, rel === "1.18.0" ? opts : {}),
      });
      expect(fb, `fb-${slug}`).toMatchObject({ state: "failed", exitCode: 74 });
      expect(fb.findings![0].fix, `fb-${slug}`).toContain("--release 1.17.1");
      expect(fb.findings![0].fix, `fb-${slug}`).not.toContain("--release 1.18.0");
    }

    // Positive control: pg-cloudflare duplicated in registry dependencies+optionalDependencies but emitted only in lock optionalDependencies passes and restores 1.18.0.
    const { result: okDirect } = await create([join(root, "deps-ok-direct"), "--release", "1.16.0"], ["1.16.0"], undefined, extractor, {
      starterPins: pins,
      tamperArchive: arch1160.archive,
      tamperRegistry: metaWithPgCloudflare,
      tamperLockfile: (rel, integrities) => buildDepsLock(rel, integrities),
    });
    expect(okDirect).toMatchObject({ state: "complete", exitCode: 0, release: "1.16.0" });

    const { result: okFallback } = await create([join(root, "deps-ok-fb"), "--release", "1.19.0"], ["1.17.1", "1.18.0"], ["1.17.1", "1.18.0", "1.19.0"], extractor, {
      starterPins: pins,
      tamperManifest: (rel, integrities) => buildManifest(rel, integrities, rel === "1.18.0" ? commit1180 : commit),
      archiveByRelease: { [commit]: arch1171.archive, [commit1180]: arch1180.archive },
      tamperRegistry: metaWithPgCloudflare,
      tamperLockfile: (rel, integrities) => buildDepsLock(rel, integrities),
    });
    expect(okFallback).toMatchObject({ state: "failed", exitCode: 74 });
    expect(okFallback.findings![0].fix).toContain("--release 1.18.0");
  }, 60_000);

  it("refuses a non-executable starter launcher before execution and in fallback, and aborts remaining registry workers on first refusal", async () => {
    const commit1180 = "2".repeat(40);
    const pwnMarker = join(root, "launcher-perm-executed");
    const markerExtractor = `${extractor}\nwriteFileSync(${JSON.stringify(pwnMarker)}, "executed");\n`;
    const goodMode1160 = sourceArchive(markerExtractor);
    const badMode1160 = sourceArchive(markerExtractor, { fileModes: { "examples/neutral-store/lifecycle": 0o644 } });
    const goodMode1171 = sourceArchive(markerExtractor, { releaseVersion: "1.17.1" });
    const badMode1180 = sourceArchive(markerExtractor, { releaseVersion: "1.18.0", archiveCommit: commit1180, fileModes: { "examples/neutral-store/lifecycle": 0o644 } });
    const goodMode1180 = sourceArchive(markerExtractor, { releaseVersion: "1.18.0", archiveCommit: commit1180 });
    expect(badMode1160.extractorDigest).not.toBe(goodMode1160.extractorDigest);
    expect(badMode1180.extractorDigest).not.toBe(goodMode1180.extractorDigest);

    const modePins = {
      "1.16.0": { snapshot: sha256Hex("{}"), rules: goodMode1160.rulesDigest, extractor: goodMode1160.extractorDigest },
      "1.17.1": { snapshot: sha256Hex("{}"), rules: goodMode1171.rulesDigest, extractor: goodMode1171.extractorDigest },
      "1.18.0": { snapshot: sha256Hex("{}"), rules: goodMode1180.rulesDigest, extractor: goodMode1180.extractorDigest },
    };
    const modeTarget = join(root, "bad-launcher-mode");
    const { result: modeFail } = await create([modeTarget, "--release", "1.16.0"], ["1.16.0"], undefined, markerExtractor, {
      starterPins: modePins,
      tamperArchive: badMode1160.archive,
    });
    expect(modeFail).toMatchObject({ state: "failed", exitCode: 74 });
    expect(modeFail.findings![0].observed).toContain("failed integrity verification");
    expect(modeFail.findings![0].fix).toContain(`Leave ${modeTarget} untouched`);
    expect(existsSync(pwnMarker)).toBe(false);

    const { result: modeFbBad } = await create([join(root, "mode-fb-bad"), "--release", "1.19.0"], ["1.17.1", "1.18.0"], ["1.17.1", "1.18.0", "1.19.0"], markerExtractor, {
      starterPins: modePins,
      tamperManifest: (rel, integrities) => buildManifest(rel, integrities, rel === "1.18.0" ? commit1180 : commit),
      archiveByRelease: { [commit]: goodMode1171.archive, [commit1180]: badMode1180.archive },
    });
    expect(modeFbBad).toMatchObject({ state: "failed", exitCode: 74 });
    expect(modeFbBad.findings![0].fix).toContain("--release 1.17.1");
    expect(modeFbBad.findings![0].fix).not.toContain("--release 1.18.0");
    expect(existsSync(pwnMarker)).toBe(false);

    const { result: modeFbGood } = await create([join(root, "mode-fb-good"), "--release", "1.19.0"], ["1.17.1", "1.18.0"], ["1.17.1", "1.18.0", "1.19.0"], markerExtractor, {
      starterPins: modePins,
      tamperManifest: (rel, integrities) => buildManifest(rel, integrities, rel === "1.18.0" ? commit1180 : commit),
      archiveByRelease: { [commit]: goodMode1171.archive, [commit1180]: goodMode1180.archive },
    });
    expect(modeFbGood).toMatchObject({ state: "failed", exitCode: 74 });
    expect(modeFbGood.findings![0].fix).toContain("--release 1.18.0");
    expect(existsSync(pwnMarker)).toBe(false);

    const { result: modeDirectGood } = await create([join(root, "mode-direct-good"), "--release", "1.16.0"], ["1.16.0"], undefined, markerExtractor, {
      starterPins: modePins,
      tamperArchive: sourceArchive(markerExtractor).archive,
    });
    expect(modeDirectGood).toMatchObject({ state: "complete", exitCode: 0, release: "1.16.0" });
    expect(existsSync(pwnMarker)).toBe(true);

    // Registry worker abort stops dequeuing remaining items on first refusal and propagates signal cancellation.
    const extraDeps = Object.fromEntries(Array.from({ length: 24 }, (_, idx) => [`dep-${String(idx).padStart(2, "0")}`, "1.0.0"]));
    let abortedSignals = 0;
    const fetchedMeta: string[] = [];
    const abortTarget = join(root, "worker-abort");
    const { result: abortRes } = await create([abortTarget, "--release", "1.16.0"], ["1.16.0"], undefined, extractor, {
      lockRootOverrides: { rootDevDependencies: extraDeps },
      tamperRegistry: async (name, _rel, meta, init) => {
        fetchedMeta.push(name);
        if (name === "@openlup/core") return null;
        await new Promise<void>(resolveWait => {
          const timer = setTimeout(resolveWait, 25);
          init?.signal?.addEventListener("abort", () => {
            abortedSignals += 1;
            clearTimeout(timer);
            resolveWait();
          }, { once: true });
        });
        return meta;
      },
    });
    expect(abortRes).toMatchObject({ state: "failed", exitCode: 74 });
    expect(abortRes.findings![0].fix).toContain(`Leave ${abortTarget} untouched`);
    expect(fetchedMeta.length).toBeLessThanOrEqual(12);
    expect(abortedSignals).toBeGreaterThan(0);
  }, 60_000);

  it("enforces bin, platform constraints, peerMeta, duplicate-copy deps, reachability flags, partial outages, and writable starter file modes", async () => {
    const commit1180 = "3".repeat(40);
    const appPkg = (ver: string) => JSON.stringify({
      name: "store",
      version: "0.0.0",
      dependencies: { "@openlup/core": ver, "@openlup/outbox": ver, "@openlup/platform": ver, pg: "8.22.0", "react-dom": "18.3.1" },
      devDependencies: { vite: "8.1.7" },
    });
    const arch0430 = sourceArchive(extractor, { releaseVersion: "0.43.0", extraFiles: { "examples/neutral-store/package.json": appPkg("0.43.0"), "examples/neutral-store/.gitignore": "/package-lock.json\n" } });
    const arch1160 = sourceArchive(extractor, { extraFiles: { "examples/neutral-store/package.json": appPkg("1.16.0"), "examples/neutral-store/.gitignore": "/package-lock.json\n" } });
    const arch1171 = sourceArchive(extractor, { releaseVersion: "1.17.1", extraFiles: { "examples/neutral-store/package.json": appPkg("1.17.1"), "examples/neutral-store/.gitignore": "/package-lock.json\n" } });
    const arch1180 = sourceArchive(extractor, { releaseVersion: "1.18.0", archiveCommit: commit1180, extraFiles: { "examples/neutral-store/package.json": appPkg("1.18.0"), "examples/neutral-store/.gitignore": "/package-lock.json\n" } });
    const pins = {
      "0.43.0": { snapshot: sha256Hex("{}"), rules: arch0430.rulesDigest, extractor: arch0430.extractorDigest },
      "1.16.0": { snapshot: sha256Hex("{}"), rules: arch1160.rulesDigest, extractor: arch1160.extractorDigest },
      "1.17.1": { snapshot: sha256Hex("{}"), rules: arch1171.rulesDigest, extractor: arch1171.extractorDigest },
      "1.18.0": { snapshot: sha256Hex("{}"), rules: arch1180.rulesDigest, extractor: arch1180.extractorDigest },
    };
    const buildRichLock = (rel: string, integrities: Record<string, string>, mutate?: (l: Record<string, Record<string, Record<string, unknown>>>) => void) => {
      const lock = JSON.parse(buildLockfile(rel, integrities, {
        "@openlup/core": {
          version: rel,
          resolved: `https://registry.npmjs.org/@openlup/core/-/core-${rel}.tgz`,
          integrity: integrities["@openlup/core"],
          license: "Apache-2.0",
        },
        "@openlup/platform": {
          version: rel,
          resolved: `https://registry.npmjs.org/@openlup/platform/-/platform-${rel}.tgz`,
          integrity: integrities["@openlup/platform"],
          bin: { openlup: "bin/openlup.mjs" },
          peerDependencies: { "@openlup/core": rel },
          peerDependenciesMeta: { "@openlup/core": { optional: false } },
        },
        pg: {
          version: "8.22.0",
          resolved: "https://registry.npmjs.org/pg/-/pg-8.22.0.tgz",
          integrity: sha512Sri("pg-8.22.0"),
          dependencies: { ms: "2.1.3" },
          peerDependencies: { "@types/pg": "^8.20.0" },
          peerDependenciesMeta: { "@types/pg": { optional: true } },
        },
        "react-dom": { version: "18.3.1", resolved: "https://registry.npmjs.org/react-dom/-/react-dom-18.3.1.tgz", integrity: sha512Sri("react-dom-18.3.1"), dependencies: { ms: "2.1.3" } },
        ms: { version: "2.1.3", resolved: "https://registry.npmjs.org/ms/-/ms-2.1.3.tgz", integrity: sha512Sri("ms-2.1.3") },
        vite: {
          version: "8.1.7",
          resolved: "https://registry.npmjs.org/vite/-/vite-8.1.7.tgz",
          integrity: sha512Sri("vite-8.1.7"),
          dev: true,
          funding: { url: "https://example.invalid/sponsor" },
          bin: { vite: "bin/vite.js" },
          dependencies: { "@types/pg": "^8.0.0" },
          peerDependencies: { jiti: "^2.0.0" },
          peerDependenciesMeta: { jiti: { optional: true } },
          optionalDependencies: { "@rolldown/binding-darwin-arm64": "1.1.8" },
        },
        "@types/pg": { version: "8.20.0", resolved: "https://registry.npmjs.org/@types/pg/-/pg-8.20.0.tgz", integrity: sha512Sri("@types/pg-8.20.0"), devOptional: true },
        "@rolldown/binding-darwin-arm64": {
          version: "1.1.8",
          resolved: "https://registry.npmjs.org/@rolldown/binding-darwin-arm64/-/binding-darwin-arm64-1.1.8.tgz",
          integrity: sha512Sri("@rolldown/binding-darwin-arm64-1.1.8"),
          dev: true,
          optional: true,
          cpu: ["arm64"],
          os: ["darwin"],
        },
      }, { rootVersion: "0.0.0", rootDependencies: { pg: "8.22.0", "react-dom": "18.3.1" }, rootDevDependencies: { vite: "8.1.7" } }));
      lock.packages["node_modules/pg/node_modules/ms"] = {
        version: "2.1.3",
        resolved: "https://registry.npmjs.org/ms/-/ms-2.1.3.tgz",
        integrity: sha512Sri("ms-2.1.3"),
      };
      if (mutate) mutate(lock);
      return JSON.stringify(lock);
    };
    const richRegistry = (name: string, rel: string, meta: Record<string, unknown>) => {
      if (name === "@openlup/core") return { ...meta, license: "Apache-2.0" };
      if (name === "@openlup/platform") {
        return { ...meta, bin: { openlup: "./bin/openlup.mjs" }, peerDependencies: { "@openlup/core": rel }, peerDependenciesMeta: { "@openlup/core": { optional: false } } };
      }
      if (name === "pg") {
        return { ...meta, dependencies: { ms: "2.1.3" }, peerDependencies: { "@types/pg": "^8.20.0" }, peerDependenciesMeta: { "@types/pg": { optional: true } } };
      }
      if (name === "vite") return { ...meta, funding: "https://example.invalid/sponsor", bin: "./bin/vite.js", dependencies: { "@types/pg": "^8.0.0" }, peerDependencies: { jiti: "^2.0.0" }, peerDependenciesMeta: { jiti: { optional: true } }, optionalDependencies: { "@rolldown/binding-darwin-arm64": "1.1.8" } };
      if (name === "@rolldown/binding-darwin-arm64") return { ...meta, cpu: ["arm64"], os: ["darwin"] };
      if (name === "react-dom") return { ...meta, dependencies: { ms: "2.1.3" } };
      return meta;
    };

    type LockPkgMap = Record<string, Record<string, Record<string, unknown>>>;
    const lockCases: [string, (l: Record<string, unknown>) => void][] = [
      ["missing-platform-bin", l => { delete (l as LockPkgMap).packages["node_modules/@openlup/platform"].bin; }],
      ["missing-vite-bin", l => { delete (l as LockPkgMap).packages["node_modules/vite"].bin; }],
      ["empty-bin-obj", l => { (l as LockPkgMap).packages["node_modules/ms"].bin = {}; }],
      ["license-mismatch", l => { (l as LockPkgMap).packages["node_modules/@openlup/core"].license = "MIT"; }],
      ["funding-mismatch", l => { (l as LockPkgMap).packages["node_modules/vite"].funding = { url: "https://example.invalid/other" }; }],
      ["cpu-mismatch", l => { (l as LockPkgMap).packages["node_modules/@rolldown/binding-darwin-arm64"].cpu = ["x64"]; }],
      ["os-mismatch", l => { (l as LockPkgMap).packages["node_modules/@rolldown/binding-darwin-arm64"].os = ["linux"]; }],
      ["empty-libc-obj", l => { (l as LockPkgMap).packages["node_modules/@rolldown/binding-darwin-arm64"].libc = {}; }],
      ["empty-cpu-obj", l => { (l as LockPkgMap).packages["node_modules/@rolldown/binding-darwin-arm64"].cpu = {}; }],
      ["string-os", l => { (l as LockPkgMap).packages["node_modules/@rolldown/binding-darwin-arm64"].os = "darwin"; }],
      ["peer-meta-mismatch", l => { (l as LockPkgMap).packages["node_modules/@openlup/platform"].peerDependenciesMeta = { "@openlup/core": { optional: true } }; }],
      ["duplicate-copy-mismatch", l => { (l as LockPkgMap).packages["node_modules/pg/node_modules/ms"].engines = { node: ">=18" }; }],
      ["dev-instead-of-devoptional", l => { delete (l as LockPkgMap).packages["node_modules/@types/pg"].devOptional; (l as LockPkgMap).packages["node_modules/@types/pg"].dev = true; }],
      ["invalid-optional-peer-range", l => {
        const typesPg = (l as LockPkgMap).packages["node_modules/@types/pg"];
        typesPg.version = "8.18.0";
        typesPg.resolved = "https://registry.npmjs.org/@types/pg/-/pg-8.18.0.tgz";
        typesPg.integrity = sha512Sri("@types/pg-8.18.0");
      }],
      ["optional-peer-only-pkg", l => {
        (l as LockPkgMap).packages["node_modules/jiti"] = { version: "2.7.0", resolved: "https://registry.npmjs.org/jiti/-/jiti-2.7.0.tgz", integrity: sha512Sri("jiti-2.7.0"), dev: true, optional: true };
      }],
      ["peer-local-nested-copy", l => {
        (l as LockPkgMap).packages["node_modules/pg/node_modules/@types/pg"] = { version: "8.20.0", resolved: "https://registry.npmjs.org/@types/pg/-/pg-8.20.0.tgz", integrity: sha512Sri("@types/pg-8.20.0"), dev: true, optional: true };
      }],
      ["top-level-version-mismatch", l => { l.version = "9.9.9"; }],
      ["top-level-name-mismatch", l => { l.name = "other"; }],
      ["top-level-requires-false", l => { l.requires = false; }],
      ["unreached-pkg", l => {
        (l as LockPkgMap).packages["node_modules/extra-unused"] = { version: "1.0.0", resolved: "https://registry.npmjs.org/extra-unused/-/extra-unused-1.0.0.tgz", integrity: sha512Sri("extra-unused-1.0.0") };
      }],
      ["prod-marked-optional", l => { (l as LockPkgMap).packages["node_modules/pg"].optional = true; }],
      ["prod-marked-dev", l => { (l as LockPkgMap).packages["node_modules/pg"].dev = true; }],
    ];
    for (const [slug, mutate] of lockCases) {
      const target = join(root, `rich-${slug}`);
      const { result, urls } = await create([target, "--release", "1.16.0"], ["1.16.0"], undefined, extractor, {
        starterPins: pins,
        tamperArchive: arch1160.archive,
        tamperRegistry: richRegistry,
        tamperLockfile: (rel, integrities) => buildRichLock(rel, integrities, mutate),
      });
      expect(result, slug).toMatchObject({ state: "failed", exitCode: 74 });
      if (slug === "duplicate-copy-mismatch") expect(result.findings![0].observed, slug).toContain("Registry integrity check failed for ms@2.1.3");
      expect(result.findings![0].fix, slug).toContain(`Leave ${target} untouched`);
      expect(urls.some(u => u.includes("github.com/")), slug).toBe(false);

      const { result: fb } = await create([join(root, `rich-fb-${slug}`), "--release", "1.19.0"], ["1.17.1", "1.18.0"], ["1.17.1", "1.18.0", "1.19.0"], extractor, {
        starterPins: pins,
        tamperManifest: (rel, integrities) => buildManifest(rel, integrities, rel === "1.18.0" ? commit1180 : commit),
        archiveByRelease: { [commit]: arch1171.archive, [commit1180]: arch1180.archive },
        tamperRegistry: richRegistry,
        tamperLockfile: (rel, integrities) => buildRichLock(rel, integrities, rel === "1.18.0" ? mutate : undefined),
      });
      expect(fb, `fb-${slug}`).toMatchObject({ state: "failed", exitCode: 74 });
      expect(fb.findings![0].fix, `fb-${slug}`).toContain("--release 1.17.1");
      expect(fb.findings![0].fix, `fb-${slug}`).not.toContain("--release 1.18.0");
    }

    // Positive controls: normalized `./` bin, string->object funding, peer:true compat, matching license/cpu/os, devOptional, two identical ms copies, and 0.43.0 dev overlap compatibility.
    const { result: richOk } = await create([join(root, "rich-ok"), "--release", "1.16.0"], ["1.16.0"], undefined, extractor, {
      starterPins: pins,
      tamperArchive: arch1160.archive,
      tamperRegistry: richRegistry,
      tamperLockfile: (rel, integrities) => buildRichLock(rel, integrities),
    });
    expect(richOk).toMatchObject({ state: "complete", exitCode: 0, release: "1.16.0" });

    const { result: peerFlagOk } = await create([join(root, "peer-flag-ok"), "--release", "1.16.0"], ["1.16.0"], undefined, extractor, {
      starterPins: pins,
      tamperArchive: arch1160.archive,
      tamperRegistry: richRegistry,
      tamperLockfile: (rel, integrities) => buildRichLock(rel, integrities, l => {
        (l as LockPkgMap).packages["node_modules/ms"].peer = true;
      }),
    });
    expect(peerFlagOk).toMatchObject({ state: "complete", exitCode: 0, release: "1.16.0" });

    const { result: v043Ok } = await create([join(root, "v043-dev-ok"), "--release", "0.43.0"], ["0.43.0"], undefined, extractor, {
      starterPins: pins,
      tamperArchive: arch0430.archive,
      tamperRegistry: richRegistry,
      tamperLockfile: (rel, integrities) => buildRichLock(rel, integrities, l => {
        delete l.packages["node_modules/@types/pg"].devOptional;
        l.packages["node_modules/@types/pg"].dev = true;
      }),
    });
    expect(v043Ok).toMatchObject({ state: "complete", exitCode: 0, release: "0.43.0" });

    const { result: richFbOk } = await create([join(root, "rich-fb-ok"), "--release", "1.19.0"], ["1.17.1", "1.18.0"], ["1.17.1", "1.18.0", "1.19.0"], extractor, {
      starterPins: pins,
      tamperManifest: (rel, integrities) => buildManifest(rel, integrities, rel === "1.18.0" ? commit1180 : commit),
      archiveByRelease: { [commit]: arch1171.archive, [commit1180]: arch1180.archive },
      tamperRegistry: richRegistry,
      tamperLockfile: (rel, integrities) => buildRichLock(rel, integrities),
    });
    expect(richFbOk).toMatchObject({ state: "failed", exitCode: 74 });
    expect(richFbOk.findings![0].fix).toContain("--release 1.18.0");

    // NODE_ENV=production must not omit devDependencies during pre-download lockfile graph verification.
    const jitiAppPkg = (ver: string, jitiVer: string) => JSON.stringify({
      name: "store",
      version: "0.0.0",
      dependencies: { "@openlup/core": ver, "@openlup/outbox": ver, "@openlup/platform": ver, pg: "8.22.0", "react-dom": "18.3.1" },
      devDependencies: { vite: "8.1.7", jiti: jitiVer },
    });
    const jitiBad1160 = sourceArchive(extractor, { extraFiles: { "examples/neutral-store/package.json": jitiAppPkg("1.16.0", "1.20.0"), "examples/neutral-store/.gitignore": "/package-lock.json\n" } });
    const jitiBad1180 = sourceArchive(extractor, { releaseVersion: "1.18.0", archiveCommit: commit1180, extraFiles: { "examples/neutral-store/package.json": jitiAppPkg("1.18.0", "1.20.0"), "examples/neutral-store/.gitignore": "/package-lock.json\n" } });
    const jitiGood1160 = sourceArchive(extractor, { extraFiles: { "examples/neutral-store/package.json": jitiAppPkg("1.16.0", "2.7.0"), "examples/neutral-store/.gitignore": "/package-lock.json\n" } });
    const jitiGood1180 = sourceArchive(extractor, { releaseVersion: "1.18.0", archiveCommit: commit1180, extraFiles: { "examples/neutral-store/package.json": jitiAppPkg("1.18.0", "2.7.0"), "examples/neutral-store/.gitignore": "/package-lock.json\n" } });
    const buildJitiLock = (rel: string, integrities: Record<string, string>, jitiVer: string) => buildRichLock(rel, integrities, l => {
      l.packages[""].devDependencies = { vite: "8.1.7", jiti: jitiVer };
      l.packages["node_modules/jiti"] = {
        version: jitiVer,
        resolved: `https://registry.npmjs.org/jiti/-/jiti-${jitiVer}.tgz`,
        integrity: sha512Sri(`jiti-${jitiVer}`),
        dev: true,
      };
    });
    const savedNodeEnv = testProcessEnv.NODE_ENV;
    testProcessEnv.NODE_ENV = "production";
    try {
      const badJitiTarget = join(root, "prod-env-bad-jiti");
      const { result: prodBadDirect, urls: prodBadUrls } = await create([badJitiTarget, "--release", "1.16.0"], ["1.16.0"], undefined, extractor, {
        starterPins: { ...pins, "1.16.0": { snapshot: sha256Hex("{}"), rules: jitiBad1160.rulesDigest, extractor: jitiBad1160.extractorDigest } },
        tamperArchive: jitiBad1160.archive,
        tamperRegistry: richRegistry,
        tamperLockfile: (rel, integrities) => buildJitiLock(rel, integrities, "1.20.0"),
      });
      expect(prodBadDirect).toMatchObject({ state: "failed", exitCode: 74 });
      expect(prodBadDirect.findings![0].fix).toContain(`Leave ${badJitiTarget} untouched`);
      expect(prodBadUrls.some(u => u.includes("registry.npmjs.org/") && !u.endsWith("/@openlup/core"))).toBe(false);
      expect(prodBadUrls.some(u => u.includes("github.com/"))).toBe(false);

      const { result: prodBadFb } = await create([join(root, "prod-env-bad-jiti-fb"), "--release", "1.19.0"], ["1.17.1", "1.18.0"], ["1.17.1", "1.18.0", "1.19.0"], extractor, {
        starterPins: { ...pins, "1.18.0": { snapshot: sha256Hex("{}"), rules: jitiBad1180.rulesDigest, extractor: jitiBad1180.extractorDigest } },
        tamperManifest: (rel, integrities) => buildManifest(rel, integrities, rel === "1.18.0" ? commit1180 : commit),
        archiveByRelease: { [commit]: arch1171.archive, [commit1180]: jitiBad1180.archive },
        tamperRegistry: richRegistry,
        tamperLockfile: (rel, integrities) => (rel === "1.18.0" ? buildJitiLock(rel, integrities, "1.20.0") : buildRichLock(rel, integrities)),
      });
      expect(prodBadFb).toMatchObject({ state: "failed", exitCode: 74 });
      expect(prodBadFb.findings![0].fix).toContain("--release 1.17.1");
      expect(prodBadFb.findings![0].fix).not.toContain("--release 1.18.0");

      const { result: prodGoodDirect } = await create([join(root, "prod-env-good-jiti"), "--release", "1.16.0"], ["1.16.0"], undefined, extractor, {
        starterPins: { ...pins, "1.16.0": { snapshot: sha256Hex("{}"), rules: jitiGood1160.rulesDigest, extractor: jitiGood1160.extractorDigest } },
        tamperArchive: jitiGood1160.archive,
        tamperRegistry: richRegistry,
        tamperLockfile: (rel, integrities) => buildJitiLock(rel, integrities, "2.7.0"),
      });
      expect(prodGoodDirect).toMatchObject({ state: "complete", exitCode: 0, release: "1.16.0" });

      const { result: prodGoodFb } = await create([join(root, "prod-env-good-jiti-fb"), "--release", "1.19.0"], ["1.17.1", "1.18.0"], ["1.17.1", "1.18.0", "1.19.0"], extractor, {
        starterPins: { ...pins, "1.18.0": { snapshot: sha256Hex("{}"), rules: jitiGood1180.rulesDigest, extractor: jitiGood1180.extractorDigest } },
        tamperManifest: (rel, integrities) => buildManifest(rel, integrities, rel === "1.18.0" ? commit1180 : commit),
        archiveByRelease: { [commit]: arch1171.archive, [commit1180]: jitiGood1180.archive },
        tamperRegistry: richRegistry,
        tamperLockfile: (rel, integrities) => (rel === "1.18.0" ? buildJitiLock(rel, integrities, "2.7.0") : buildRichLock(rel, integrities)),
      });
      expect(prodGoodFb).toMatchObject({ state: "failed", exitCode: 74 });
      expect(prodGoodFb.findings![0].fix).toContain("--release 1.18.0");
    } finally {
      if (savedNodeEnv === undefined) delete testProcessEnv.NODE_ENV;
      else testProcessEnv.NODE_ENV = savedNodeEnv;
    }

    // Partial outage & concurrent fulfillment order: HTTP 503 always wins over concurrent HTTP 404 regardless of resolution order.
    for (const firstReject of ["core", "outbox"] as const) {
      const { result: partialOutage } = await create([join(root, `partial-outage-${firstReject}`), "--release", "1.19.0"], ["1.17.1", "1.18.0"], ["1.17.1", "1.18.0", "1.19.0"], extractor, {
        starterPins: pins,
        tamperManifest: (rel, integrities) => buildManifest(rel, integrities, rel === "1.18.0" ? commit1180 : commit),
        archiveByRelease: { [commit]: arch1171.archive, [commit1180]: arch1180.archive },
        tamperRegistry: async (name, rel, meta) => {
          if (rel === "1.18.0" && (name === "@openlup/core" || name === "@openlup/outbox")) {
            await new Promise(resolveWait => setTimeout(resolveWait, (name.endsWith(firstReject) ? 5 : 15)));
            if (name === "@openlup/core") return null;
            throw new Error(`https://registry.npmjs.org/${name}/${rel} answered 503.`);
          }
          return richRegistry(name, rel, meta);
        },
        tamperLockfile: (rel, integrities) => buildRichLock(rel, integrities),
      });
      expect(partialOutage, firstReject).toMatchObject({ state: "failed", exitCode: 74 });
      expect(partialOutage.findings![0].observed, firstReject).toContain("503");
      expect(partialOutage.findings![0].fix, firstReject).not.toContain("--release 1.17.1");
    }

    // Read-only starter files rewritten by extract.mjs (package.json or .gitignore at 0444) fail pre-tar / pre-execution and in fallback.
    const rwMarker = join(root, "rw-extractor-executed");
    const rwExtractor = `${extractor}\nwriteFileSync(${JSON.stringify(rwMarker)}, "executed");\n`;
    const rwBase1160 = sourceArchive(rwExtractor, { extraFiles: { "examples/neutral-store/.gitignore": "/package-lock.json\n" } });
    const rwBase1171 = sourceArchive(rwExtractor, { releaseVersion: "1.17.1", extraFiles: { "examples/neutral-store/.gitignore": "/package-lock.json\n" } });
    const rwBase1180 = sourceArchive(rwExtractor, { releaseVersion: "1.18.0", archiveCommit: commit1180, extraFiles: { "examples/neutral-store/.gitignore": "/package-lock.json\n" } });
    const rwPins = {
      "1.16.0": { snapshot: sha256Hex("{}"), rules: rwBase1160.rulesDigest, extractor: rwBase1160.extractorDigest },
      "1.17.1": { snapshot: sha256Hex("{}"), rules: rwBase1171.rulesDigest, extractor: rwBase1171.extractorDigest },
      "1.18.0": { snapshot: sha256Hex("{}"), rules: rwBase1180.rulesDigest, extractor: rwBase1180.extractorDigest },
    };
    for (const roFile of ["examples/neutral-store/package.json", "examples/neutral-store/.gitignore"] as const) {
      const ro1160 = sourceArchive(rwExtractor, { extraFiles: { "examples/neutral-store/.gitignore": "/package-lock.json\n" }, fileModes: { [roFile]: 0o444 } });
      const ro1180 = sourceArchive(rwExtractor, { releaseVersion: "1.18.0", archiveCommit: commit1180, extraFiles: { "examples/neutral-store/.gitignore": "/package-lock.json\n" }, fileModes: { [roFile]: 0o444 } });
      const roTarget = join(root, `ro-${roFile.split("/").pop()}`);
      const { result: roFail } = await create([roTarget, "--release", "1.16.0"], ["1.16.0"], undefined, rwExtractor, { starterPins: rwPins, tamperArchive: ro1160.archive });
      expect(roFail, roFile).toMatchObject({ state: "failed", exitCode: 74 });
      expect(roFail.findings![0].fix, roFile).toContain(`Leave ${roTarget} untouched`);
      expect(existsSync(rwMarker), roFile).toBe(false);

      const { result: roFb } = await create([join(root, `ro-fb-${roFile.split("/").pop()}`), "--release", "1.19.0"], ["1.17.1", "1.18.0"], ["1.17.1", "1.18.0", "1.19.0"], rwExtractor, {
        starterPins: rwPins,
        tamperManifest: (rel, integrities) => buildManifest(rel, integrities, rel === "1.18.0" ? commit1180 : commit),
        archiveByRelease: { [commit]: rwBase1171.archive, [commit1180]: ro1180.archive },
      });
      expect(roFb, `fb-${roFile}`).toMatchObject({ state: "failed", exitCode: 74 });
      expect(roFb.findings![0].fix, `fb-${roFile}`).toContain("--release 1.17.1");
      expect(roFb.findings![0].fix, `fb-${roFile}`).not.toContain("--release 1.18.0");
    }
    const { result: roFixed } = await create([join(root, "ro-fixed"), "--release", "1.16.0"], ["1.16.0"], undefined, rwExtractor, { starterPins: rwPins, tamperArchive: rwBase1160.archive });
    expect(roFixed).toMatchObject({ state: "complete", exitCode: 0, release: "1.16.0" });
    expect(existsSync(rwMarker)).toBe(true);

    // Concatenated tar.gz members after zero-block end marker (missing core manifest before end) fail before tar and in fallback.
    const concatMarker = join(root, "concat-marker");
    const concatExtractor = `${extractor}\nwriteFileSync(${JSON.stringify(concatMarker)}, "executed");\n`;
    const part1_1160 = sourceArchive(concatExtractor, { omitFiles: ["packages/core/package.json"] });
    const part1_1180 = sourceArchive(concatExtractor, { releaseVersion: "1.18.0", archiveCommit: commit1180, omitFiles: ["packages/core/package.json"] });
    const part2Core1160 = gzipSync(Buffer.concat([
      buildRawUstarEntry(`openlup-${commit}/packages/core/package.json`, "0", Buffer.from(JSON.stringify({ name: "@openlup/core", version: "1.16.0" }))),
      Buffer.alloc(1024, 0),
    ]));
    const part2Core1180 = gzipSync(Buffer.concat([
      buildRawUstarEntry(`openlup-${commit1180}/packages/core/package.json`, "0", Buffer.from(JSON.stringify({ name: "@openlup/core", version: "1.18.0" }))),
      Buffer.alloc(1024, 0),
    ]));
    const concat1160 = Buffer.concat([part1_1160.archive, part2Core1160]);
    const concat1180 = Buffer.concat([part1_1180.archive, part2Core1180]);
    await expect(inspectTarGz(concat1160, `openlup-${commit}`)).rejects.toThrow(/malformed/u);

    const single1160 = sourceArchive(concatExtractor);
    const single1171 = sourceArchive(concatExtractor, { releaseVersion: "1.17.1" });
    const single1180 = sourceArchive(concatExtractor, { releaseVersion: "1.18.0", archiveCommit: commit1180 });
    const concatPins = {
      "1.16.0": { snapshot: sha256Hex("{}"), rules: single1160.rulesDigest, extractor: single1160.extractorDigest },
      "1.17.1": { snapshot: sha256Hex("{}"), rules: single1171.rulesDigest, extractor: single1171.extractorDigest },
      "1.18.0": { snapshot: sha256Hex("{}"), rules: single1180.rulesDigest, extractor: single1180.extractorDigest },
    };
    const concatTarget = join(root, "concat-tar-target");
    const { result: concatDirect } = await create([concatTarget, "--release", "1.16.0"], ["1.16.0"], undefined, concatExtractor, {
      starterPins: concatPins,
      tamperArchive: concat1160,
    });
    expect(concatDirect).toMatchObject({ state: "failed", exitCode: 74 });
    expect(concatDirect.findings![0].observed).toContain("malformed");
    expect(concatDirect.findings![0].fix).toContain(`Leave ${concatTarget} untouched`);
    expect(existsSync(concatMarker)).toBe(false);

    const { result: concatFb } = await create([join(root, "concat-tar-fb"), "--release", "1.19.0"], ["1.17.1", "1.18.0"], ["1.17.1", "1.18.0", "1.19.0"], concatExtractor, {
      starterPins: concatPins,
      tamperManifest: (rel, integrities) => buildManifest(rel, integrities, rel === "1.18.0" ? commit1180 : commit),
      archiveByRelease: { [commit]: single1171.archive, [commit1180]: concat1180 },
    });
    expect(concatFb).toMatchObject({ state: "failed", exitCode: 74 });
    expect(concatFb.findings![0].fix).toContain("--release 1.17.1");
    expect(concatFb.findings![0].fix).not.toContain("--release 1.18.0");

    const { result: concatFixed } = await create([join(root, "concat-tar-ok"), "--release", "1.19.0"], ["1.17.1", "1.18.0"], ["1.17.1", "1.18.0", "1.19.0"], concatExtractor, {
      starterPins: concatPins,
      tamperManifest: (rel, integrities) => buildManifest(rel, integrities, rel === "1.18.0" ? commit1180 : commit),
      archiveByRelease: { [commit]: single1171.archive, [commit1180]: single1180.archive },
    });
    expect(concatFixed).toMatchObject({ state: "failed", exitCode: 74 });
    expect(concatFixed.findings![0].fix).toContain("--release 1.18.0");
  }, 60_000);
});
