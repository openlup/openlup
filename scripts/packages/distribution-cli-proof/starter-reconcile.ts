/** Starter file migration, conflict-reconciliation, and refusal helpers. */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import type TypeScript from "typescript";
import type { AppUpgradePlan, AppVerificationFinding } from "@openlup/platform/lifecycle";
import { resolveNpmCli } from "../../local-toolchain.mjs";
import { isolatedConsumerEnv } from "../pack-manifest-input.ts";
import { starterUpgradeSnapshot } from "../starter-snapshot.ts";

// CLI refusal reports can omit the command-specific payload. The assertions
// below still require the fields that each exercised command must produce.
export type CliReport = {
  formatVersion: number;
  exitCode: number;
  state: string;
  // The wire includes CLI-originated failures as well as readiness findings.
  findings?: readonly (Pick<AppVerificationFinding, "observed" | "cause" | "fix" | "recheck" | "evidence"> & { code: string })[];
  files?: readonly (AppUpgradePlan["files"][number] & { ownership: string })[];
  ownership?: { unlisted: string };
  applied?: readonly string[];
  plan?: Omit<AppUpgradePlan, "conflicts">;
  conflicts?: AppUpgradePlan["conflicts"];
};

/** Optional rule templates are offered by extraction. An upgrade preserves the existing draft validator. */
export const starterOptionalCatalogueFiles: ReadonlySet<string> = new Set([
  "owned/catalogue-rules.cjs", "owned/catalogue-rules.test.cjs",
]);

export const starterPaymentRail = "owned/payment-rail.ts";
export const starterPaymentElement = "shared/payment-element.ts";

/** Optional application-owned composition templates introduced after 1.1.0; existing upgraded stores keep their current wiring. */
export const starterOptionalOwnedFiles: ReadonlySet<string> = new Set([
  ...starterOptionalCatalogueFiles,
  starterPaymentRail,
  "owned/payment-rail.test.ts",
  "owned/email-transport.ts",
  "owned/email-transport.test.ts",
  "owned/fulfillment-adapter.ts",
  "owned/fulfillment-adapter.test.ts",
  "owned/invoice-provider.ts",
  "owned/invoice-provider.test.ts",
  "owned/tax-adapter.ts",
  "owned/tax-adapter.test.ts",
  // The storefront proof file: an upgraded store without it is proven with the kit's shipped values.
  "owned/storefront-proof.json",
  // Upgrades must never adopt demo prices as store expectations. Full checkout proof requires an explicit file.
  "owned/commerce-expectations.json",
  "owned/host-policy.json",
  "owned/host-mount.ts",
  "owned/operation-types.ts",
  // Optional read-only MCP client configuration; CLI operation does not require it.
  ".mcp.json",
]);

/** The new `owned/store.config.ts`, `owned/market.config.ts` and `owned/copy.ts` import these files, so they move with them. */
export const starterBriefFiles = ["owned/brief.ts", "owned/brief-store.ts", "public/media/product.svg"];

export const starterSettingsHost = "owned/settings-host.ts";
export const starterStoreConfig = "owned/store.config.ts";

// The 1.4.0, 1.5.0 and 1.5.1 published hosts and both targets share this
// skeleton once the two pause schema initializers and literal contents are masked.
const carePauseHostSkeleton = "02507e768c9d07d0d1a583e4aee710090e53eb345d8989982d267ab266c73c7f";

// SHA-256 of the LF initializer bytes. The published identities are shared
// by the 1.4.0, 1.5.0 and 1.5.1 starters.
const carePauseSchemas = [
  {
    name: "renewal.subscriptionCare.pausePresets",
    published: "008f95718cbe6ba6bbae9caa47e8a1145922bde6311f0866433c5e84ac6eba34",
    managed: "ac726f8038be0ecedefd3a75c4acb43977eabfaccf22faa8f6208873e669a807",
    native: "27004cdd29ffde02536feb69b1159cb65ce3d659f24521bca4e4b9969056135a",
  },
  {
    name: "renewal.subscriptionCare.retention",
    published: "e282578d08418222199a1dd7badd1481b6e019bc6dfdd76a894997ca035d6d74",
    // Managed and native share this initializer.
    managed: "457e305d5af6e7225e6939ea29314b4b400bd211a9d0cd08f362adae605bf9c8",
    native: undefined,
  },
] as const;

// Pinned 1.6.0 native pause schema initializers so upgrading starters from 1.4.x/1.5.x
// stay decoupled from post-1.6.0 additions inside owned/settings-host.ts.
const pinnedNativePauseSchemas: readonly [{ digest: string; text: string }, { digest: string; text: string }] = [
  {
    digest: carePauseSchemas[0].native,
    text: `z.looseObject({
          allowed: z.array(z.enum(['2_weeks', '1_month', '2_months', 'indefinite'])).min(1).max(4),
          default: z.enum(['2_weeks', '1_month', '2_months', 'indefinite']),
        }).describe(
          "assertSubscriptionCare requires nonempty, distinct choices from 2_weeks, 1_month, 2_months and indefinite, including the default. The native save-offer acceptor retains its three supported presets. assertRetention requires any configured retention preset to be allowed.",
        )`,
  },
  {
    digest: carePauseSchemas[1].managed,
    text: `z.strictObject({
          reasons: z.array(z.string().regex(/^[a-z][a-z0-9_]{0,119}$/)).min(1),
          offerPresentation: z.enum(['ask_permission_first', 'off']),
          offerByReason: z.record(z.string().regex(/^[a-z][a-z0-9_]{0,119}$/), z.enum(['skip', 'reschedule', 'pause'])),
          defaultOffer: z.enum(['skip', 'reschedule', 'pause']),
          pausePreset: z.enum(['2_weeks', '1_month', '2_months', 'indefinite']).optional(),
          rescheduleOfferDays: z.number().int().min(1).max(2147483647),
        }).describe(
          "assertSubscriptionCare checks nonempty snake_case retention reasons and rescheduleOfferDays from 1 through 2147483647. assertRetention requires every offerByReason key to appear in reasons and any pausePreset to be allowed by renewal.subscriptionCare.pausePresets.",
        )`,
  },
];

function hasSyntaxError(ts: typeof TypeScript, node: TypeScript.Node): boolean {
  return Boolean(node.flags & ts.NodeFlags.ThisNodeHasError) || ts.forEachChild(node, child => hasSyntaxError(ts, child) || undefined) === true;
}

function pauseSettingsRegistry(ts: typeof TypeScript, source: TypeScript.SourceFile): TypeScript.ObjectLiteralExpression | undefined {
  const bindings = source.statements.filter(ts.isFunctionDeclaration)
    .filter(statement => statement.name?.text === "createSettingsBindings");
  if (bindings.length > 1 || hasSyntaxError(ts, source)) return undefined;
  const statements = bindings[0]?.body?.statements ?? source.statements;
  const entries = statements.filter(ts.isVariableStatement)
    .flatMap(statement => [...statement.declarationList.declarations])
    .filter(({ name }) => ts.isIdentifier(name) && name.text === "entries");
  const registry = entries[0]?.initializer;
  return entries.length === 1 && registry && ts.isObjectLiteralExpression(registry) ? registry : undefined;
}

function propertyName(ts: typeof TypeScript, name: TypeScript.PropertyName): string | undefined {
  if (ts.isComputedPropertyName(name)) {
    return ts.isStringLiteralLike(name.expression) ? name.expression.text : undefined;
  }
  return ts.isIdentifier(name) || ts.isStringLiteralLike(name) || ts.isNumericLiteral(name) ? name.text : undefined;
}

function uniquePropertyValue(ts: typeof TypeScript, object: TypeScript.Expression | undefined, key: string): TypeScript.Expression | undefined {
  if (!object || !ts.isObjectLiteralExpression(object)) return undefined;
  const names = new Set<string>();
  let value: TypeScript.Expression | undefined;
  for (const property of object.properties) {
    const name = property.name && propertyName(ts, property.name);
    // Spreads, dynamic names and duplicate names can shadow a registry entry.
    if (name === undefined || names.has(name)) return undefined;
    names.add(name);
    if (name !== key) continue;
    if (!ts.isPropertyAssignment(property)) return undefined;
    value = property.initializer;
  }
  return value;
}

function pauseSchemaInitializer(ts: typeof TypeScript, registry: TypeScript.ObjectLiteralExpression, key: string): TypeScript.Expression | undefined {
  const entry = uniquePropertyValue(ts, registry, key);
  return uniquePropertyValue(ts, uniquePropertyValue(ts, entry, "descriptor"), "schema");
}

function pauseSchemaHash(schema: string): string | undefined {
  const lf = schema.replaceAll("\r\n", "\n");
  if (schema !== lf && schema !== lf.replaceAll("\n", "\r\n")) return undefined;
  return createHash("sha256").update(lf).digest("hex");
}

type HostSkeleton = string | readonly HostSkeleton[];

function settingsHostSkeleton(ts: typeof TypeScript, source: TypeScript.SourceFile, schemas: ReadonlySet<TypeScript.Node>): string {
  function tokens(node: TypeScript.Node): HostSkeleton {
    if (schemas.has(node)) return ["pause schema"];
    const kind = ts.SyntaxKind[node.kind]!;
    const children = node.getChildren(source).filter(child => !ts.isJSDoc(child));
    // Keep the AST nesting, since whitespace can affect statement boundaries.
    if (children.length) return [kind, ...children.map(tokens)];
    switch (node.kind) {
      case ts.SyntaxKind.StringLiteral:
        return [kind, node.getText(source).charAt(0)];
      case ts.SyntaxKind.NoSubstitutionTemplateLiteral:
      case ts.SyntaxKind.TemplateHead:
      case ts.SyntaxKind.TemplateMiddle:
      case ts.SyntaxKind.TemplateTail:
        return [kind];
      default:
        return [kind, node.getText(source)];
    }
  }
  const skeleton = [ts.getShebang(source.text) ?? "", tokens(source)];
  return createHash("sha256").update(JSON.stringify(skeleton)).digest("hex");
}

type PauseSchema = { start: number; end: number; text: string; digest: string | undefined };

function pinnedPauseSchemas(ts: typeof TypeScript, text: string): PauseSchema[] | undefined {
  try {
    const source = ts.createSourceFile(starterSettingsHost, text, ts.ScriptTarget.Latest);
    const registry = pauseSettingsRegistry(ts, source);
    if (!registry) return undefined;
    const initializers = new Set<TypeScript.Node>();
    const schemas: PauseSchema[] = [];
    for (const { name } of carePauseSchemas) {
      const initializer = pauseSchemaInitializer(ts, registry, name);
      if (!initializer) return undefined;
      initializers.add(initializer);
      const start = initializer.getStart(source);
      const end = initializer.getEnd();
      const schema = text.slice(start, end);
      schemas.push({ start, end, text: schema, digest: pauseSchemaHash(schema) });
    }
    return settingsHostSkeleton(ts, source, initializers) === carePauseHostSkeleton ? schemas : undefined;
  } catch (error) {
    // The compiler can run out of stack while parsing a deeply nested input.
    if (error instanceof RangeError) return undefined;
    throw error;
  }
}

function matchesPauseSchemas(schemas: readonly PauseSchema[], identity: "published" | "managed" | "native"): boolean {
  return carePauseSchemas.every((setting, index) => schemas[index]!.digest === (setting[identity] ?? setting.managed));
}

export function managedPauseSettingsTarget(previous: string, candidate?: string, targetApp?: string): string | undefined {
  // Published-set qualification installs the starter's compiler without a root npm ci.
  const compilerFrom = targetApp && existsSync(join(targetApp, "node_modules/typescript/package.json"))
    ? resolve(targetApp, "package.json") : import.meta.url;
  const ts: typeof TypeScript = createRequire(compilerFrom)("typescript");
  const installed = pinnedPauseSchemas(ts, previous);
  if (!installed || (!matchesPauseSchemas(installed, "published") && !matchesPauseSchemas(installed, "managed"))) return undefined;
  let target: readonly { digest: string | undefined; text: string }[];
  if (candidate === undefined) {
    target = pinnedNativePauseSchemas;
  } else {
    const parsed = pinnedPauseSchemas(ts, candidate);
    if (!parsed || (!matchesPauseSchemas(parsed, "managed") && !matchesPauseSchemas(parsed, "native"))) return undefined;
    target = parsed;
  }
  const replacements = installed.flatMap((schema, index) => {
    const next = target[index]!;
    if (schema.digest === next.digest) return [];
    const eol = schema.text.includes("\r\n") ? "\r\n" : "\n";
    return [{ start: schema.start, end: schema.end, text: next.text.replaceAll("\r\n", "\n").replaceAll("\n", eol) }];
  });
  let reconciled = previous;
  for (const { start, end, text } of replacements.sort((a, b) => b.start - a.start)) {
    reconciled = reconciled.slice(0, start) + text + reconciled.slice(end);
  }
  return reconciled === previous ? undefined : reconciled;
}

const legacyStarterPhysical = /\{ netWeightG: (\d+), unitGtin: '([0-9]+)', issuer: '([^'\r\n]+)' \}/gu;
const settingsHeading = "\n## Change a business setting\n";
export const starterAgentGuide = "AGENTS.md";

/** Adds the brief files that a store does not have yet. */
export function addStarterBriefFiles(app: string, target: string): void {
  for (const file of starterBriefFiles)
    if (existsSync(join(target, file)) && !existsSync(join(app, file))) writeFileSync(join(app, file), readFileSync(join(target, file)));
}

export function migrateStarterPhysical(app: string, target: string, pristine: boolean): Buffer {
  const path = join(app, starterStoreConfig);
  const previous = readFileSync(path, "utf8");
  const next = pristine ? readFileSync(join(target, starterStoreConfig), "utf8") : previous.replaceAll(legacyStarterPhysical,
    (_, grams, gtin, issuer) => `{ netContent: { dimension: 'mass', unit: 'openlup:g', unscaled: '${grams}', scale: 0 }, primaryUnitIdentifier: { scheme: 'gs1:gtin', issuer: '${issuer}', value: '${gtin}' } }`);
  assert(next !== previous && !/\bnetWeightG:/u.test(next), "starter_physical_upgrade_manual_reconciliation_required");
  const bytes = Buffer.from(next);
  if (pristine) addStarterBriefFiles(app, target);
  writeFileSync(path, bytes);
  return bytes;
}

export function includeSettingsHost(app: string, target: string, to: ReturnType<typeof starterUpgradeSnapshot>): void {
  if (!existsSync(join(target, starterSettingsHost))) return;
  if (existsSync(join(app, starterSettingsHost))) delete to.files[starterSettingsHost];
  else to.files[starterSettingsHost] = readFileSync(join(target, starterSettingsHost), "utf8");
}

/** The documented move of a store that the local installer created. */
export function nameStarterMode(config: string): string {
  return config.includes(", demoOnly: true }")
    ? config.replaceAll(", demoOnly: true }", " }").replaceAll(/^( *)(id: '[a-z0-9-]+',)$/gmu, "$1$2\n$1mode: 'demo',") : config;
}

/** Packaged pristine-file migrations, before the proof adds its owned customizations. */
export function migrateStarterOwned(app: string, target: string, from: ReturnType<typeof starterUpgradeSnapshot>, to: ReturnType<typeof starterUpgradeSnapshot>,
  pristine = false, stageOwned?: (path: string, content: string, previous?: string) => void): void {
  // The explicit CLI fixtures can still build historical snapshot inputs.
  const stage = stageOwned ?? ((path, content, previous) => {
    if (previous !== undefined) from.files[path] = previous;
    to.files[path] = content;
  });
  if (!Object.hasOwn(from.files, starterPaymentElement) && Object.hasOwn(to.files, starterPaymentElement)) {
    // The rail stays optional: replace only a pristine copy and never create a missing one.
    // The caller must establish that the existing rail is pristine before passing true.
    const previous = join(app, starterPaymentRail);
    if (pristine && existsSync(previous))
      stage(starterPaymentRail, readFileSync(join(target, starterPaymentRail), "utf8"), readFileSync(previous, "utf8"));
  }
  if (from.version === "1.3.0" && to.version !== from.version && existsSync(join(target, starterSettingsHost))) {
    const previous = readFileSync(join(app, starterAgentGuide), "utf8");
    const candidate = readFileSync(join(target, starterAgentGuide), "utf8");
    if (previous !== candidate) stage(starterAgentGuide, candidate, previous);
  }
  const catalogue = "owned/catalogue.ts";
  // The size axis is optional. Only the pristine proof opts into the new declaration.
  if (pristine && from.version === "1.16.0" && to.version !== from.version
    && existsSync(join(app, catalogue)) && existsSync(join(target, catalogue))) {
    const previous = readFileSync(join(app, catalogue), "utf8");
    const next = readFileSync(join(target, catalogue), "utf8");
    if (previous !== next) stage(catalogue, next, previous);
  }
  // The factor migration starts after 1.2.0. Synthetic starters can omit the catalogue.
  if (["1.1.0", "1.2.0"].includes(from.version) && !["1.0.0", "1.1.0", "1.2.0"].includes(to.version)
    && existsSync(join(target, catalogue))) {
    writeFileSync(join(app, catalogue), readFileSync(join(target, catalogue)));
  }
  // The next set is not numbered yet. Its managed locale contract identifies
  // this migration without applying it to a released 1.1.0 or synthetic starter.
  if (from.version === "1.1.0" && to.version !== from.version && Object.hasOwn(to.files, "shared/locales.ts")) {
    const created = "owned/market.config.ts";
    assert(!Object.hasOwn(from.files, created) && !Object.hasOwn(to.files, created), "migration_owned_snapshot_overlap");
    stage(created, readFileSync(join(target, created), "utf8"));
    // The exact store.config.ts replacement includes the checkout recovery reminder schedule.
    for (const path of ["AGENTS.md", "owned/renewal.config.ts", "owned/store.config.ts", "owned/acquisition-policy.ts",
      "owned/acquisition-addresses.ts",
      "owned/copy.ts", "owned/fragments.ts", "owned/editor-copy.ts", "owned/quote-copy.ts", "owned/quote-shipping.ts", "owned/renewal-copy.ts", "owned/demo-seed.ts", ...starterBriefFiles]) {
      writeFileSync(join(app, path), readFileSync(join(target, path)));
    }
    // Check the extraction inventory independently of the replacement list.
    const ownership = JSON.parse(readFileSync(join(target, "ownership.json"), "utf8"));
    for (const path of ownership.owned) {
      if (path === created || path === starterSettingsHost || path === "package.json") continue; // The CLI creates required files from the target snapshot.
      if (starterOptionalOwnedFiles.has(path) && !existsSync(join(app, path))) continue;
      assert(readFileSync(join(app, path)).equals(readFileSync(join(target, path))), `starter owned migration did not match target: ${path}`);
    }
  }
  if (existsSync(join(target, starterSettingsHost))) {
    const path = join(app, "AGENTS.md");
    const previous = readFileSync(path, "utf8");
    const candidate = readFileSync(join(target, "AGENTS.md"), "utf8");
    const start = candidate.indexOf(settingsHeading);
    assert(start >= 0, "starter settings guidance missing from target");
    if (!previous.includes(settingsHeading)) {
      const end = candidate.indexOf("\n## ", start + settingsHeading.length);
      writeFileSync(path, previous + (previous.endsWith("\n") ? "" : "\n") + candidate.slice(start, end < 0 ? undefined : end));
    }
    if (!stageOwned) includeSettingsHost(app, target, to);
    else if (!existsSync(join(app, starterSettingsHost)))
      stageOwned(starterSettingsHost, readFileSync(join(target, starterSettingsHost), "utf8"));
  }
  // The mode is optional for an earlier store. Only the pristine proof, whose database comes from the installer, opts in.
  const config = join(app, starterStoreConfig);
  if (pristine && to.version !== from.version && existsSync(config) && existsSync(join(target, starterStoreConfig))
    && /^\s*mode: 'demo',$/mu.test(readFileSync(join(target, starterStoreConfig), "utf8"))) {
    const previous = readFileSync(config, "utf8"), next = nameStarterMode(previous);
    if (previous !== next) stage(starterStoreConfig, next, previous);
  }
  if (to.version === "1.1.0" && ["0.43.0", "1.0.0"].includes(from.version))
    writeFileSync(join(app, "owned/renewal.config.ts"), readFileSync(join(target, "owned/renewal.config.ts")));
  if (from.version !== "0.43.0" || !["1.0.0", "1.1.0"].includes(to.version)) return;
  for (const path of ["owned/quote-shipping.ts", "owned/renewal-policy.ts", "owned/catalogue.json"]) {
    assert(!Object.hasOwn(from.files, path) && !Object.hasOwn(to.files, path), "migration_owned_snapshot_overlap");
    stage(path, readFileSync(join(target, path), "utf8"));
  }
  for (const path of ["owned/store.config.ts", "owned/quote-copy.ts", "owned/subscription-editing.ts", "owned/catalogue.ts"]) {
    writeFileSync(join(app, path), readFileSync(join(target, path)));
  }
}

export function assertUpgradeConflict(report: Pick<CliReport, "state" | "applied" | "conflicts">, path: string): void {
  assert.equal(report.state, "refused"); assert.deepEqual(report.applied, []);
  assert.deepEqual(report.conflicts?.map(({ path, reason }) => ({ path, reason })),
    [{ path, reason: "current bytes match neither predecessor nor candidate" }]);
}

export function reconcileStarterAgentGuide(app: string, target: string) {
  const path = join(app, starterAgentGuide);
  const addition = "\nRecord local acceptance results in the test log.\n";
  const bytes = Buffer.from(target + addition);
  writeFileSync(path, bytes);
  return { path: starterAgentGuide, bytes };
}

function sortedOpenlupDependencies(manifest: string): [string, unknown][] {
  const dependencies = JSON.parse(manifest).dependencies ?? {};
  return Object.entries(dependencies)
    .filter(([name]) => name.startsWith("@openlup/"))
    .sort(([left], [right]) => left.localeCompare(right));
}

/** Refuse serving a mixed file snapshot, un-upgraded OpenLup manifest dependencies, or a declared/installed package mismatch. */
export function assertCompleteStarter(directory: string, snapshot: ReturnType<typeof starterUpgradeSnapshot>, expectedManifest?: string): void {
  const matches = Object.entries(snapshot.files).every(([path, content]) => existsSync(join(directory, path)) && readFileSync(join(directory, path), "utf8") === content);
  const actualManifest = readFileSync(join(directory, "package.json"), "utf8");
  const actualOpenlup = sortedOpenlupDependencies(actualManifest);
  let expectedOpenlup = true;
  if (expectedManifest !== undefined) {
    const targetOpenlup = sortedOpenlupDependencies(expectedManifest);
    expectedOpenlup = actualOpenlup.length === targetOpenlup.length && actualOpenlup.every(([name, version], index) =>
      targetOpenlup[index]?.[0] === name && targetOpenlup[index]?.[1] === version);
  }
  const installed = actualOpenlup.every(([name, version]) =>
    existsSync(join(directory, "node_modules", name, "package.json")) && JSON.parse(readFileSync(join(directory, "node_modules", name, "package.json"), "utf8")).version === version);
  assert(matches && expectedOpenlup && installed, "incomplete_application_upgrade");
}

export const reminderInstallationTest = "test/installation.test.ts";

export function reconcileReminderInstallationTest(app: string, predecessor: string, applyRefused: () => Parameters<typeof assertUpgradeConflict>[0]) {
  const managed = join(app, reminderInstallationTest);
  const name = "runs the application-owned installation test";
  const localCase = `
test(${JSON.stringify(name)}, () => {
  assert.equal(2 + 2, 4);
});
`;
  const customized = predecessor + localCase;
  writeFileSync(managed, customized);
  assertUpgradeConflict(applyRefused(), reminderInstallationTest);
  const current = readFileSync(managed, "utf8");
  assert.equal(current, customized, "refused upgrade changed the managed test");

  const path = "test/local-installation.test.ts";
  const bytes = `import { test } from 'node:test';
import assert from 'node:assert/strict';
${current.slice(predecessor.length)}`;
  writeFileSync(join(app, path), bytes, { flag: "wx" });
  writeFileSync(managed, predecessor);
  return { path, bytes, name };
}

export const starterClientImportFiles = ["test/owned-client-imports.ts", "test/import-boundary.test.ts"] as const;
export const starterClientBoundaryFiles = [
  ...starterClientImportFiles, "client-unit.mjs", "dev.mjs", "package.json",
  "tsconfig.client-types.json", "shared/operation-types.ts", "host/store-operations.ts", "host/scheduled-renewal.ts", "lifecycle-refusals.mjs",
  "shared/intake-operation-schemas.ts", "shared/operator-operation-schemas.ts", "shared/operator-catalogue-operation-schemas.ts",
  "scaffold-client.mjs",
] as const;

export function reconcileClientBoundaryCustomization(
  app: string, predecessor: string, applyRefused: () => Parameters<typeof assertUpgradeConflict>[0],
  path: typeof starterClientBoundaryFiles[number],
) {
  const edit = path === "package.json" ? (previous: string) => {
    const manifest = JSON.parse(previous);
    manifest.scripts = { ...manifest.scripts, "local:check": "node --version" };
    return JSON.stringify(manifest, null, 2) + "\n";
  } : "\n// Local client boundary customization.\n";
  return reconcileManagedCustomization(app, predecessor, applyRefused, path,
    `owned/upgrade-notes/client-${path.split("/").at(-1)}.txt`, edit);
}

export function proveStarterMountCollision(app: string) {
  const path = join(app, "owned/host-mount.ts");
  const previous = existsSync(path) ? readFileSync(path) : undefined;
  try {
    writeFileSync(path, `const operation = {
      name: 'store.example', admission: 'public', parseInput() {}, handler() {},
    };
    export const storeOperations = [operation, operation];
    `);
    const run = spawnSync(process.execPath, [resolveNpmCli(), "start", "--", "--port", "0"],
      { cwd: app, env: isolatedConsumerEnv(), encoding: "utf8", timeout: 10_000 });
    assert.ifError(run.error);
    assert.equal(run.status, 1, run.stderr || run.stdout);
    assert.doesNotMatch(run.stdout, /http:\/\/127\.0\.0\.1:/u);
    assert.match(run.stderr, /starter_store_operation_collision:[^\n]+\nObserved: .*owned\/host-mount\.ts.*"store\.example"\)\nCause: .+\nFix: .*unique store\.\* name\.\nRecheck: Run `npm start`/u);
  } finally {
    if (previous) writeFileSync(path, previous);
    else rmSync(path, { force: true });
  }
}

export const starterEditorPorts = "host/editor-ports.ts";

export function reconcileEditorCustomization(app: string, predecessor: string, applyRefused: () => Parameters<typeof assertUpgradeConflict>[0]) {
  return reconcileManagedCustomization(app, predecessor, applyRefused, starterEditorPorts,
    "owned/editor-customization.ts", "\nexport const localEditorNote = 'Adopter editor customization';\n");
}

export const starterDocumentFiles = ["host/editor-catalogue.ts", "host/quote-composition.ts"] as const;

export function reconcileDocumentCustomization(app: string, predecessor: string, applyRefused: () => Parameters<typeof assertUpgradeConflict>[0],
  path: typeof starterDocumentFiles[number]) {
  return reconcileManagedCustomization(app, predecessor, applyRefused, path,
    `owned/upgrade-notes/${path.split("/").at(-1)}`, "\n// Adopter document verification policy.\n");
}

export function reconcileManagedCustomization(
  app: string, predecessor: string, applyRefused: () => Parameters<typeof assertUpgradeConflict>[0],
  managedPath: string, path: string, edit: string | ((previous: string) => string),
) {
  const managed = join(app, managedPath);
  const customized = Buffer.from(typeof edit === "string" ? predecessor + edit : edit(predecessor));
  writeFileSync(managed, customized);
  assertUpgradeConflict(applyRefused(), managedPath);
  const current = readFileSync(managed);
  assert.deepEqual(current, customized, `refused upgrade changed ${managedPath}`);

  const bytes = typeof edit === "string" ? current.subarray(Buffer.byteLength(predecessor)) : current;
  mkdirSync(dirname(join(app, path)), { recursive: true });
  writeFileSync(join(app, path), bytes, { flag: "wx" });
  writeFileSync(managed, predecessor);
  return { path, bytes };
}

export const starterDisplayFiles = ["host/paid-mail.ts", "host/server.ts", "client/pages/account.ts", "client/pages/checkout.ts", "client/forms.ts", "browser/acquisition.spec.ts"] as const;

export function reconcileDisplayCustomization(
  app: string, predecessor: string, applyRefused: () => Parameters<typeof assertUpgradeConflict>[0],
  path: typeof starterDisplayFiles[number],
) {
  return reconcileManagedCustomization(app, predecessor, applyRefused, path,
    `owned/upgrade-notes/display-${path.split("/").at(-1)}`, "\n// Adopter display customization.\n");
}

export const starterCheckoutFiles = [
  "host/checkout-attempts.ts", "host/native-composition.ts", "host/purchase-composition.ts",
  "test/checkout-attempts.test.ts", "test/locales.test.ts", "browser/journey.spec.ts",
  "host/checkout-recovery.ts", "test/checkout-recovery.test.ts",
] as const;

export const starterFixtureQuoteFiles = [
  "host/fixture-quote.ts", "installation/quote-seed.ts", "shared/quote-config.ts",
] as const;

export const starterFixtureCheckoutFiles = [
  "host/fixture-actions.ts", "shared/offer.ts", "client/quote-acceptance.ts", "browser/states-sheet.ts",
] as const;

export const starterCheckoutCopy = "owned/copy.ts";
export const checkoutQuotaJourney = "browser/journey.spec.ts";
export const checkoutQuotaWitness = "limits page explains checkout quotas across restarts";
const checkoutQuotaEntry = /^ {4}attemptLimitsInterim: ("(?:[^"\\\n]|\\.)*"),$/gmu;

export function reconcileCheckoutQuotaCopy(current: string, predecessor: string, candidate: string, journey: string): Buffer {
  const before = [...predecessor.matchAll(checkoutQuotaEntry)];
  const after = [...candidate.matchAll(checkoutQuotaEntry)];
  const expected = journey.split(checkoutQuotaWitness)[1]?.match(/^ {6}en: '([^'\n]+)',\n {6}pl: '([^'\n]+)',/mu);
  assert(expected, "checkout quota journey must specify English and Polish copy");
  assert.equal(before.length, 2);
  assert.equal(after.length, 2);
  let index = 0;
  const reconciled = current.replace(checkoutQuotaEntry, entry => {
    const replacement = after[index]![0];
    assert.equal(entry, before[index++]![0], "checkout quota entry differs from its released bytes");
    assert.notEqual(entry, replacement);
    return replacement;
  });
  assert.equal(index, 2);
  assert.deepEqual([...reconciled.matchAll(checkoutQuotaEntry)].map(match => JSON.parse(match[1]!)),
    expected.slice(1), "reconciled copy must match the journey in both locales");
  assert.equal(reconciled.replace(checkoutQuotaEntry, ""), current.replace(checkoutQuotaEntry, ""));
  return Buffer.from(reconciled);
}

export const attemptLimitEffect = /(^ {4}'purchase\.attemptLimits': \{\n(?:(?!^ {4}\},).)*?^ {10}appliesTo: )([^\n]+)/msu;

const renewalEntries = {
  enabled: /^ {4}'renewal\.enabled': \{\n[\s\S]+?^ {4}\},\n/mu,
  usSaleRetry: /^ {4}'renewal\.usSaleRetry': \{\n[\s\S]+?^ {4}\},\n/mu,
};

export function targetRenewalEnablementEntry(settingsHost: string | undefined, guide: string | undefined,
  symbol: keyof typeof renewalEntries = "enabled"): string | undefined {
  const entry = settingsHost && renewalEntries[symbol].exec(settingsHost)?.[0];
  const key = "renewal." + symbol;
  if (guide?.includes(key)) assert(entry, "the target guide documents " + key + " but the starter settings host does not register it");
  return entry;
}

export function reconcileRenewalEnablement(current: string, entry: string): string {
  const sale = renewalEntries.usSaleRetry.test(entry);
  if ((sale ? renewalEntries.usSaleRetry : renewalEntries.enabled).test(current)) return current;
  const anchor = sale && current.includes("    'renewal.retryMaxAgeHours': {")
    ? "    'renewal.retryMaxAgeHours': {" : "    'renewal.retryBackoffHours': {";
  assert(current.includes(anchor), "starter renewal settings registry anchor missing");
  return current.replace(anchor, entry + anchor);
}

export const starterSubscriptionOffer = "shared/subscription-offer.ts";

export function reconcileSubscriptionOfferCustomization(app: string, predecessor: string, applyRefused: () => Parameters<typeof assertUpgradeConflict>[0]) {
  return reconcileManagedCustomization(app, predecessor, applyRefused, starterSubscriptionOffer,
    "owned/upgrade-notes/subscription-offer.ts", "\n// Adopter offer policy notes.\n");
}

export const starterLifecycle = "lifecycle.mjs";

export function proveStarterDisposableProofOptions(app: string) {
  for (const command of [["mark-disposable"], ["proof", "postgres", "--static-root", "dist"]]) {
    const result = spawnSync(process.execPath, [starterLifecycle, ...command, "--database-url", "invalid"],
      { cwd: app, env: isolatedConsumerEnv(), encoding: "utf8", timeout: 30_000 });
    assert.ifError(result.error);
    assert.equal(result.status, 2, result.stderr);
    assert.match(result.stderr, /^starter_proof_database_url_invalid\nPath: --database-url\nObserved: .+\nCause: .+\nFix: .+\nRecheck: .+\n$/u);
  }
  const host = spawnSync(process.execPath, ["host/server.ts", "--static-root", "package.json"],
    { cwd: app, env: isolatedConsumerEnv(), encoding: "utf8", timeout: 30_000 });
  assert.ifError(host.error);
  assert.equal(host.status, 1, host.stderr);
  assert.match(host.stderr, /Error: starter_static_root_invalid\nObserved: .+\nCause: .+\nFix: .+\nRecheck: .+/u);
}

export const starterCompose = "compose.yaml";

export function proveStarterFixtureRefusals(app: string) {
  for (const [args, code] of [
    [["--database-url", "postgresql://starter_runtime@database/neutral_store"], "starter_fixture_credentials_forbidden"],
    [["--database-url-file", "unused"], "starter_fixture_credentials_forbidden"],
    [["--listen", "0.0.0.0"], "starter_fixture_non_loopback_forbidden"],
    [["--fixture-default-state", "unknown"], "starter_fixture_state_unknown"],
  ] as const) {
    const host = spawnSync(process.execPath, ["host/server.ts", "--data-mode", "fixture", ...args],
      { cwd: app, env: isolatedConsumerEnv(), encoding: "utf8", timeout: 10_000 });
    assert.ifError(host.error);
    assert.equal(host.status, 1, host.stderr);
    assert.match(host.stderr, new RegExp(`${code}\\nObserved: .+\\nCause: .+\\nFix: .+\\nRecheck: .+`, "u"));
    assert.equal(host.stdout, "");
  }
}

export function proveStarterFixtureCommands(app: string) {
  const options = { cwd: app, env: isolatedConsumerEnv(), encoding: "utf8" as const, timeout: 10_000 };
  const states = spawnSync(process.execPath, [starterLifecycle, "preview", "--states", "--json"], options);
  assert.ifError(states.error);
  assert.equal(states.status, 0, states.stderr);
  const catalogue = JSON.parse(states.stdout);
  assert(catalogue.length > 0 && catalogue.every(({ id, address }: { id: string; address: string }) => address === `/api/fixtures/state/${id}`));
  const refused = spawnSync(process.execPath, [starterLifecycle, "proof", "fixture", "--width", "320"], options);
  assert.ifError(refused.error);
  assert.equal(refused.status, 2, refused.stderr);
  assert.match(refused.stderr, /starter_argument_unknown\nPath: argv\nObserved: .+\nCause: .+\nFix: .+\nRecheck: .+/u);
  if (existsSync(join(app, "templates/owned-client/manifest.json"))) {
    const manifest = JSON.parse(readFileSync(join(app, "templates/owned-client/manifest.json"), "utf8"));
    const blocks = spawnSync(process.execPath, [starterLifecycle, "scaffold", "client", "--list", "--json"], options);
    assert.ifError(blocks.error);
    assert.equal(blocks.status, 0, blocks.stderr);
    assert.deepEqual(JSON.parse(blocks.stdout).map((block: { id: string }) => block.id), manifest.blocks.map((block: { id: string }) => block.id));
    const client = join(app, "owned/client");
    if (existsSync(client)) return;
    const proofPath = join(app, "owned/storefront-proof.json");
    const existing = existsSync(proofPath) ? readFileSync(proofPath) : null;
    const scaffold = () => {
      const result = spawnSync(process.execPath, [starterLifecycle, "scaffold", "client"], options);
      assert.ifError(result.error);
      assert.equal(result.status, 0, result.stderr);
      assert(existsSync(join(client, "src/checkout.tsx")));
      assert(existsSync(join(client, "src/style.css")));
      return result.stdout;
    };
    const manual = (bytes: Buffer) => {
      const output = scaffold();
      assert.match(output, /Merge these entries into owned\/storefront-proof\.json/u);
      assert.deepEqual(readFileSync(proofPath), bytes);
    };
    try {
      const pristine = existing && createHash("sha256").update(existing).digest("hex") === manifest.proofDefaultsSha256;
      if (existing && !pristine) manual(existing);
      else {
        scaffold();
        assert.deepEqual(JSON.parse(readFileSync(proofPath, "utf8")), { ...manifest.proofDefaults, host: manifest.host });
        if (typeof manifest.proofDefaultsSha256 === "string") {
          assert.equal(manifest.host.client.dependencyMode, "application");
          for (const file of ["package.json", "package-lock.json", "node_modules"]) assert(!existsSync(join(client, file)));
        }
        if (pristine) {
          rmSync(client, { recursive: true });
          const edited = Buffer.concat([existing, Buffer.from("\n")]);
          writeFileSync(proofPath, edited);
          manual(edited);
        }
      }
    } finally {
      // The next phase uses the upgraded store in its original state.
      if (existing) writeFileSync(proofPath, existing); else rmSync(proofPath, { force: true });
      rmSync(client, { recursive: true, force: true });
    }
  }
}

export function proveStarterPortRefusals(app: string, legacyHostPortRefusal = false) {
  const options = { cwd: app, env: { ...isolatedConsumerEnv(), PATH: "", OPENLUP_STARTER_PORT: "6000" }, encoding: "utf8" as const };
  const host = spawnSync(process.execPath, ["host/server.ts", "--port", "1023"], options);
  assert.ifError(host.error);
  assert.equal(host.status, 1);
  assert.match(host.stderr, legacyHostPortRefusal
    ? /^starter_port_invalid\nFix: Pass a valid `--port <1024–65535>`\.$/mu
    : /^Error: starter_port_invalid\nObserved: .+\nCause: .+\nFix: Pass --port <1024–65535>, or pass --port 0 on a database-less loopback host\.\nRecheck: .+$/mu);
  const lifecycle = spawnSync(process.execPath, [starterLifecycle, "up", "--json"], options);
  assert.ifError(lifecycle.error);
  assert.equal(lifecycle.status, 2);
  const report = JSON.parse(lifecycle.stdout);
  assert.deepEqual(report.packs, []);
  assert.equal(report.findings[0].code, "starter_port_invalid");
  assert.match(report.findings[0].fix, /Set OPENLUP_STARTER_PORT.*unset it to use 4319/u);
}

export function reconcileStarterLocalPort(app: string, previous: Record<string, string>,
  applyRefused: () => Parameters<typeof assertUpgradeConflict>[0]) {
  const port = "4320";
  for (const path of [starterCompose, starterLifecycle]) {
    const original = previous[path]!;
    const edited = original.replaceAll("4319", port);
    assert.notEqual(edited, original, `expected a fixed port in ${path}`);
    const managed = join(app, path);
    writeFileSync(managed, edited);
    assertUpgradeConflict(applyRefused(), path);
    assert.equal(readFileSync(managed, "utf8"), edited);
    writeFileSync(managed, original);
  }
  return port;
}

export function reconcileLifecycleCustomization(app: string, predecessor: string, applyRefused: () => Parameters<typeof assertUpgradeConflict>[0]) {
  const managed = join(app, starterLifecycle);
  const addition = 'process.stderr.write("Adopter lifecycle customization\\n");\n';
  const customized = addition + predecessor;
  writeFileSync(managed, customized);
  assertUpgradeConflict(applyRefused(), starterLifecycle);
  const current = readFileSync(managed, "utf8");
  assert.equal(current, customized, "refused upgrade changed the managed lifecycle");

  const path = "owned/lifecycle-launcher.mjs";
  const bytes = Buffer.from(current.slice(0, addition.length) + 'await import(new URL("../lifecycle.mjs", import.meta.url));\n');
  writeFileSync(join(app, path), bytes, { flag: "wx" });
  writeFileSync(managed, predecessor);
  return { path, bytes };
}
