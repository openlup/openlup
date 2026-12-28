import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";

import { packageKinds } from "./public-api-config.ts";

export type SurfaceContract = {
  role?: unknown;
  maturity?: unknown;
  packageSmokeEvidence?: unknown;
  snapshot?: string;
  entrypoint?: string;
};

const generatedOutputIgnoreRules = ["/coverage/", "/dist/", "/node_modules/", "/release/"];
const agentGuideSections = [
  "Purpose and kind",
  "Subpath maturity",
  "Wiring example",
  "Sources and declarations",
  "Readiness codes",
  "Using this package in an application",
];

export const wiringExamplePath = "smoke/agentsWiringExample.ts";
export const readmeExamplePath = "smoke/readmeExample.ts";
export const guideDirectory = "docs/guide";
/** Every `AGENTS.md` entry point, package or root, stays within these limits. */
export const agentsFileCap = { lines: 200, bytes: 10240 } as const;

export function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

export function readJson<T>(root: string, path: string): T {
  return JSON.parse(readFileSync(join(root, path), "utf8")) as T;
}

/** The monorepo root when the package sits at `packages/<name>`; undefined in an extracted root. */
export function detectRepositoryRoot(packageRoot: string): string | undefined {
  const candidate = resolve(packageRoot, "..", "..");
  return existsSync(join(candidate, "config", "openlup-packages.json")) ? candidate : undefined;
}

// Every tarball carries an agent guide stating the package's kind, the
// maturity of each subpath and one wiring example that compiles in CI.
/** The code subpaths of an exports map; `./package.json` exports the manifest for tooling and has no surface row. */
export function codeExports(exports: Record<string, unknown> | undefined): Record<string, unknown> {
  const { "./package.json": _manifest, ...code } = exports ?? {};
  return code;
}

function markdownSection(source: string, heading: string): string | undefined {
  return source.match(new RegExp(`## ${heading}\n(?<body>[\\s\\S]*?)(?:\n## |$)`))?.groups?.body;
}

export function assertAgentGuide(
  packageRoot: string,
  kind: unknown,
  exports: Record<string, unknown>,
  surface: Record<string, SurfaceContract>,
  packedFiles: ReadonlySet<string>,
  violations: string[],
  // null: the package keeps no separate example file; the fence compiler type-checks the example instead.
  exampleSource: string | null = wiringExamplePath,
): void {
  if (typeof kind !== "string" || !packageKinds.includes(kind)) {
    violations.push(`release-gates.json: package kind must be one of ${packageKinds.join(", ")}`);
  }
  if (!packedFiles.has("AGENTS.md")) violations.push("npm pack: tarball is missing AGENTS.md");
  const guidePath = join(packageRoot, "AGENTS.md");
  if (!existsSync(guidePath)) {
    violations.push("AGENTS.md: missing agent guide");
    return;
  }
  const guide = readFileSync(guidePath, "utf8");
  for (const heading of agentGuideSections) {
    if (!markdownSection(guide, heading)) violations.push(`AGENTS.md: missing ${heading} section`);
  }
  if (!guide.includes(`Kind: \`${String(kind)}\`.`)) {
    violations.push("AGENTS.md: kind differs from release gates");
  }
  assertSurfaceTable(packageRoot, "AGENTS.md", "Subpath maturity", false, exports, surface, violations);
  const example = markdownSection(guide, "Wiring example")?.match(/```ts\n(?<code>[\s\S]*?)```/)?.groups?.code;
  if (exampleSource === null) {
    if (!example) violations.push("AGENTS.md: wiring example has no ts fence");
    return;
  }
  const examplePath = join(packageRoot, exampleSource);
  if (!existsSync(examplePath) || example !== readFileSync(examplePath, "utf8")) {
    violations.push(`AGENTS.md: wiring example differs from ${exampleSource}`);
  }
}

// One Unreleased section collects every change since the last version.
export function assertSingleUnreleasedSection(packageRoot: string, violations: string[]): void {
  const changelogPath = join(packageRoot, "CHANGELOG.md");
  if (!existsSync(changelogPath)) {
    violations.push("CHANGELOG.md: missing changelog");
    return;
  }
  const changelog = readFileSync(changelogPath, "utf8");
  const sections = changelog.match(/^## \[?Unreleased\b/gm)?.length ?? 0;
  if (sections > 1) violations.push(`CHANGELOG.md: ${sections} Unreleased sections; keep one`);
}

export function assertGeneratedOutputIgnores(packageRoot: string, violations: string[]): void {
  const gitignorePath = join(packageRoot, ".gitignore");
  if (!existsSync(gitignorePath)) {
    violations.push(".gitignore: missing extracted-root generated-output policy");
    return;
  }
  const rules = readFileSync(gitignorePath, "utf8")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith("#"));
  if (JSON.stringify(rules) !== JSON.stringify(generatedOutputIgnoreRules)) {
    violations.push(
      `.gitignore: expected exactly ${generatedOutputIgnoreRules.join(", ")}; received ${rules.join(", ")}`,
    );
  }
}

export function assertSurfaceTable(
  packageRoot: string,
  file: string,
  heading: string,
  withEvidence: boolean,
  exports: Record<string, unknown>,
  packageSurface: Record<string, SurfaceContract>,
  violations: string[],
): void {
  const path = join(packageRoot, file);
  const section = existsSync(path) ? markdownSection(readFileSync(path, "utf8"), heading) : undefined;
  if (!section) {
    violations.push(`${file}: missing ${heading} section`);
    return;
  }
  const lines = section.split(/\r?\n/).map((line) => line.trim()).filter((line) => line.startsWith("|"));
  const rows = lines.slice(2).map((line) => line.split("|").slice(1, -1).map((cell) => cell.trim()));
  const documented = new Set(rows.map((cells) => cells[0]?.replace(/^`|`$/g, "")));
  const expected = Object.keys(exports).sort();
  if (JSON.stringify([...documented].sort()) !== JSON.stringify(expected)) {
    violations.push(`${file}: maturity table exports differ from package exports`);
  }
  for (const cells of rows) {
    const subpath = cells[0]?.replace(/^`|`$/g, "");
    const contract = subpath ? packageSurface[subpath] : undefined;
    if (!contract) continue;
    const evidence = Array.isArray(contract.packageSmokeEvidence)
      ? contract.packageSmokeEvidence.map((path: unknown) => `\`${String(path)}\``).join("<br>")
      : "";
    const evidenceDiffers = withEvidence ? cells[3] !== evidence : cells.length !== 3;
    if (cells[1] !== contract.role || cells[2] !== contract.maturity || evidenceDiffers) {
      violations.push(`${file}: maturity row differs from release gates for ${subpath}`);
    }
  }
}

export function markdownFiles(root: string): string[] {
  return readdirSync(root, { withFileTypes: true }).flatMap((entry) => {
    if (entry.isDirectory() && [".git", "dist", "node_modules"].includes(entry.name)) return [];
    const path = join(root, entry.name);
    if (entry.isDirectory()) return markdownFiles(path);
    return entry.name.endsWith(".md") ? [path] : [];
  });
}

export function assertAgentsFileSize(root: string, file: string, violations: string[], label = file): void {
  const path = join(root, file);
  if (!existsSync(path)) return;
  const source = readFileSync(path, "utf8");
  const lines = source.split("\n").length - (source.endsWith("\n") ? 1 : 0);
  const bytes = Buffer.byteLength(source);
  if (lines > agentsFileCap.lines || bytes > agentsFileCap.bytes) {
    violations.push(`${label}: ${lines} lines and ${bytes} bytes exceed the cap of ${agentsFileCap.lines} lines and ${agentsFileCap.bytes} bytes; link to the guide instead`);
  }
}

export function scriptsForPage(label: string, scripts?: Record<string, string>, starterScripts?: Record<string, string>): Record<string, string> | undefined {
  return /^(?:docs\/guide\/(?:how-to\/(?:build\/(?:customize-the-starter|own-the-client)|extend\/catalogue-extension)|start\/goal-to-command-map)|skills\/openlup-configure-store\/SKILL)\.md$/.test(label)
    ? starterScripts : scripts;
}
