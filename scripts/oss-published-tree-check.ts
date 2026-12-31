#!/usr/bin/env node
// Self-checks for an already-published checkout; source-only partition inputs stay out of --policy.

import { createHash } from "node:crypto";
import { existsSync, lstatSync, readFileSync, writeFileSync } from "node:fs";
import { isAbsolute, join, posix } from "node:path";
import { pathToFileURL } from "node:url";
import { PUBLIC_EXECUTION_ENTRYPOINTS, SOURCE_RELEASE_CONTRACT_PATH, isDirectExecutionEntrypoint, validateSourceReleaseContract } from "./oss-publication-contract.ts";
import { PUBLICATION_CATALOG_PATH, PUBLIC_POLICY_REGISTRY_PATH, packageExecutionDigest, parsePublicPolicyRegistry, parsePublicPublicationCatalog, effectivePublicCatalogPaths, createPublicPublicationCatalog, isGuidePageArea, isManifestPinnedSqlArea, type PublicPackageExecutionSurface } from "./oss-publication-policy.ts";
import { carriesPrivateOperationalCoordinate } from "./oss-public-coordinate-detector.ts";
import { runPlatformMigrationManifestCheck } from "./platform-migration-manifest.ts";
import { comparePublicTypecheck, readPublicTypecheckCompatibility, runPublicTypecheckProjects, summarizePublicDiagnostics } from "./oss-public-typecheck.ts";
import { assertDocumentationNavigation, readDocumentationState } from "./documentation-routing.ts";
import { documentationGit, readDocumentationObjects, resolveDocumentationBase, type DocumentationBase } from "./documentation-git.ts";
import { evaluatePlatformMigrationManifest, evaluatePlatformMigrationManifestHistory, isQualifiedPlatformMigrationPath, type PlatformMigrationManifest } from "./platform-migration-manifest.ts";
import { UNPUBLISHED_POST_1_4_MIGRATION_REMOVAL_ALLOWLIST } from "./migrations/types.ts";
import { assertAdmittedPlatformForward, deriveSourceReleaseContract } from "./oss-source-release-contract.ts";
import { AGENT_GUIDE_PATH, renderAgentGuide, renderDocumentationSourceMap, SOURCE_MAP_PATH } from "./documentation-navigation.ts";
import { HTTP_ENDPOINTS_PATH, renderHttpEndpointCatalogue } from "./documentation-endpoint-catalogue.ts";
import { assertMaterializedOutputInventory } from "./oss-published-tree-output.ts";
import { isChangelogFragment, isChangelogFragmentArea } from "./packages/changelog-fragments.ts";
// eslint-disable-next-line no-restricted-imports -- reuse the package documentation contract for the root guide
import { assertAgentsFileSize } from "../packages/core/scripts/documentation-hygiene.ts";
import { PACKAGES_CONFIG_PATH } from "./packages/package-manifest-policy.ts";
import { isMigrationSlotAfter, isUtcMigrationSlot, MIGRATION_RAILS, migrationIdentity, migrationSlotFloor } from "./migration-slots.mjs";
import { assertMigrationBlocks } from "./packages/packages-check.ts";
import { assertStarterCarriersAppendOnly, checkStarterCarriers } from "./packages/starter-carrier.ts";
import { countedSet, forecastUpgrade, upgradeAllowance, RELEASE_NOTE_PACKAGED_CONTENT_REMEDY, assertSimulatedUpgradePage, findReleaseNotePackagedContentViolations, preparedCoreVersion } from "./packages/release-docs-pass.ts";
// eslint-disable-next-line no-restricted-imports -- the policy check reports Core's release form of the required-starter rule in-process
import { requiredStarterReleaseViolations } from "../packages/core/scripts/documentation-guide-content.ts";
export { assertMaterializedOutputInventory, materializedOutputPaths } from "./oss-published-tree-output.ts";

/** Append-only migration history at the PR, merge-group, or local committed comparison boundary. */
const MIGRATION_SHA = /^[a-f0-9]{40}$/u;
const MIGRATION_MANIFEST = "config/platform-migration-manifest.json";
const FORWARD = /^(?:db\/platform|supabase)\/migrations\/\d{14}_[A-Za-z0-9_-]+\.sql$/u;
const BASELINES = new Set(["db/platform/migrations/00000000000000_platform_baseline.sql", "supabase/migrations/00000000000000_platform_schema_baseline.sql"]);
type MigrationEntry = { path: string; mode: string; oid: string };

function migrationSnapshot(root: string, revision: string): Map<string, MigrationEntry> {
  const rows = documentationGit(root, ["ls-tree", "-r", "-z", "--full-tree", revision, "--", MIGRATION_MANIFEST, ...MIGRATION_RAILS]).toString("utf8").split("\0").filter(Boolean);
  const entries = rows.map((row) => {
    const match = /^(100644|100755) blob ([a-f0-9]{40})\t([^\0]+)$/u.exec(row);
    if (!match) throw new Error(`migration history: unsupported Git entry at ${revision}`);
    return { path: match[3]!, mode: match[1]!, oid: match[2]! };
  });
  return new Map(entries.map((entry) => [entry.path, entry]));
}

export function assertAppendOnlyMigrationHistory(root: string, base: string, head: string, { enforceUtc = true } = {}): string[] {
  if (!MIGRATION_SHA.test(base) || !MIGRATION_SHA.test(head) || base === head) throw new Error("migration history requires distinct full base and head commit SHAs");
  const actualHead = documentationGit(root, ["rev-parse", "HEAD"]).toString("utf8").trim();
  if (actualHead !== head) throw new Error("migration history head differs from the checkout");
  documentationGit(root, ["merge-base", "--is-ancestor", base, head]);
  const before = migrationSnapshot(root, base), after = migrationSnapshot(root, head);
  const additions: string[] = [];
  const ordinaryAdditions: { path: string; version: string; rail: string }[] = [];
  const observations: string[] = [];
  const introduced = new Set<string>();
  for (const path of new Set([...before.keys(), ...after.keys()])) {
    if (path === MIGRATION_MANIFEST) continue;
    const old = before.get(path), next = after.get(path);
    if (old?.oid === next?.oid && old?.mode === next?.mode) continue;
    if (old && !next && UNPUBLISHED_POST_1_4_MIGRATION_REMOVAL_ALLOWLIST.has(path)) continue;
    if (old || !next || next.mode !== "100644" || BASELINES.has(path) || (!FORWARD.test(path) && !isQualifiedPlatformMigrationPath(path)))
      throw new Error(`migration history refuses an edit, deletion, mode change or unsupported addition: ${path}`);
    const bytes = documentationGit(root, ["cat-file", "blob", next.oid]);
    assertAdmittedPlatformForward(root, base, head, path, bytes);
    additions.push(path);
    const identity = migrationIdentity(path);
    if (identity && !identity.qualifier) {
      const { version, rail } = identity;
      ordinaryAdditions.push({ path, version, rail });
      if (!isUtcMigrationSlot(version)) observations.push(`migration history requires an exact UTC second: ${path}`);
      if (introduced.has(version)) observations.push(`migration history repeats introduced ordinary version ${version}: ${path}`);
      introduced.add(version);
    }
  }
  if (enforceUtc && observations.length) throw new Error(observations.join("\n"));
  const floor = migrationSlotFloor(before.keys());
  const railVersions = new Set<string>();
  for (const { path, version, rail } of ordinaryAdditions) {
    if (!isMigrationSlotAfter(version, floor)) {
      throw new Error(`migration history refuses a non-increasing version: ${path}; slot must be strictly later than ${floor} across both migration rails in the checked base. For your stale PR, fetch origin/main and use npm run landing:merge -- --re-slot (When to run the landing helper).`);
    }
    const railVersion = `${rail}:${version}`;
    if (railVersions.has(railVersion)) throw new Error(`migration history refuses a non-increasing version: ${path}`);
    railVersions.add(railVersion);
  }
  if (additions.some((path) => path.startsWith(MIGRATION_RAILS[1])) && !before.has("supabase/migrations/00000000000000_platform_schema_baseline.sql"))
    throw new Error("migration history requires the frozen managed baseline");
  const priorEntry = before.get(MIGRATION_MANIFEST), currentEntry = after.get(MIGRATION_MANIFEST);
  if (!priorEntry || !currentEntry || priorEntry.mode !== "100644" || currentEntry.mode !== "100644") throw new Error("migration history requires both regular portable manifests");
  const migrationEntries = [...after.values()].filter(({ path }) => path.startsWith(MIGRATION_RAILS[0]));
  const batchEntries = [priorEntry, currentEntry, ...migrationEntries];
  const batchBlobs = readDocumentationObjects(root, batchEntries.map((entry) => entry.oid));
  const readBatchText = (index: number): string => {
    const raw = batchBlobs[index];
    if (!raw) throw new Error(`migration history missing git object: ${batchEntries[index]!.oid}`);
    return raw.toString("utf8");
  };
  const prior = JSON.parse(readBatchText(0)) as PlatformMigrationManifest;
  const current = JSON.parse(readBatchText(1)) as PlatformMigrationManifest;
  const migrations = migrationEntries.map((entry, index) => ({ file: entry.path, content: readBatchText(index + 2) }));
  const errors = evaluatePlatformMigrationManifest({ manifest: current, migrations });
  if (errors.length) throw new Error(`migration history manifest refuses: ${errors.join("; ")}`);
  const historyErrors = evaluatePlatformMigrationManifestHistory(prior, current, additions.filter((path) => path.startsWith(MIGRATION_RAILS[0])));
  if (historyErrors.length) throw new Error(`migration history manifest refuses: ${historyErrors.join("; ")}`);
  return observations;
}

const MANIFEST = "package.json";

const AGENT_INSTRUCTION_FILE = /(^|\/)(AGENTS|CLAUDE|GEMINI)\.md$|(^|\/)\.cursor\/rules(\/|$)/u;
const ADOPTER_KIT = "docs/platform/adopter-kit";
const ADOPTER_KIT_DEPENDENCIES = `${ADOPTER_KIT}/dependabot.template.yml`;

/**
 * Keeps contributor and adopter agent guidance apart. Agent tools load instruction files by name,
 * so one outside the repository root or a package root would govern contributors working in that
 * folder, and an adopter-kit template under such a name would too. The kit's dependency template
 * must also group every published package, or an adopter upgrades a mixed set.
 */
export function assertAgentGuidancePlacement(root: string, paths: Iterable<string>): void {
  const violations: string[] = [];
  const packages: string[] = [];
  for (const path of paths) {
    const allowed = /^(packages\/[^/]+\/)?([^/]+|\.cursor\/rules\/.+)$/u.test(path);
    if (AGENT_INSTRUCTION_FILE.test(path) && !allowed) {
      violations.push(`${path}: an agent-instruction file may sit only at the repository root or a package root`);
    }
    if (/^packages\/[^/]+\/package\.json$/u.test(path)) packages.push(path);
  }
  const template = join(root, ADOPTER_KIT_DEPENDENCIES);
  const hasTemplate = existsSync(template);
  const patterns = hasTemplate
    ? [...readFileSync(template, "utf8").matchAll(/^\s*-\s*"([^"]+)"\s*$/gmu)].map((match) => match[1]!)
    : [];
  if (!hasTemplate) violations.push(`${ADOPTER_KIT_DEPENDENCIES}: the adopter kit's dependency template is missing`);
  const covers = (name: string) => patterns.some((pattern) =>
    new RegExp(`^${pattern.replace(/[.+?^${}()|[\]\\]/gu, "\\$&").replace(/\*/gu, "[^/]*")}$`, "u").test(name));
  for (const path of packages) {
    const manifest = JSON.parse(readFileSync(join(root, path), "utf8")) as { name?: string; private?: boolean };
    if (manifest.private === true || typeof manifest.name !== "string") continue;
    if (!covers(manifest.name)) violations.push(`${ADOPTER_KIT_DEPENDENCIES}: no group pattern covers published package ${manifest.name}`);
  }
  if (violations.length > 0) throw new Error(`agent guidance placement:\n${violations.join("\n")}`);
}

// A maintainer's home directory or a Windows drive path names one machine, never the published tree.
const ABSOLUTE_FILESYSTEM_PATH = /(?<![\w.~:/-])(?:file:\/\/)?\/(?:Users|home)\/[A-Za-z0-9._-]+|(?<![\w\\])[A-Za-z]:[\\/]Users[\\/][A-Za-z0-9._-]+/gu;

/** Repository-wide: tracked Markdown carries no absolute filesystem path. */
export function assertNoAbsoluteFilesystemPaths(root: string, paths: Iterable<string>): void {
  const violations: string[] = [];
  for (const path of paths) {
    if (!path.endsWith(".md")) continue;
    const found = [...readFileSync(join(root, path), "utf8").matchAll(ABSOLUTE_FILESYSTEM_PATH)].map((match) => match[0]);
    if (found.length > 0) violations.push(`${path}: absolute filesystem path ${[...new Set(found)].join(", ")}`);
  }
  if (violations.length > 0) throw new Error(`tracked Markdown names a local filesystem path:\n${violations.join("\n")}`);
}

/** Shift-left release-note audit: every tracked changelog fragment must pass the packed core neutrality rules. */
export function assertChangelogFragmentsPackagedContent(root: string, paths: Iterable<string>): void {
  const violations: string[] = [];
  for (const path of paths) {
    if (!isChangelogFragment(path)) continue;
    violations.push(...findReleaseNotePackagedContentViolations(path, readFileSync(join(root, path), "utf8")));
  }
  if (violations.length > 0) {
    throw new Error(
      `changelog fragments contain downstream leakage that would fail packed core audit:\n`
      + `${violations.join("\n")}\n`
      + `Fix: ${RELEASE_NOTE_PACKAGED_CONTENT_REMEDY}.`,
    );
  }
}

const trackedFiles = (root: string): string[] =>
  documentationGit(root, ["ls-files", "-z"]).toString("utf8").split("\0").filter(Boolean);

function requireStagedCatalogInput(root: string, path: string, contents: Buffer): void {
  const stage = documentationGit(root, ["--literal-pathspecs", "ls-files", "--stage", "-z", "--", path]).toString("utf8");
  const entry = /^100644 ([a-f0-9]{40}) 0\t[^\0]+\0$/u.exec(stage);
  if (!entry || !documentationGit(root, ["cat-file", "blob", entry[1]!]).equals(contents))
    throw new Error(`sync-catalog: stage the current regular non-executable file before syncing: ${path}`);
}

/** Admit new tracked outputs only after the existing public trust checks hold. */
export function syncPublicOutputCatalog(root: string): string[] {
  const catalogPath = join(root, PUBLICATION_CATALOG_PATH);
  const catalogBytes = readFileSync(catalogPath);
  const source = catalogBytes.toString("utf8");
  const catalog = parsePublicPublicationCatalog(source);
  const tracked = trackedFiles(root);
  const trackedSet = new Set(tracked);
  const untracked = documentationGit(root, ["ls-files", "--others", "--exclude-standard", "-z"])
    .toString("utf8").split("\0").filter(Boolean);
  if (untracked.length) throw new Error(`sync-catalog: add files to Git before syncing: ${untracked.join(", ")}`);
  const admitted = new Set(effectivePublicCatalogPaths(source, tracked.map((path) => {
    const stat = lstatSync(join(root, path));
    return { path, mode: stat.isFile() ? (stat.mode & 0o111 ? "100755" : "100644") : "unsupported" };
  }), (path) => readFileSync(join(root, path))).map(({ path }) => path));
  const missing = tracked.filter((path) => !admitted.has(path));
  const registryBytes = readFileSync(join(root, PUBLIC_POLICY_REGISTRY_PATH));
  if (missing.length) {
    requireStagedCatalogInput(root, PUBLICATION_CATALOG_PATH, catalogBytes);
    requireStagedCatalogInput(root, PUBLIC_POLICY_REGISTRY_PATH, registryBytes);
  }
  const policy = parsePublicPolicyRegistry(registryBytes.toString("utf8"));
  const active = new Set(policy.activePaths);
  const withheld = new Set(catalog.guardViability.filter((row) => row.status === "withheld")
    .flatMap((row) => row.withheldPaths));
  for (const path of missing) {
    if (isChangelogFragmentArea(path) || isGuidePageArea(path) || isManifestPinnedSqlArea(path) || withheld.has(path) || active.has(path))
      throw new Error(`sync-catalog: ${path} requires pattern or explicit policy admission`);
    const stat = lstatSync(join(root, path));
    if (!stat.isFile() || (stat.mode & 0o111)) throw new Error(`sync-catalog: ${path} must be a regular non-executable file`);
    const contents = readFileSync(join(root, path));
    requireStagedCatalogInput(root, path, contents);
    const text = contents.toString("utf8");
    if (isDirectExecutionEntrypoint(path, text) && !PUBLIC_EXECUTION_ENTRYPOINTS.includes(path as typeof PUBLIC_EXECUTION_ENTRYPOINTS[number]))
      throw new Error(`sync-catalog: unauthorized execution entrypoint ${path}`);
    if (carriesPrivateOperationalCoordinate(text, path)) throw new Error(`sync-catalog: private coordinate in ${path}`);
  }
  assertMaterializedRepositoryDocReferences(root, trackedSet);
  const rows = [...catalog.publicPaths.filter(({ path }) => trackedSet.has(path)),
    ...missing.map((path) => ({ path, class: "public-output" }))]
    .sort((left, right) => Buffer.compare(Buffer.from(left.path), Buffer.from(right.path)));
  writeFileSync(catalogPath, createPublicPublicationCatalog(rows, catalog.guardViability).contents);
  return missing;
}

const PROHIBITED_PROVENANCE = new RegExp(["real GitHub", " schedule|Production runs ", "measured|production runs ", "measured on|github\\.com\\/example\\/app"].join(""), "iu");

function checkRepositoryDocReferencesText(path: string, contents: string, paths: Set<string>): void {
  if (PROHIBITED_PROVENANCE.test(contents)) throw new Error(`${path}: private schedule provenance or dead runtime default is present in the public tree`);
  for (const match of contents.matchAll(/["']\/(docs\/[A-Za-z0-9_.@%+[\]/-]+\.md)(?:#[A-Za-z0-9_.:-]+)?["']/gu)) if (!paths.has(match[1]!)) throw new Error(`${path}: runtime runbook reference is absent from the public tree: ${match[0]}`);
  for (const match of contents.matchAll(/["'](\.agents\/hooks\/[A-Za-z0-9_.@%+[\]/-]+)["']/gu)) if (!paths.has(match[1]!)) throw new Error(`${path}: runtime support reference is absent from the public tree: ${match[0]}`);
}

function assertMaterializedMarkdownLinks(root: string, paths: Iterable<string>): void {
  const inventory = new Set(paths);
  const directories = new Set<string>();
  for (const item of inventory) {
    let slash = item.indexOf("/");
    while (slash >= 0) {
      directories.add(item.slice(0, slash));
      slash = item.indexOf("/", slash + 1);
    }
  }
  const exactPath = /^(?:(?:\.\.?\/)|(?:\.github|api|config|db|deploy|docs|mcp|packages|scripts|server|src|supabase|tests)\/)[A-Za-z0-9_.@%+[\]/-]+\.(?:md|json|ts|tsx|js|mjs|cjs|sh|sql|toml|ya?ml)(?:#[A-Za-z0-9_.:-]+)?$/u;
  const variants = (path: string): string[] => path.endsWith(".mjs") ? [path, `${path.slice(0, -4)}.mts`] : path.endsWith(".cjs") ? [path, `${path.slice(0, -4)}.cts`] : path.endsWith(".js") ? [path, `${path.slice(0, -3)}.ts`, `${path.slice(0, -3)}.tsx`] : [path];
  for (const path of inventory) {
    if (!path.endsWith(".md")) continue;
    const markdown = readFileSync(join(root, path), "utf8");
    for (const [, raw] of markdown.matchAll(/\]\(([^)]+)\)/gu)) {
      if (raw.startsWith("#") || /^(?:[a-z][a-z0-9+.-]*:|\/)/iu.test(raw)) continue;
      const target = raw.split(/[?#]/u)[0]; const parent = path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "";
      const candidate = posix.normalize(posix.join(parent, target)).replace(/\/$/u, ""); const materialized = candidate !== ".." && !candidate.startsWith("../") && (inventory.has(candidate) || (target.endsWith("/") && directories.has(candidate))); if (target !== "" && !materialized) throw new Error(`${path}: local Markdown link is missing ${raw}`);
    }
    for (const [, raw] of markdown.matchAll(/`([^`\n]+)`/gu)) {
      if (!exactPath.test(raw)) continue;
      const target = raw.split("#", 1)[0]; const parent = posix.dirname(path) === "." ? "" : posix.dirname(path); let workspace = parent;
      while (workspace !== "" && !inventory.has(`${workspace}/package.json`)) workspace = workspace.includes("/") ? workspace.slice(0, workspace.lastIndexOf("/")) : "";
      const bases = /^\.\.?\//u.test(raw) ? [parent] : ["", workspace]; const candidates = [...new Set(bases.flatMap((base) => variants(posix.normalize(posix.join(base, target)))))].filter((candidate) => candidate !== ".." && !candidate.startsWith("../"));
      if (!candidates.some((candidate) => inventory.has(candidate))) throw new Error(`${path}: inline-code repository path is missing ${raw}`);
    }
  }
} function assertMaterializedRepositoryDocReferences(root: string, paths: Set<string>): void { for (const path of paths) { const bytes = readFileSync(join(root, path)); if (bytes.includes(0)) continue; checkRepositoryDocReferencesText(path, bytes.toString("utf8"), paths); } }

function assertMaterializedExecutionReferences(root: string, paths: Set<string>, commands: Set<string>): void {
  const packageCommands = (path: string): readonly [string, Set<string>] => { let parent = path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : ""; for (;;) { const manifest = parent === "" ? MANIFEST : `${parent}/${MANIFEST}`; if (paths.has(manifest)) return [manifest, new Set(Object.keys((JSON.parse(readFileSync(join(root, manifest), "utf8")) as { scripts?: Record<string, string> }).scripts ?? {}))]; if (parent === "") return [MANIFEST, commands]; parent = parent.includes("/") ? parent.slice(0, parent.lastIndexOf("/")) : ""; } };
  const workspaceCommandSets = (path: string, invocation: string): readonly (readonly [string, Set<string>])[] | null => { const selectors = [...invocation.matchAll(/(?:^|\s)(?:--workspace|-w)(?:=|\s+)([^\s`"']+)/gu)].map((match) => (match[1] ?? "").replace(/^\.\//u, "").replace(/\/+$/u, "")); const invalidMode = /(?:^|\s)(?:--workspaces|-ws)=((?!true(?:\s|$)|false(?:\s|$))[^\s`"']+)/u.exec(invocation)?.[1]; if (invalidMode) throw new Error(`${path}: unsupported npm workspaces mode: ${invalidMode}`); const workspaceModes = [...invocation.matchAll(/(?:^|\s)(?:--workspaces|-ws)(?:=(true|false))?(?=\s|$)/gu)].map((match) => match[1] !== "false"); if (new Set(workspaceModes).size > 1) throw new Error(`${path}: npm workspace mode is contradictory`); const all = workspaceModes[0] === true; const disabled = workspaceModes[0] === false; const includeRoot = /(?:^|\s)--include-workspace-root(?:=true)?(?=\s|$)/u.test(invocation); if (disabled) { if (selectors.length > 0) throw new Error(`${path}: disabled npm workspaces cannot combine with named selectors`); return [[MANIFEST, commands]]; } if (!all && selectors.length === 0) return null; if (all && selectors.length > 0) throw new Error(`${path}: npm workspace selection cannot combine --workspaces with named selectors`); const rootManifest = JSON.parse(readFileSync(join(root, MANIFEST), "utf8")) as { workspaces?: string[] }; const declared = new Set(rootManifest.workspaces ?? []); const candidates = [...paths].filter((manifest) => manifest.endsWith(`/${MANIFEST}`)).flatMap((manifest) => { const directory = manifest.slice(0, -(`/${MANIFEST}`).length); if (!declared.has(directory)) return []; const value = JSON.parse(readFileSync(join(root, manifest), "utf8")) as { name?: string; scripts?: Record<string, string> }; return [{ manifest, directory, name: value.name ?? "", commands: new Set(Object.keys(value.scripts ?? {})) }]; }); if (candidates.length !== declared.size) throw new Error(`${path}: public workspace manifests do not exactly match root workspaces`); const selected = all ? candidates : selectors.map((selector) => { const matches = candidates.filter((candidate) => selector === candidate.directory || selector === candidate.name); if (matches.length !== 1) throw new Error(`${path}: npm workspace selector is unknown or ambiguous: ${selector}`); return matches[0]!; }); const unique = [...new Map(selected.map((candidate) => [candidate.manifest, candidate])).values()]; return [...unique.map((candidate) => [candidate.manifest, candidate.commands] as const), ...(includeRoot ? [[MANIFEST, commands] as const] : [])]; };
  const assertModeledNpmOptions = (path: string, contents: string): void => {
    if (/\bnpm_config_(?:prefix|workspace|workspaces|location)\s*=/iu.test(contents)) {
      throw new Error(`${path}: npm package context cannot be supplied through environment configuration`);
    }
    const allowed = new Set(["--workspace", "-w", "--workspaces", "-ws", "--include-workspace-root", "--prefix", "-C", "--silent", "-s", "--if-present", "--ignore-scripts", "--foreground-scripts", "--loglevel", "--json", "--color", "--timing", "--dry-run"]);
    const allowedValues = new Map([["--loglevel", new Set(["silent", "error", "warn", "notice", "http", "info", "verbose", "silly"])], ["--color", new Set(["true", "false", "always", "never"])]]);
    const runner = /(?:^|\s)(?:run(?:-script)?|rum|urn|test|start|stop|restart|t|tst)(?=\s|$)/u;
    for (const [, jsonProperty, args] of contents.matchAll(/(^[ \t]*(?:\{[ \t]*)?"[A-Za-z_][\w-]*"[ \t]*:[ \t]*")?\bnpm\s+([^\n\r`]+)/gmu)) {
      // The trailing delimiter of a JSON property value is outside the npm command.
      const command = jsonProperty ? args.replace(/(?<!\\)"[ \t]*[,}]?[ \t]*$/u, "") : args;
      const invocation = command.split(/\s+--(?:\s|$)/u, 1)[0] ?? "";
      const quotes = jsonProperty ? /\\?["']/gu : /["']/gu;
      if (/["']/u.test(invocation) && runner.test(invocation.replace(quotes, ""))) {
        throw new Error(`${path}: unsupported shell quoting in npm command`);
      }
      if (!runner.test(invocation)) continue;
      for (const option of invocation.matchAll(/(?:^|\s)(--[\w-]+|-[A-Za-z]+)(?:=[^\s`"']+)?(?=\s|$)/gu)) {
        if (!allowed.has(option[1]!)) throw new Error(`${path}: unmodeled npm option changes or obscures package execution context: ${option[1]}`);
      }
      const valued = [...invocation.matchAll(/(?:^|\s)(--loglevel|--color)(?:=|\s+)([^\s`"']+)/gu)];
      const valueTokens = [...invocation.matchAll(/(?:^|\s)(--loglevel|--color)(?==|\s|$)/gu)];
      if (valued.length !== valueTokens.length || valued.some((match) => !allowedValues.get(match[1]!)?.has(match[2]!))) {
        throw new Error(`${path}: npm option has a missing or unsupported value`);
      }
    }
  };
  const prefixCommandSet = (path: string, invocation: string): readonly [string, Set<string>] | null => { const rawPrefixes = [...invocation.matchAll(/(?:^|\s)(?:--prefix|-C)(?:=|\s+)([^\s`"']+)/gu)].map((match) => match[1] ?? ""); if (rawPrefixes.length === 0) return null; const manifests = rawPrefixes.map((raw) => { const cleaned = raw.replace(/^\.\//u, "").replace(/\/+$/u, "") || "."; const normalized = posix.normalize(cleaned); if (isAbsolute(raw) || raw.includes("\\") || normalized !== cleaned || normalized === ".." || normalized.startsWith("../")) throw new Error(`${path}: npm prefix must be a normalized repository-local package path: ${raw}`); const manifest = normalized === "." ? MANIFEST : `${normalized}/${MANIFEST}`; if (!paths.has(manifest)) throw new Error(`${path}: npm prefix has no exact public package manifest: ${raw}`); return manifest; }); if (new Set(manifests).size !== 1) throw new Error(`${path}: npm prefix selection is contradictory`); const manifest = manifests[0]!; return [manifest, new Set(Object.keys((JSON.parse(readFileSync(join(root, manifest), "utf8")) as { scripts?: Record<string, string> }).scripts ?? {}))]; };
  for (const path of paths) {
    if (!(path.startsWith("mcp/") || path.endsWith(".md") || path === ".env.example") || (!path.endsWith(".md") && !path.endsWith(".json") && !path.endsWith(".json.example") && path !== ".env.example")) continue;
    // These installed recipes run from the extracted starter application root.
    const npmContext = /^packages\/core\/(?:docs\/guide\/(?:how-to\/(?:build\/(?:customize-the-starter|own-the-client)|extend\/catalogue-extension)|start\/goal-to-command-map)|skills\/openlup-configure-store\/SKILL)\.md$/u.test(path)
      ? "examples/neutral-store/package.json" : path;
    const contents = readFileSync(join(root, path), "utf8"); const [manifestPath, knownCommands] = packageCommands(npmContext); assertModeledNpmOptions(path, contents);
    for (const match of contents.matchAll(/\bnpm\s+(?:(?:(?:--workspaces|-ws)(?:=[^\s`"']+)?|(?:--workspace|-w|--prefix|-C|--loglevel|--color)(?:=|\s+)[^\s`"']+|--[\w-]+(?:=[^\s`"']+)?|-[A-Za-z]+)\s+)*(?:(?:run(?:-script)?|rum|urn)\s+(?:(?:(?:--workspaces|-ws)(?:=[^\s`"']+)?|(?:--workspace|-w|--prefix|-C|--loglevel|--color)(?:=|\s+)[^\s`"']+|--[\w-]+(?:=[^\s`"']+)?|-[A-Za-z]+)\s+)*([\w:-]+)|(test|start|stop|restart|t|tst))(?:(?:\s+(?:(?:--workspaces|-ws)(?:=[^\s`"']+)?|(?:--workspace|-w|--prefix|-C|--loglevel|--color)(?:=|\s+)[^\s`"']+|--[\w-]+(?:=[^\s`"']+)?|-[A-Za-z]+))*)\b/gu)) {
      const command = match[1] ?? ({ t: "test", tst: "test" }[match[2] ?? ""] ?? match[2]); const workspaceScopes = workspaceCommandSets(path, match[0]); const prefixScope = prefixCommandSet(path, match[0]); if (workspaceScopes && prefixScope) throw new Error(`${path}: npm prefix and workspace package contexts cannot be combined`); const scopes = workspaceScopes ?? (prefixScope ? [prefixScope] : [[manifestPath, knownCommands] as const]); const missing = scopes.find(([, available]) => !command || !available.has(command)); if (missing) throw new Error(`${path}: npm command is absent from ${missing[0]}: ${command ?? "unknown"}`);
    }
    for (const match of contents.matchAll(/(?:^|[\s`"'(])((?:(?:scripts|mcp)\/[A-Za-z0-9_./-]+\.(?:[cm]?[jt]sx?|mjs|sh)|\.\/openlup))\b/gmu)) {
      if (!paths.has(match[1].replace(/^\.\//u, ""))) throw new Error(`${path}: executable reference is absent from the public tree: ${match[1]}`);
    }
  }
}

function namedNpmCommand(command: string): string | null {
  return /^npm\s+run(?:\s+--[\w-]+(?:=[^\s]+)?)*\s+([\w:-]+)$/u.exec(command)?.[1] ?? null;
}

function assertPackageExecutionSurfaces(root: string, paths: Set<string>, allowed: Set<string>, declared: PublicPackageExecutionSurface[]): void {
  const manifests = [...paths].filter((path) => path === MANIFEST || path.endsWith("/package.json")).sort();
  if (JSON.stringify(manifests) !== JSON.stringify(declared.map(({ path }) => path))) throw new Error(`${PUBLICATION_CATALOG_PATH}: package manifest inventory differs from packageExecutionSurfaces`);
  for (const { path: manifestPath, digest: expectedDigest } of declared) {
    const manifest = JSON.parse(readFileSync(join(root, manifestPath), "utf8")) as { scripts?: Record<string, string>; bin?: string | Record<string, string> };
    if (packageExecutionDigest(manifest) !== expectedDigest) throw new Error(`${manifestPath}: scripts/bin execution surface differs from the public catalogue`);
    const base = manifestPath === MANIFEST ? "" : manifestPath.slice(0, -MANIFEST.length);
    const commands = [...Object.values(manifest.scripts ?? {}), ...(typeof manifest.bin === "string" ? [manifest.bin] : Object.values(manifest.bin ?? {}))];
    for (const command of commands) for (const match of command.matchAll(/(?:^|[\s"'])((?:\.\/)?[A-Za-z0-9_./[\]-]+\.(?:[cm]?[jt]sx?|mjs|sh))\b/gu)) {
      // A sibling package's tool (`../core/scripts/…`) resolves to its exact registered repository path;
      // a target outside the repository normalizes to `../…`, which no inventory path matches.
      const target = posix.normalize(`${base}${match[1].replace(/^\.\//u, "")}`);
      if (!paths.has(target)) throw new Error(`${manifestPath}: executable target is absent from the public tree: ${target}`);
      if (!allowed.has(target)) throw new Error(`${manifestPath}: executable target is not registered: ${target}`);
    }
  }
}

function assertMaterializedPublicationCatalogWithCache(
  root: string,
  catalogSource: string,
  observedPaths?: Iterable<string>,
  precomputed?: {
    inventory: Array<{ path: string; mode: string }>;
    effective: ReturnType<typeof effectivePublicCatalogPaths>;
    catalog: ReturnType<typeof parsePublicPublicationCatalog>;
  },
): void {
  const observed = observedPaths ? [...observedPaths] : trackedFiles(root);
  const observedSet = new Set(observed);
  const allowedEntrypoints = new Set<string>(PUBLIC_EXECUTION_ENTRYPOINTS);
  const scannedEntrypointLeaks = new Set<string>();
  let firstDocRefError: Error | undefined;
  for (const path of observed) {
    const bytes = readFileSync(join(root, path));
    const isBinary = bytes.includes(0);
    if (!isBinary) {
      const contents = bytes.toString("utf8");
      if (carriesPrivateOperationalCoordinate(contents, path)) {
        throw new Error(`${PUBLICATION_CATALOG_PATH}: ${path} carries unapproved adopter-owned materialized state`);
      }
      if (!firstDocRefError) {
        try {
          checkRepositoryDocReferencesText(path, contents, observedSet);
        } catch (error) {
          firstDocRefError = error as Error;
        }
      }
      if (!allowedEntrypoints.has(path) && isDirectExecutionEntrypoint(path, contents)) {
        scannedEntrypointLeaks.add(path);
      }
    } else if (!allowedEntrypoints.has(path) && ((bytes[0] === 0x23 && bytes[1] === 0x21) || /\.(?:[cm]?[jt]sx?|ba?sh)$/u.test(path))) {
      if (isDirectExecutionEntrypoint(path, bytes.toString("utf8"))) {
        scannedEntrypointLeaks.add(path);
      }
    }
  }
  if (firstDocRefError) throw firstDocRefError;
  const effective = precomputed?.effective ?? liveCatalogPaths(root, catalogSource, observed, precomputed?.inventory);
  const catalog = precomputed?.catalog ?? validatePublicPolicyState(
    root,
    readFileSync(join(root, PUBLIC_POLICY_REGISTRY_PATH), "utf8"),
    catalogSource,
    effective.map((row) => row.path),
  ).catalog;
  assertMaterializedOutputInventory(root, effective.map((row) => row.path), observed);
  const scripts = JSON.parse(readFileSync(join(root, MANIFEST), "utf8") as string) as { scripts?: Record<string, string> };
  const actualScripts = Object.entries(scripts.scripts ?? {}).sort(([left], [right]) => left.localeCompare(right));
  const catalogScripts = catalog.packageCommands.map(({ name, command }) => [name, command] as [string, string]).sort(([left], [right]) => left.localeCompare(right));
  if (JSON.stringify(actualScripts) !== JSON.stringify(catalogScripts)) throw new Error(`${PUBLICATION_CATALOG_PATH}: packageCommands differ from the materialized package.json scripts`);
  const commands = new Set(actualScripts.map(([name]) => name));
  const paths = new Set(effective.map((row) => row.path));
  assertMaterializedExecutionReferences(root, paths, commands);
  assertPackageExecutionSurfaces(root, paths, allowedEntrypoints, catalog.packageExecutionSurfaces);
  const leakedEntrypoints = [...paths].filter((path) => {
    if (allowedEntrypoints.has(path)) return false;
    if (observedSet.has(path)) return scannedEntrypointLeaks.has(path);
    return existsSync(join(root, path)) && isDirectExecutionEntrypoint(path, readFileSync(join(root, path), "utf8"));
  });
  if (leakedEntrypoints.length > 0) throw new Error(`${PUBLICATION_CATALOG_PATH}: unregistered direct execution entrypoint(s): ${leakedEntrypoints.join(", ")}`);
  for (const guard of catalog.guardViability) {
    if (guard.status === "withheld") {
      const leaked = guard.withheldPaths.filter((path) => paths.has(path));
      const commandsLeaked = guard.withheldCommands.filter((command) => commands.has(command));
      if (leaked.length > 0 || commandsLeaked.length > 0) {
        throw new Error(`${PUBLICATION_CATALOG_PATH}: withheld guard ${guard.id} leaked ${[...leaked, ...commandsLeaked].join(", ")}`);
      }
      continue;
    }
    const named = namedNpmCommand(guard.command);
    const required = [guard.path, ...guard.publicInputs, ...guard.publicDocs, guard.publicCiEntrypoint, guard.seededFalsifier];
    if (required.some((path) => !paths.has(path)) || (named !== null && !commands.has(named))) {
      throw new Error(`${PUBLICATION_CATALOG_PATH}: published guard ${guard.id} is not viable in the materialized catalogue`);
    }
  }
}

export function assertMaterializedPublicationCatalog(root: string, catalogSource: string, observedPaths?: Iterable<string>): void {
  assertMaterializedPublicationCatalogWithCache(root, catalogSource, observedPaths);
}

/** `linkInventory`: the paths local Markdown links may target; by default the authored rows, else the effective catalogue with pattern-admitted pages. */
export function validatePublicPolicyState(root: string, policySource: string, catalogSource: string, linkInventory?: readonly string[]) {
  const policy = parsePublicPolicyRegistry(policySource);
  const catalog = parsePublicPublicationCatalog(catalogSource);
  const catalogPaths = new Set(catalog.publicPaths.map((row) => row.path));
  for (const path of policy.activePaths) {
    if (!catalogPaths.has(path)) throw new Error(`${PUBLICATION_CATALOG_PATH}: public policy path missing from public catalogue: ${path}`);
    if (!existsSync(join(root, path))) throw new Error(`${PUBLIC_POLICY_REGISTRY_PATH}: registered public path does not exist: ${path}`);
    const contents = readFileSync(join(root, path), "utf8");
    if (carriesPrivateOperationalCoordinate(contents, path) || /source-sync|public\/private gate/iu.test(contents)) {
      throw new Error(`${PUBLIC_POLICY_REGISTRY_PATH}: ${path} contains a prohibited private coordinate, source-sync flow, or public/private gate owner`);
    }
  }
  for (const guard of catalog.guardViability) {
    if (guard.status !== "published") continue;
    for (const path of [guard.path, ...guard.publicInputs, ...guard.publicDocs, guard.publicCiEntrypoint, guard.seededFalsifier]) {
      if (!existsSync(join(root, path))) throw new Error(`${PUBLICATION_CATALOG_PATH}: published guard ${guard.id} names missing public path ${path}`);
    }
  }
  assertMaterializedMarkdownLinks(root, linkInventory ?? catalog.publicPaths.map((row) => row.path));
  return { policy, catalog };
}

/**
 * The compiler stage, in place. The asset and SQL stages are switched off rather than faked: both
 * measure edges that leave the published set, and in a tree that IS the published set there is no
 * such edge to find. Reporting them as zero against an enabled pin would read as debt paid.
 */
export async function typecheckVerdict(root: string, contractSource: string, log: (line: string) => void): Promise<boolean> {
  const typecheck = readPublicTypecheckCompatibility(contractSource).typecheck;
  const projects = typecheck.projects;
  const pin = typecheck.signedPreviewDebt;
  const { positioned, unpositioned } = await runPublicTypecheckProjects(root, projects);
  // A project that could not start reports errors with no file position; treating that as "no
  // diagnostics" is how this check would go green while compiling nothing.
  if (unpositioned.length > 0) throw new Error(`a project reported an error with no file position, so nothing was measured:\n  ${unpositioned.join("\n  ")}`);
  const measured = summarizePublicDiagnostics(positioned);
  log(`- projects: ${projects.join(", ")}`);
  log(`- unresolved edges: ${measured.pairs.length} pair(s), ${measured.importers} importer(s), ${measured.targets} target(s) against a pin of ${pin.unresolvedEdges.pairs}`);
  log(`- consumer-side errors in files with no unresolved edge: ${measured.cascades} against ceiling ${pin.inferenceCascades.diagnostics}`);
  const verdict = comparePublicTypecheck(measured, pin);
  for (const line of verdict.lines) log(line);
  return verdict.ok;
}

function statInventoryPaths(root: string, paths: readonly string[]): Array<{ path: string; mode: string }> {
  return paths.map((path) => {
    const stat = lstatSync(join(root, path));
    return { path, mode: stat.isFile() ? (stat.mode & 0o111 ? "100755" : "100644") : "unsupported" };
  });
}

export function liveSourceInventory(root: string, precomputedTracked?: readonly string[]): Array<{ path: string; mode: string }> {
  const uniqueSorted = [...new Set(precomputedTracked ?? trackedFiles(root))].sort();
  return statInventoryPaths(root, uniqueSorted);
}

function liveCatalogPaths(
  root: string,
  source: string,
  paths: readonly string[],
  precomputedInventory?: Array<{ path: string; mode: string }>,
) {
  return effectivePublicCatalogPaths(source, precomputedInventory ?? statInventoryPaths(root, paths), (path) => readFileSync(join(root, path)));
}

export function reportSourceReleaseSnapshot(
  root: string,
  log: (line: string) => void,
  precomputedInventory?: Array<{ path: string; mode: string }>,
): void {
  const current = readFileSync(join(root, SOURCE_RELEASE_CONTRACT_PATH), "utf8");
  validateSourceReleaseContract(current);
  const derived = deriveSourceReleaseContract((path) => existsSync(join(root, path)) ? readFileSync(join(root, path)) : undefined, precomputedInventory ?? liveSourceInventory(root));
  log(`- computed bindings ok; committed snapshot ${derived.contents === current ? "fresh" : "stale (refreshed at release prep)"}`);
}

function evaluateSharedTreeChecks(root: string, log: (line: string) => void) {
  const catalogSource = readFileSync(join(root, PUBLICATION_CATALOG_PATH), "utf8");
  const tracked = trackedFiles(root);
  const inventory = liveSourceInventory(root, tracked);
  const effective = liveCatalogPaths(root, catalogSource, tracked, inventory);
  const state = validatePublicPolicyState(root, readFileSync(join(root, PUBLIC_POLICY_REGISTRY_PATH), "utf8"), catalogSource, effective.map((row) => row.path));
  assertMaterializedPublicationCatalogWithCache(root, catalogSource, tracked, { inventory, effective, catalog: state.catalog });
  reportSourceReleaseSnapshot(root, log, inventory);
  return { tracked, state };
}

function evaluateInventoryChecks(root: string, tracked: readonly string[], log: (line: string) => void): boolean {
  const digest = (contents: string | Buffer) => `sha256-${createHash("sha256").update(contents).digest("hex")}`;
  const failures: string[] = [];
  failures.push(...runPlatformMigrationManifestCheck(root));
  const manifest = readFileSync(join(root, MANIFEST), "utf8");
  if (Object.values((JSON.parse(manifest) as { imports?: Record<string, unknown> }).imports ?? {}).some((target) => typeof target !== "string")) failures.push(`${MANIFEST} retains an unresolved conditional seam`);
  log(`- tracked public paths: ${tracked.length}`);
  log(`- ${MANIFEST}: ${digest(manifest)}`);
  for (const failure of failures) log(failure);
  return failures.length === 0;
}

export function publicInventoryVerdict(root: string, log: (line: string) => void): boolean {
  const { tracked } = evaluateSharedTreeChecks(root, log);
  return evaluateInventoryChecks(root, tracked, log);
}

/**
 * Public-only policy proof.  Do not move either private catalogue constant into this function:
 * an exported checkout may delete all private programme/readiness inputs and still execute this
 * mode using only the two public authorities and files named by them.
 */
export function policyVerdict(root: string, log: (line: string) => void): boolean {
  const { tracked, state } = evaluateSharedTreeChecks(root, log);
  assertAgentGuidancePlacement(root, tracked);
  assertNoAbsoluteFilesystemPaths(root, tracked);
  assertChangelogFragmentsPackagedContent(root, tracked);
  log(`- public policy paths: ${state.policy.activePaths.length}`);
  log(`- public policy contracts: ${state.policy.contracts.length}`);
  log(`- guard viability entries: ${state.catalog.guardViability.length}`);
  return true;
}

export function selfCheckVerdict(root: string, log: (line: string) => void): boolean {
  const { tracked, state } = evaluateSharedTreeChecks(root, log);
  assertAgentGuidancePlacement(root, tracked);
  assertNoAbsoluteFilesystemPaths(root, tracked);
  assertChangelogFragmentsPackagedContent(root, tracked);
  log(`- public policy paths: ${state.policy.activePaths.length}`);
  log(`- public policy contracts: ${state.policy.contracts.length}`);
  log(`- guard viability entries: ${state.catalog.guardViability.length}`);
  return evaluateInventoryChecks(root, tracked, log);
}

async function main(root: string, argv: string[]): Promise<number> {
  if (argv.length === 1 && argv[0] === "--sync-catalog") {
    const added = syncPublicOutputCatalog(root);
    process.stdout.write(`synced ${added.length} public-output path(s)\n`);
    return 0;
  }
  const modes = ["--typecheck", "--inventory", "--policy", "--self-check"].filter((mode) => argv.includes(mode));
  if (modes.length !== 1) {
    process.stderr.write("usage: oss-published-tree-check.ts --typecheck | --inventory | --policy | --self-check\n  run inside a checkout of the published tree\n");
    return 2;
  }
  const log = (line: string) => process.stdout.write(`${line}\n`);
  const documentationArgs = argv.filter((arg) => arg.startsWith("--docs-"));
  if (documentationArgs.length > 0 && modes[0] !== "--policy" && modes[0] !== "--self-check") throw new Error("documentation options require --policy or --self-check");
  if (modes[0] === "--policy") return documentationPolicyCommand(root, argv, log);
  if (modes[0] === "--self-check") return selfCheckCommand(root, argv, log);
  const ok = modes[0] === "--typecheck"
    ? await typecheckVerdict(root, readFileSync(join(root, SOURCE_RELEASE_CONTRACT_PATH), "utf8"), log)
    : publicInventoryVerdict(root, log);
  log(ok
    ? `${modes[0] === "--typecheck" ? "the tree compiles to its signed debt" : "the tree is the inventory the manifest describes"}.`
    : `${modes[0] === "--typecheck" ? "the tree does not compile to its signed debt" : "the tree is not the inventory the manifest describes"}.`);
  return ok ? 0 : 1;
}

function parseDocumentationOptions(argv: string[], flags: ReadonlySet<string>): Map<string, string> {
  const valued = new Set(["--docs-base"]);
  const options = new Map<string, string>();
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index]!;
    if ((!valued.has(arg) && !flags.has(arg)) || options.has(arg)) throw new Error(`unknown or repeated documentation option ${arg}`);
    const value = valued.has(arg) ? argv[++index] : "true";
    if (!value || value.startsWith("--")) throw new Error(`missing value for ${arg}`);
    options.set(arg, value);
  }
  return options;
}

function assertDocumentationAndMigrations(root: string, options: ReadonlyMap<string, string>, log: (line: string) => void, runVerdict: () => boolean): boolean {
  let state = readDocumentationState(root);
  const agentGuide = renderAgentGuide();
  if (options.has("--docs-update")) {
    writeFileSync(join(root, AGENT_GUIDE_PATH), agentGuide);
    writeFileSync(join(root, SOURCE_MAP_PATH), renderDocumentationSourceMap(state));
    state = readDocumentationState(root);
  }
  if (!existsSync(join(root, SOURCE_MAP_PATH)) || readFileSync(join(root, SOURCE_MAP_PATH), "utf8") !== renderDocumentationSourceMap(state)) throw new Error("documentation source map is stale; run --policy --docs-update");
  if (!existsSync(join(root, AGENT_GUIDE_PATH)) || readFileSync(join(root, AGENT_GUIDE_PATH), "utf8") !== agentGuide)
    throw new Error(`${AGENT_GUIDE_PATH} differs from its generated form; run --policy --docs-update to restore the pointer page`);
  const endpointPath = join(root, HTTP_ENDPOINTS_PATH);
  if (existsSync(endpointPath)) {
    const catalogue = renderHttpEndpointCatalogue(root);
    if (options.has("--docs-update")) writeFileSync(endpointPath, catalogue);
    else if (readFileSync(endpointPath, "utf8") !== catalogue)
      throw new Error("HTTP endpoint catalogue is stale; run --policy --docs-update");
  }
  assertDocumentationNavigation(state);
  const ok = runVerdict();
  const carriers = checkStarterCarriers(root);
  if (carriers.length) log(`- starter carriers admitted: ${carriers.join(", ")}`);
  const base = resolveDocumentationBase(root, { base: options.get("--docs-base") });
  log(`- documentation comparison: ${base.base} (${base.provenance})`);
  if (existsSync(join(root, PACKAGES_CONFIG_PATH))) {
    const audit = assertSimulatedUpgradePage(root, { trackedPaths: trackedFiles(root) });
    if (audit) {
      const from = audit.since.slice("openlup-core-v".length);
      if (countedSet(from) && audit.prepared) {
        const { to } = upgradeAllowance(root, from, audit.version, true);
        log("- upgrade forecast: " + JSON.stringify(forecastUpgrade(root, audit.version, audit.text, to)));
      }
      const kind = audit.prepared ? "prepared" : "simulated";
      log(`- ${kind} upgrade page: ${audit.path} (${audit.bytes}/${audit.maxBytes} bytes since ${audit.since})`);
    }
    reportPreparedRequiredStarter(root, log);
  }
  assertComparisonBase(root, base, log);
  return ok;
}

/**
 * Between the preparation merge and the tag, reports the required-starter lines the release preflight would
 * refuse at the prepared version. It never refuses: a change in that window may document a starter file
 * that only the next minor ships, which the ordinary rule then requires.
 */
export function reportPreparedRequiredStarter(root: string, log: (line: string) => void): void {
  const prepared = preparedCoreVersion(root);
  if (!prepared) return;
  const violations = requiredStarterReleaseViolations(root, prepared);
  log(`- required-starter lines against prepared ${prepared}: ${violations.length} would refuse at release`);
  for (const violation of violations) log(`  ${violation}`);
}

/**
 * Runs the base comparisons. The append-only carrier guard runs for every provenance, a push against
 * its pre-push commit included; an unreadable base refuses inside the guard.
 */
export function assertComparisonBase(root: string, base: DocumentationBase, log: (line: string) => void): void {
  const head = documentationGit(root, ["rev-parse", "HEAD"]).toString("utf8").trim();
  // The carrier guard runs first and unconditionally, so no base, HEAD itself included, returns before it.
  for (const observation of assertStarterCarriersAppendOnly(root, base.base, head)) log(`- starter carrier ${observation}`);
  log(`- append-only starter carriers: ${base.base}..${head}`);
  if (base.provenance !== "pull-request" && base.provenance !== "merge-group" && head === base.base) return;
  if (base.provenance !== "push") {
    for (const observation of assertAppendOnlyMigrationHistory(root, base.base, head)) log(`- migration slot observation: ${observation}`);
    log(`- append-only migration history: ${base.base}..${head}`);
    assertMigrationBlocks(root, base.base, head);
    log(`- package API changes carry Migration blocks: ${base.base}..${head}`);
  }
}

export function documentationPolicyCommand(root: string, argv: string[], log: (line: string) => void): number {
  const options = parseDocumentationOptions(argv, new Set(["--policy", "--docs-update"]));
  const violations: string[] = [];
  assertAgentsFileSize(root, "AGENTS.md", violations);
  if (violations.length) throw new Error(violations.join("\n"));
  assertDocumentationAndMigrations(root, options, log, () => policyVerdict(root, log));
  log("the tree satisfies its public policy catalogue and documentation navigation checks.");
  return 0;
}

export function selfCheckCommand(root: string, argv: string[], log: (line: string) => void): number {
  const options = parseDocumentationOptions(argv, new Set(["--self-check"]));
  const ok = assertDocumentationAndMigrations(root, options, log, () => selfCheckVerdict(root, log));
  log(ok
    ? "the tree satisfies its public policy catalogue, documentation navigation, and inventory checks."
    : "the tree is not the inventory the manifest describes.");
  return ok ? 0 : 1;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  main(process.cwd(), process.argv.slice(2))
    .then((code) => process.exit(code))
    .catch((error) => { process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`); process.exit(1); });
}
