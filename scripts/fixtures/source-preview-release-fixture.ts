import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { isChangelogFragment } from "../packages/changelog-fragments.ts";
import { PUBLIC_PACKAGE_COMMANDS, createPublicPublicationCatalog, isManifestPinnedSqlArea } from "../oss-publication-policy.ts";
import { CANONICAL_ACTIVATION_REPOSITORY, CANONICAL_ACTIVATION_SECURITY_ROUTE, createSourceReleaseContract, deriveSourceReleaseContract, type SourceReleaseContractInput } from "../oss-source-release-contract.ts";
import { type GithubFetch } from "../source-preview-release.ts";
import { assertAppendOnlyMigrationHistory } from "../oss-published-tree-check.ts";
import { assertDescendantSourceRelease } from "../oss-source-release-contract.ts";
import { MANAGED_BASELINE, REVIEWED_FORWARD_PATH, reviewedFunctionDefinitions, reviewedPolicyDefinitions, sqlSha256, type ReviewedForwardRegistry } from "../reviewed-platform-forward.ts";

export const target = "a".repeat(40), previousCommit = "d".repeat(40), tag = "openlup-source-preview/2", oldTag = "openlup-source-preview/1", root = "https://api.github.com/repos/openlup/openlup";
export const previousTagObject = "6".repeat(40), targetTagObject = "c".repeat(40);
export type Overrides = { releases?: object[]; previous?: Record<string, unknown>; published?: Record<string, unknown>; previousRef?: Record<string, unknown>; previousTag?: Record<string, unknown>; targetRef?: Record<string, unknown> | null; targetTag?: Record<string, unknown> };

/** Models the read-only GitHub API for a published preview/1 and, once tagged, preview/2. */
export function github(options: Overrides & { previousTarget?: string; releaseTarget?: string } = {}): GithubFetch {
  const previousTarget = options.previousTarget ?? previousCommit, releaseTarget = options.releaseTarget ?? target;
  return async (input) => {
    const url = String(input);
    const page = /^.*\/releases\?per_page=100&page=([1-9][0-9]*)$/u.exec(url);
    if (page) return Response.json(page[1] === "1" ? options.releases ?? [{ tag_name: oldTag, immutable: true, prerelease: true, draft: false }] : []);
    if (url === `${root}/releases/tags/${encodeURIComponent(oldTag)}`) return Response.json({ tag_name: oldTag, immutable: true, prerelease: true, draft: false, body: "previous note", assets: [], ...options.previous });
    if (url === `${root}/releases/tags/${encodeURIComponent(tag)}` && options.published) return Response.json({ id: 123, tag_name: tag, immutable: true, prerelease: true, draft: false, body: "release note", assets: [], ...options.published });
    if (url === `${root}/git/ref/tags/${encodeURIComponent(oldTag)}`) return Response.json({ ref: `refs/tags/${oldTag}`, object: { type: "tag", sha: previousTagObject }, ...options.previousRef });
    if (url === `${root}/git/tags/${previousTagObject}`) return Response.json({ sha: previousTagObject, tag: oldTag, message: "OpenLup source preview 1.\n", object: { type: "commit", sha: previousTarget }, ...options.previousTag });
    if (url === `${root}/git/ref/tags/${encodeURIComponent(tag)}` && options.targetRef !== undefined && options.targetRef !== null) return Response.json({ ref: `refs/tags/${tag}`, object: { type: "tag", sha: targetTagObject }, ...options.targetRef });
    if (url === `${root}/git/tags/${targetTagObject}`) return Response.json({ sha: targetTagObject, tag, message: "OpenLup source preview 2.\n", object: { type: "commit", sha: releaseTarget }, ...options.targetTag });
    return new Response(null, { status: 404 });
  };
}

let markerSeedRepo: string | undefined;
const releaseSeedCache = new Map<string, { repo: string; rootCommit: string }>();

export function cleanupSourcePreviewSeeds() {
  if (markerSeedRepo) { rmSync(markerSeedRepo, { recursive: true, force: true }); markerSeedRepo = undefined; }
  for (const seed of releaseSeedCache.values()) rmSync(seed.repo, { recursive: true, force: true });
  releaseSeedCache.clear();
}

function ensureMarkerSeedRepo() {
  if (!markerSeedRepo) {
    const seed = mkdtempSync(join(tmpdir(), "openlup-removal-markers-seed-"));
    try {
      const run = (args: string[]) => execFileSync("git", args, { cwd: seed, encoding: "utf8" }).trim();
      run(["init", "--quiet"]); run(["config", "user.name", "Release Test"]); run(["config", "user.email", "release@example.com"]);
      markerSeedRepo = seed;
    } catch (error) {
      rmSync(seed, { recursive: true, force: true });
      throw error;
    }
  }
  return markerSeedRepo;
}

export function markerRepository(files: Record<string, string | Buffer>) {
  const repo = mkdtempSync(join(tmpdir(), "openlup-removal-markers-"));
  cpSync(ensureMarkerSeedRepo(), repo, { recursive: true });
  const run = (args: string[]) => execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trim();
  for (const [path, contents] of Object.entries(files)) { mkdirSync(dirname(join(repo, path)), { recursive: true }); writeFileSync(join(repo, path), contents); }
  run(["add", "--all"]); run(["commit", "--quiet", "-m", "markers"]);
  return { repo, run, head: run(["rev-parse", "HEAD"]), cleanup: () => rmSync(repo, { recursive: true, force: true }) };
}

export const CATALOG = "config/openlup-publication-catalog.json", CONTRACT = "config/openlup-source-release-contract.json", OWNER = { name: "Owner", email: "owner@openlup.test" };
export const json = (value: unknown) => `${JSON.stringify(value, null, 2)}\n`;
// `PUBLIC_PACKAGE_EXECUTION_SURFACES` pins these workspace scripts by digest; the first test names a drift.
export const CORE_SCRIPTS = {
  build: "node -e \"require('node:fs').rmSync('dist', { recursive: true, force: true })\" && tsc -p tsconfig.build.json",
  "build:cached": "node --experimental-strip-types ./scripts/build-if-missing.ts",
  "api:check": "node --experimental-strip-types ./scripts/api-contract.ts",
  "api:update": "npm run build && node --experimental-strip-types ./scripts/api-contract.ts --update",
  ci: "npm run test:coverage && npm run typecheck:smoke && npm run api:check && npm run docs:check && npm run release:check && npm run test:consumer",
  "ci:required": "npm run test:coverage && npm run typecheck:smoke && npm run docs:check && npm run release:admission && npm run test:consumer",
  "docs:check": "node --experimental-strip-types ./scripts/documentation-contract.ts",
  prepack: "npm run build",
  prepublishOnly: "node --experimental-strip-types ./scripts/refuse-publish.ts",
  "release:admission": "npm run build:cached && node --experimental-strip-types ./scripts/release-check.ts admission",
  "release:audit": "node --experimental-strip-types ./scripts/release-check.ts audit",
  "release:bundle": "node --experimental-strip-types ./scripts/release-bundle.ts",
  "release:check": "npm run build && node --experimental-strip-types ./scripts/release-check.ts all",
  "release:licenses": "node --experimental-strip-types ./scripts/release-check.ts licenses",
  "release:lock": "node --experimental-strip-types ./scripts/release-check.ts lock",
  "release:pack": "node --experimental-strip-types ./scripts/release-check.ts pack",
  "release:publish-block": "node --experimental-strip-types ./scripts/release-check.ts publish",
  "release:sbom": "node --experimental-strip-types ./scripts/release-check.ts sbom",
  "test:consumer": "node --experimental-strip-types ./scripts/core-package-consumer-smoke.ts",
  "test:coverage": "npm run build:cached && npm run test:runtime-import && vitest run --config vitest.config.ts --coverage && node --experimental-strip-types ./test/assertNoZeroCoverage.ts",
  "test:runtime-import": "node -e \"const p=require('./package.json'); Promise.all(Object.keys(p.exports).filter((s)=>s!=='./package.json').map((s)=>import(s==='.'?p.name:p.name+'/'+s.slice(2)))).then((m)=>console.log('core runtime import ok', m.length))\"",
  "test:smoke": "npm run build && npm run test:runtime-import && vitest run --config vitest.config.ts",
  "typecheck:smoke": "tsc -p tsconfig.smoke.json --noEmit",
};
export const OUTBOX_SCRIPTS = {
  build: "node -e \"require('node:fs').rmSync('dist', { recursive: true, force: true })\" && tsc -p tsconfig.build.json",
  prepack: "npm run build",
  test: "vitest run test",
  prepublishOnly: "node -e \"throw new Error('OUTBOX_DIRECTORY_PUBLISH_REFUSED')\"",
  "api:check": "node --experimental-strip-types ../core/scripts/api-contract.ts --package .",
  "api:update": "npm run build && node --experimental-strip-types ../core/scripts/api-contract.ts --package . --update",
  ci: "npm run build && npm run test && npm run api:check && npm run docs:check",
  "docs:check": "node --experimental-strip-types ../core/scripts/documentation-contract.ts --package .",
  "ci:required": "npm run test:coverage && npm run test:consumer",
  "test:coverage": "vitest run --config vitest.config.ts --coverage",
  "test:consumer": "node --experimental-strip-types ./scripts/consumer-proof.ts",
};
export const PLATFORM_SCRIPTS = {
  build: "node -e \"require('node:fs').rmSync('dist', { recursive: true, force: true })\" && tsc -p tsconfig.build.json",
  test: "vitest run test",
  ci: "npm run build && npm run test && npm run api:check && npm run docs:check",
  "docs:check": "node --experimental-strip-types ../core/scripts/documentation-contract.ts --package .",
  "api:check": "node --experimental-strip-types ../core/scripts/api-contract.ts --package .",
  "test:consumer": "node --experimental-strip-types ./scripts/consumer-proof.ts",
  "ci:required": "npm run test:coverage && npm run test:consumer",
  "test:coverage": "vitest run test --config vitest.config.ts --coverage",
  prepack: "npm run build",
  prepublishOnly: "node -e \"throw new Error('PLATFORM_DIRECTORY_PUBLISH_REFUSED')\"",
  "api:update": "npm run build && node --experimental-strip-types ../core/scripts/api-contract.ts --package . --update",
};
export const UI_SCRIPTS = { build: CORE_SCRIPTS.build, typecheck: "tsc -p tsconfig.json --noEmit", "test:neutrality": "node --experimental-strip-types smoke/neutrality.ts" };
export const CLIENT_UNIT_MANIFEST = json({
  scripts: { typecheck: "tsc --noEmit", build: "vite build", dev: "vite" },
});
export const compatibility = (diagnostics: number) => ({ typecheck: { projects: ["tsconfig.synthetic.json"], signedPreviewDebt: { unresolvedEdges: { mode: "exact-ratchet", pairs: 0, importers: 0, targets: 0, digest: "sha256-e3b0c44298fc1c149afbf4c8996fb924", pairHashes: [] }, inferenceCascades: { mode: "ceiling-ratchet", diagnostics } } } });
export const SYNTHETIC_TREE: Record<string, string> = {
  "README.md": "public root\n",
  "docs/guide.md": "synthetic guide\n",
  "config/openlup-policy-registry.json": json({ schemaVersion: 1, activePaths: ["README.md"], contracts: [{ id: "synthetic-readme", owners: ["README.md"] }] }),
  "config/platform-migration-manifest.json": json({ schemaVersion: 1, baseline: { file: "db/platform/migrations/00000000000000_platform_baseline.sql", sha256: createHash("sha256").update("select 1;\n").digest("hex") }, forward: [], objectInventorySha256: "0".repeat(64) }),
  "db/platform/migrations/00000000000000_platform_baseline.sql": "select 1;\n",
  "src/integrations/supabase/types.ts": "export type SyntheticDatabase = never;\n",
  "package.json": json({ name: "synthetic-root", private: true, scripts: Object.fromEntries(PUBLIC_PACKAGE_COMMANDS.map(({ name, command }) => [name, command])) }),
  "package-lock.json": json({ name: "synthetic-root", lockfileVersion: 3 }),
  "examples/neutral-store/owned/settings-host.ts": "export {};\n",
  "examples/neutral-store/package.json": json({
    name: "synthetic-starter",
    private: true,
    scripts: {
      dev: "node --experimental-strip-types dev.mjs",
      build: "node client-unit.mjs build",
      "build:fixture": "node client-unit.mjs build:fixture",
      start: "node --experimental-strip-types host/server.ts --worker",
      typecheck: "node client-unit.mjs typecheck",
      test: "node client-unit.mjs test",
      "pretest:browser": "npm run build && npm run build:fixture",
      "test:browser": "playwright test",
      "proof:postgres": "./lifecycle proof postgres",
      "proof:fixture": "node lifecycle.mjs proof fixture",
      "states:sheet": "node --experimental-strip-types browser/states-sheet.ts",
      settings: "openlup settings --app ./owned/settings-host.ts",
      "catalogue:check:source": "openlup catalogue project --trusted-packs ./owned/catalogue.ts --json",
      "catalogue:apply": "./lifecycle catalogue apply",
      "provider:qualify": "node --experimental-strip-types host/provider-qualification.ts",
    },
  }),
  "examples/neutral-store/test/fixtures/client-unit/package.json": CLIENT_UNIT_MANIFEST,
  "packages/core/package.json": json({ name: "synthetic-core", scripts: CORE_SCRIPTS, bin: { "openlup-context": "./src/openlup-context.js" } }),
  "packages/core/package-lock.json": json({ name: "synthetic-core", lockfileVersion: 3 }),
  "packages/outbox/package.json": json({ name: "synthetic-outbox", scripts: OUTBOX_SCRIPTS }),
  "packages/platform/package.json": json({ name: "synthetic-platform", scripts: PLATFORM_SCRIPTS, bin: { "openlup": "./src/lifecycle/openlup.mjs" } }),
  "packages/ui/package.json": json({ name: "synthetic-ui", scripts: UI_SCRIPTS }),
  [CONTRACT]: createSourceReleaseContract({ ...Object.fromEntries(["inventoryDigest", "classDigest", "packageDigest", "rootLockDigest", "coreLockDigest", "migrationManifestDigest", "databaseTypesDigest", "policyRegistryDigest", "publicationCatalogDigest"].map((name) => [name, `sha256-${"0".repeat(64)}`])) as unknown as SourceReleaseContractInput, compatibility: compatibility(0) as SourceReleaseContractInput["compatibility"] }, { evidenceClass: "activation-candidate", coordinate: CANONICAL_ACTIVATION_REPOSITORY, securityRoute: CANONICAL_ACTIVATION_SECURITY_ROUTE, owner: OWNER }).contents,
};
export type TreeChange = Record<string, string | Buffer | null> | ((repo: string) => void);
export type Seal = { regenerate?: boolean; classes?: Record<string, string>; omitFromCatalog?: string[] };


function extraFilesKey(extraFiles?: Record<string, string | Buffer>) {
  const hash = createHash("sha256");
  const entries = Object.entries(extraFiles ?? {}).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
  for (const [path, value] of entries) {
    const buf = Buffer.isBuffer(value) ? value : Buffer.from(value);
    hash.update(path).update("\0").update(String(buf.length)).update("\0").update(buf).update("\0");
  }
  return hash.digest("hex");
}

function buildSyntheticRepo(options: { extraFiles?: Record<string, string | Buffer>; seed?: { repo: string; rootCommit: string } }) {
  const repo = mkdtempSync(join(realpathSync(tmpdir()), "openlup-descendant-release-"));
  try {
    const run = (args: string[]) => execFileSync("git", ["-c", "maintenance.auto=false", "-c", "gc.auto=0", ...args], { cwd: repo, encoding: "utf8" }).trim();
    const read = (path: string) => existsSync(join(repo, path)) ? readFileSync(join(repo, path)) : undefined;
    const apply = (change: TreeChange) => {
      if (typeof change === "function") return change(repo);
      for (const [path, contents] of Object.entries(change)) { if (contents === null) { rmSync(join(repo, path)); continue; } mkdirSync(dirname(join(repo, path)), { recursive: true }); writeFileSync(join(repo, path), contents); }
    };
    const commit = (message: string, { regenerate = true, classes = {}, omitFromCatalog = [] }: Seal = {}) => {
      run(["add", "--all"]);
      const paths = [...new Set([...run(["ls-files"]).split("\n").filter(Boolean), CATALOG])].filter((path) => !omitFromCatalog.includes(path)).sort();
      writeFileSync(join(repo, CATALOG), createPublicPublicationCatalog(paths.filter((path) => !isChangelogFragment(path) && !isManifestPinnedSqlArea(path)).map((path) => ({ path, class: classes[path] ?? "public-output" })), []).contents);
      if (regenerate) writeFileSync(join(repo, CONTRACT), deriveSourceReleaseContract(read, paths.map((path) => ({ path, mode: lstatSync(join(repo, path)).mode & 0o111 ? "100755" : "100644" }))).contents);
      run(["add", "--all"]); run(["commit", "--quiet", "--allow-empty", "-m", `${message}\n\nSigned-off-by: ${OWNER.name} <${OWNER.email}>`]);
      return run(["rev-parse", "HEAD"]);
    };
    if (options.seed) cpSync(options.seed.repo, repo, { recursive: true });
    else {
      run(["init", "--quiet"]); run(["config", "user.name", OWNER.name]); run(["config", "user.email", OWNER.email]);
      apply({ ...SYNTHETIC_TREE, ...options.extraFiles });
    }
    const rootCommit = options.seed?.rootCommit ?? commit("Initial public source release.");
    /** Commits one change and checks it as the descendant of the synthetic previous preview; returns the commit. */
    const release = (change: TreeChange, seal: Seal = {}) => { apply(change); const head = commit("Public descendant", seal); assertDescendantSourceRelease(repo, rootCommit, head); return head; };
    return { repo, run, read, apply, commit, rootCommit, release, cleanup: () => rmSync(repo, { recursive: true, force: true }) };
  } catch (error) {
    rmSync(repo, { recursive: true, force: true });
    throw error;
  }
}

/** A synthetic previous preview as a root commit, reusing a cached immutable root seed per extraFiles shape. */
export function syntheticRelease(options: { extraFiles?: Record<string, string | Buffer>; seed?: { repo: string; rootCommit: string } } = {}) {
  if (options.seed) return buildSyntheticRepo(options);
  const key = extraFilesKey(options.extraFiles);
  let seed = releaseSeedCache.get(key);
  if (!seed) {
    const created = buildSyntheticRepo({ extraFiles: options.extraFiles });
    seed = { repo: created.repo, rootCommit: created.rootCommit };
    releaseSeedCache.set(key, seed);
  }
  return buildSyntheticRepo({ seed });
}

export const editContract = (edit: (contract: { compatibility?: unknown; repository: { owner: { name: string } } }) => void) => (repo: string) => { const contract = JSON.parse(readFileSync(join(repo, CONTRACT), "utf8")); edit(contract); writeFileSync(join(repo, CONTRACT), json(contract)); };

export function createReplacementHelpers() {
  const functions = [
    "public.commerce_offer_policy_v2_readiness()",
    "public.subscription_create_provisional_for_checkout(p_order_id uuid, p_client_id uuid, p_pet_id uuid, p_shipping_address_id uuid, p_quote_snapshot jsonb)",
    "public.subscription_apply_starter_graduation(p_subscription_id uuid, p_idempotency_key text, p_mode text DEFAULT 'full'::text)",
  ];
  const definition = (signature: string, value: number, replace = false) => `CREATE ${replace ? "OR REPLACE " : ""}FUNCTION ${signature} RETURNS jsonb LANGUAGE sql AS $$ SELECT '${value}'::jsonb; $$;`;
  const baseline = functions.map((signature) => definition(signature, 1)).join("\n");
  const paths = ["supabase/migrations/20261001000001_readiness.sql", "supabase/migrations/20261001000002_price_setup.sql", "supabase/migrations/20261001000003_starter.sql"];
  const sql = [definition(functions[0]!, 2, true), definition("public.catalog_price_setup_preview(p_list uuid, p_variant uuid, p_amount integer)", 2) + "\n" + definition("public.catalog_price_setup_apply(p_command text, p_fingerprint text)", 2), functions.slice(1).map((signature) => definition(signature, 2, true)).join("\n")];
  const identityPath = "supabase/migrations/20261018160000_identity_service_role_capabilities.sql";
  const identityPrivileges = ["GRANT INSERT (email, auth_user_id, acquisition_source, lifecycle_stage) ON public.clients TO service_role;", "GRANT UPDATE (auth_user_id) ON public.clients TO service_role;", "GRANT INSERT (id, email, role, membership_state, membership_provenance, membership_accepted_at) ON public.admin_users TO service_role;", "GRANT SELECT (email) ON public.admin_users TO service_role;"];
  const identitySql = `-- Managed identity capabilities. Baseline and prior forwards remain immutable.
-- Exact security admission must precede this forward. Column grants are service-only.

-- Reconcile creation writes exactly these columns; every other column keeps its default.
${identityPrivileges[0]}
-- Reconcile and checkout soft-account links set only a still-unset principal reference.
${identityPrivileges[1]}
-- Operator activation inserts exactly these membership columns; is_machine_actor keeps its false default.
${identityPrivileges[2]}
-- Invitation eligibility and conflict checks read the operator address.
${identityPrivileges[3]}
`;
  const addIdentity = (registry: ReviewedForwardRegistry, bytes: string[]) => {
    bytes[4] = identitySql;
    registry.runtimeForwards!.push({ path: identityPath, sha256: sqlSha256(identitySql), functions: [], privileges: [...identityPrivileges] });
  };
  function fixture(edit?: (registry: ReviewedForwardRegistry, bytes: string[]) => void, history: "baseline" | "forward" | null = null, runtime = false, retirePolicies = false, extraFiles: Record<string, string> = {}) {
    const existing = definition("public.catalog_price_setup_preview(p_list uuid, p_variant uuid, p_amount integer)", 1);
    const runtimeFunctions = ["public.admin_clients_search_v3(p_query text, p_page integer, p_page_size integer, p_stage text)", "public.subscription_list_due_for_renewal(p_limit integer, p_as_of timestamp with time zone DEFAULT now())", "public.customer_support_absorb_lead_v1(p_operator uuid, p_customer uuid, p_lead uuid, p_expected text, p_key text, p_now timestamp with time zone)", "public.marketing_rehome_client_lead_v1(p_client uuid, p_now timestamp with time zone DEFAULT NULL::timestamp with time zone)", "public.customer_support_correct_subject_email_v1(p_operator uuid, p_subject uuid, p_expected text, p_new text, p_key text, p_now timestamp with time zone)"];
    const policyTables = ["address_canon_localities", "address_canon_postal_localities", "address_canon_streets", "addresses", "clients", "customer_account_events", "customer_orderer_profiles", "pets"];
    const policySql = retirePolicies ? policyTables.map((table) => `CREATE POLICY admin_all_${table} ON public.${table} TO authenticated USING (true) WITH CHECK (true);`).join("\n") : "";
    const runtimeBaseline = runtime ? runtimeFunctions.map((signature) => definition(signature, 1)).join("\n") + (retirePolicies ? `\n${policySql}` : "") : "";
    const selectedBaseline = (history === "baseline" ? `${baseline}\n${existing}` : baseline) + (runtime ? `\n${runtimeBaseline}` : "");
    const options = { extraFiles: { [MANAGED_BASELINE]: selectedBaseline, ...(history === "forward" ? { "supabase/migrations/20261001000000_existing_function.sql": existing } : {}), ...extraFiles } };
    const sample = syntheticRelease(options);
    const prior = reviewedFunctionDefinitions(Buffer.from(`${baseline}\n${runtimeBaseline}`)), bytes = [...sql];
    const forwards = paths.map((path, index) => ({ path, sha256: sqlSha256(bytes[index]!), functions: [...reviewedFunctionDefinitions(Buffer.from(bytes[index]!))].map(([signature, afterSha256]) => ({ signature, afterSha256, beforeSha256: prior.get(signature) ?? null })) }));
    const registry: ReviewedForwardRegistry = { schemaVersion: 1, baselineSha256: sqlSha256(selectedBaseline), replacementForwards: [forwards[0]!, forwards[2]!], creationForwards: [forwards[1]!] };
    const runtimePath = "supabase/migrations/20261001000004_runtime_readers.sql";
    if (runtime) {
      const privilege = "GRANT SELECT (id,membership_state,role) ON public.admin_users TO service_role;";
      bytes.push("-- Managed runtime capabilities. Baseline and prior forwards remain immutable.\n" + runtimeFunctions.map((signature) => definition(signature, 2, true)).join("\n") + `\n${privilege}`);
      registry.runtimeForwards = [{ path: runtimePath, sha256: sqlSha256(bytes[3]!), functions: [...reviewedFunctionDefinitions(Buffer.from(bytes[3]!))].map(([signature, afterSha256]) => ({ signature, afterSha256, beforeSha256: prior.get(signature)! })), privileges: [privilege] }];
    }
    if (retirePolicies) {
      const forward = registry.runtimeForwards![0]!;
      const definitions = reviewedPolicyDefinitions(Buffer.from(policySql));
      forward.retiredPolicies = policyTables.map((table) => ({ table, name: `admin_all_${table}`, beforeSha256: definitions.get(`${table}.admin_all_${table}`)! }));
      bytes[3] = policyTables.map((table) => `DROP POLICY admin_all_${table} ON public.${table};`).join("\n") + `\n${bytes[3]}`;
      forward.sha256 = sqlSha256(bytes[3]!);
    }
    edit?.(registry, bytes);
    sample.apply({ [REVIEWED_FORWARD_PATH]: json(registry) });
    const approval = sample.commit("Separate reviewed control");
    const change = Object.fromEntries(paths.map((path, index) => [path, bytes[index]!]));
    if (runtime) change[runtimePath] = bytes[3]!;
    if (bytes[4] !== undefined) change[identityPath] = bytes[4];
    return { ...sample, approval, registry, change };
  }
  const gates = (sample: ReturnType<typeof fixture>, head: string) => [
    () => assertAppendOnlyMigrationHistory(sample.repo, sample.approval, head),
    () => assertDescendantSourceRelease(sample.repo, sample.rootCommit, head),
  ];
  return { functions, definition, baseline, paths, sql, identityPath, identityPrivileges, identitySql, addIdentity, fixture, gates };
}
