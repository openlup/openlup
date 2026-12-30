import { execFileSync } from 'node:child_process';
import { accessSync, appendFileSync, constants, globSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { env as processEnvironment } from 'node:process';
import { pathToFileURL } from 'node:url';
import { CONTROL_POSTGRES_SUITES, PG_SUITE_CLOSURES_PATH, readPgSuiteClosures } from './agent-review-registry.mjs';

// Inputs are plain prefixes or exact files, plus the PACKAGES_NON_DOC sentinel
// ('packages/@non-doc') which matches everything under packages/ except
// packages/core/docs/**/*.md. An entry ending in '/' covers that directory and
// everything below it (dot files included); any other entry is one exact file.
// Glob matching is deliberately avoided: its '*' and '**' skip dot segments.
// Broad shared triggers: every non-doc root file, every dot-prefixed segment
// anywhere (.github, .npmignore, .env...), every non-allowlisted file under
// scripts/ (fail-closed: runners, Docker, builds, fixtures, package scripts,
// migration helpers, preflight, oss-* and unknown scripts all bail out), and
// test setup.
export const SHARED_INPUTS = ['tests/setup/', 'src/test/',
  'src/checkout/machine/commerceRequestCache.ts',
  'config/vitest-unit-pure-exclude.json'];

// Explicit fail-closed allowlist for files under scripts/ that do NOT trigger
// the global bailout:
// - Tier A: scripts/**/*.test.* and scripts/**/*.spec.* (script test files).
// - Tier B: NON_BAILOUT_SCRIPTS below — leaf/CLI/guard scripts proven by the
//   AST exemption-safety guard in scripts/ci-test-scope.test.ts to have every
//   TOOLING_INPUTS consumer declare them explicitly.
// Any other path under scripts/ (including every new/unknown script) fails
// closed and runs the complete suite.
const SCRIPT_TEST_FILE = /^scripts\/.+\.(?:test|spec)\.[cm]?[jt]sx?$/u;
export const NON_BAILOUT_SCRIPTS = [
  'scripts/ast-grep/',
  'scripts/ci-artifact-zip.mjs',
  'scripts/agent-review-queue-source.mjs',
  'scripts/public-ci-reuse.mjs',
  'scripts/merge-queue-check-arm.mjs',
  'scripts/ci-receipt-rerun.mjs',
  'scripts/ci-timing-readout.mjs',
  'scripts/agent-review-queue.mjs',
  'scripts/agent-review-queue-planner.mjs',
  'scripts/merge-queue-churn.mjs',
  'scripts/public-ci-dependencies.mjs',
  'scripts/public-ci-neutrality.mjs',
  'scripts/public-claims.mjs',
  'scripts/dco-signoff-check.ts',
  'scripts/affected-tests.mjs',
  'scripts/affected-tests/',
  'scripts/verification-plan.mjs',
  'scripts/verify-local.mjs',
  'scripts/test-hosted.mjs',
  'scripts/workflow-jobs.ts',
  'scripts/agent-ci-diagnose.ts',
  'scripts/agent-ci-queued-diagnose.ts',
  'scripts/agent-context/evaluate.mjs',
  'scripts/agent-context/matrix-exit.mjs',
  'scripts/harness/',
];
export const PACKAGE_DOC_MD = /^packages\/core\/docs\/.+\.md$/u;
export const PACKAGES_NON_DOC = 'packages/@non-doc';
const coversInput = (input, path) => (input === PACKAGES_NON_DOC
  ? path.startsWith('packages/') && !PACKAGE_DOC_MD.test(path)
  : input.endsWith('/') ? path === input || path.startsWith(input) : path === input);
export function isGlobalBailoutScript(path) {
  if (!path.startsWith('scripts/')) return false;
  if (SCRIPT_TEST_FILE.test(path)) return false;
  return !NON_BAILOUT_SCRIPTS.some(entry => coversInput(entry, path));
}

// Root-level documentation files that do not affect build/test configuration
// and therefore do not trigger the global root-file bailout. Unlisted doc and
// policy checks always run; bounded doc tests declare ROOT_DOC_FILES below.
export const ROOT_DOC_FILES = [
  'README.md',
  'AGENTS.md',
  'CONTRIBUTING.md',
  'SECURITY.md',
  'GOVERNANCE.md',
  'CHANGELOG.md',
];
const ROOT_DOC_SET = new Set(ROOT_DOC_FILES);

// Only bounded fixtures belong here. Inputs are relative to the checkout;
// every row also has SHARED_INPUTS. Package rows conservatively include all
// packages (exports, builds, packs, manifests and package documentation).
// Session decision tables are unlisted and always run; they do not scan the
// repository. Source-preview, neutrality and published-tree tests remain unlisted
// for their repository-wide policy/inventory or removal-marker scans.
// Review each row against every actual repository read in its import closure;
// see CONTRIBUTING.md#extend-tooling-selection-conservatively.
// Keep scripts/packages/platform-agent-guide.test.ts unlisted: it always runs outbox/platform docs:check.
// Keep scripts/agent-review-derived.test.ts and scripts/agent-review-derived-{carriers,notes,slots}.test.ts unlisted: they run Docker-free derived landing checks and readDocumentationState over all tracked paths.
// Keep scripts/preflight-integration.test.ts and scripts/preflight-integration-{cold-api,settings-cold,settings}.test.ts unlisted: they clone HEAD and run full-repo preflight -- --fast (publication, neutrality, ast-grep, filewide-ignore and guide-check tree scans).
// Keep scripts/packages/generate-release-bom.test.ts unlisted: it scans every *.md file anywhere in the repository.
const NATIVE_STORE_CATALOG_SHARED_INPUTS = [
  'tests/postgres/nativeStoreForwardCatalog.shared.ts',
  'tests/helpers/issuedPlatformCatalog.ts',
  'tests/helpers/postgresContainer.ts',
  'config/ci-images.json',
  'config/reviewed-platform-forwards.json',
  'config/platform-migration-manifest.json',
  'db/platform/migrations/',
  'packages/core/src/platform-runtime/',
  'packages/platform/src/_internal/pgErrorListener.ts',
  'packages/platform/src/_internal/pgLoader.ts',
  'packages/platform/src/migrations/',
  'server/adapters/postgres/migrationRunner.ts',
  'server/adapters/postgres/qualifiedInstall.ts',
  'server/adapters/postgres/selectedCatalogProjection.ts',
];
const QUEUE_SOURCE_SCRIPTS = ['scripts/ci-artifact-zip.mjs', 'scripts/agent-review-queue-source.mjs'];
const AGENT_REVIEW_QUEUE_SCRIPTS = [
  ...QUEUE_SOURCE_SCRIPTS,
  'scripts/agent-review-queue.mjs',
  'scripts/ci-receipt-rerun.mjs',
  'scripts/dco-signoff-check.ts',
];
const PACKAGE_MANIFESTS = [
  'packages/core/package.json',
  'packages/outbox/package.json',
  'packages/platform/package.json',
  'packages/ui/package.json',
];
const PACKAGE_SRC_DIRS = [
  'packages/core/src/',
  'packages/outbox/src/',
  'packages/platform/src/',
  'packages/ui/src/',
];
// Conservative base closure for PostgreSQL suites. Deliberately omits the broad
// `tests/postgres/` directory prefix so editing one PostgreSQL test retains only
// itself (and editing a helper under `tests/postgres/` retains only the suites
// whose AST closure depends on it). Every entry is audited by the TypeScript AST
// closure guard in scripts/ci-test-scope.test.ts.
const PG_BASE_INPUTS = [
  'config/ci-images.json',
  'config/platform-migration-manifest.json',
  'config/reviewed-platform-forwards.json',
  'db/platform/migrations/',
  PACKAGES_NON_DOC,
  'server/',
  'tests/helpers/',
];
export const PG_AXES = {
  '@api': ['api/'],
  '@catalogPacks': ['examples/catalog-packs/'],
  '@dataDoc': ['docs/platform/DATA_AND_MIGRATIONS.md'],
  '@examples': ['examples/'],
  '@identityTests': ['tests/identity/'],
  '@managedCompat': ['supabase/', 'config/ci-postgres-packages.json', 'tests/postgres/managed-compat/'],
  '@mcp': ['mcp/'],
  '@src': ['src/'],
  '@starter': ['examples/neutral-store/'],
};
export const POSTGRES_SUITE_CLOSURES_PATH = PG_SUITE_CLOSURES_PATH;
export { CONTROL_POSTGRES_SUITES };
const CONTROL_POSTGRES_SUITE_SET = new Set(CONTROL_POSTGRES_SUITES);
export function parsePostgresSuiteClosures(source, {
  controlSuites = CONTROL_POSTGRES_SUITE_SET,
  axes = PG_AXES,
} = {}) {
  return readPgSuiteClosures(source, { controlSuites, validAxes: axes }).closures.suites;
}
export function loadPostgresSuiteClosures(
  pathOrOptions = new URL(`../${POSTGRES_SUITE_CLOSURES_PATH}`, import.meta.url),
  maybeOptions = undefined,
) {
  const isOptions = Boolean(pathOrOptions && typeof pathOrOptions === 'object' && !(pathOrOptions instanceof URL));
  const target = isOptions ? new URL(`../${POSTGRES_SUITE_CLOSURES_PATH}`, import.meta.url) : pathOrOptions;
  const options = isOptions ? pathOrOptions : maybeOptions;
  return parsePostgresSuiteClosures(readFileSync(target, 'utf8'), options);
}
const postgresSuiteInputs = (testPath, extras = []) => [
  ...PG_BASE_INPUTS,
  testPath,
  ...extras.flatMap(entry => PG_AXES[entry] ?? [entry]),
];
const STATIC_TOOLING_INPUTS = {
  'scripts/agent-review-derived-inventory.test.ts': [
    'db/platform/migrations/',
    'packages/',
    'config/platform-migration-manifest.json',
    'config/reviewed-platform-forwards.json',
    'config/openlup-publication-catalog.json',
    'config/openlup-packages.json',
    'config/ci-images.json',
    'config/doc-routing.json',
    'docs/platform/SOURCE_MAP.md',
    'src/lib/coreDomains.ts',
    'tests/postgres/current-installation-inventory.json',
    'tests/helpers/postgresContainer.ts',
    'server/adapters/postgres/',
  ], // Real Docker landing:merge + installation-inventory-refresh.ts witness (builds core/outbox/platform, syncs SQL/source-map, refreshes 5 PG inventories).
  'scripts/agent-review-derived-reslot-overlap.test.ts': [
    'db/platform/migrations/',
    'supabase/migrations/',
    'packages/',
    'config/platform-migration-manifest.json',
    'config/reviewed-platform-forwards.json',
    'config/openlup-publication-catalog.json',
    'config/openlup-packages.json',
    'config/ci-postgres-suite-closures.json',
    'config/vitest-shard-weights.json',
    'docs/platform/AGENT_GUIDE.md',
    'tests/postgres/current-installation-inventory.json',
    'README.md',
    'CONTRIBUTING.md',
    'AGENTS.md',
  ], // Projected read-tree --empty Git fixture retaining only explicit SQL, registry, package and doc-pointer inputs.
  'scripts/agent-review-queue.test.ts': [...AGENT_REVIEW_QUEUE_SCRIPTS, 'scripts/agent-review-queue-planner.mjs', 'scripts/merge-queue-check-arm.mjs', 'scripts/merge-queue-churn.mjs'], // Synthetic Git repositories and recorded transport.
  'scripts/agent-review-gate.test.ts': [...AGENT_REVIEW_QUEUE_SCRIPTS], // Real-Git witnesses of the session CLI and hosted admission.
  'scripts/agent-review-registry.test.ts': ['config/ci-postgres-suite-closures.json', 'config/openlup-publication-catalog.json', 'config/vitest-shard-weights.json', 'packages/platform/test/packageBoundary.test.ts', ...AGENT_REVIEW_QUEUE_SCRIPTS], // Closed-registry union and review-economy fixtures reading REGISTRY_PATHS.
  'scripts/public-ci-reuse.test.ts': [...QUEUE_SOURCE_SCRIPTS,'scripts/public-ci-reuse.mjs', 'scripts/public-ci-dependencies.mjs', 'scripts/public-ci-neutrality.mjs'], // Recorded workflow/job/artifact responses and sensitive-path guard.
  'scripts/documentation-cli.test.ts': ['examples/neutral-store/package.json', ...PACKAGE_MANIFESTS, 'packages/core/scripts/', ...ROOT_DOC_FILES], // Copies CLI closure, package execution surfaces and validates root docs.
  'scripts/pgtap-parity.test.ts': [], // Pure TAP/row-diff/sabotage/executable unit fixtures.
  'scripts/qualified-migration-admission.test.ts': ['config/reviewed-platform-forwards.json', 'db/platform/migrations/', ...AGENT_REVIEW_QUEUE_SCRIPTS], // Qualified installation admission pins and issued SQL preimages.
  'scripts/reviewed-batch-forward.test.ts': ['config/reviewed-platform-forwards.json', 'config/platform-migration-manifest.json', 'db/platform/migrations/', 'supabase/migrations/', 'packages/platform/sql/', ...AGENT_REVIEW_QUEUE_SCRIPTS, 'scripts/source-preview-release.test.ts'], // Historical batch/M09-M12 forward pinning and co-located admission checks.
  'scripts/reviewed-native-store-forward.test.ts': ['config/reviewed-platform-forwards.json', 'config/platform-migration-manifest.json', 'db/platform/migrations/', 'docs/platform/DATA_AND_MIGRATIONS.md', 'tests/helpers/issuedPlatformCatalog.ts', ...AGENT_REVIEW_QUEUE_SCRIPTS], // Native-store forward classifier, issued prefix pins and control/guard-catalog doc checks.
  'scripts/sql-admit.test.ts': ['config/reviewed-platform-forwards.json', ...AGENT_REVIEW_QUEUE_SCRIPTS], // Synthetic Git fixtures reading the committed forward registry and scripts/ admission rules.
  'scripts/ast-grep/check-filewide-ignore.test.ts': ['scripts/ast-grep/'], // Fixture source; actual rules under scripts/ast-grep/.
  'scripts/ast-grep/rule-tests/portable-no-industry-contracts.test.ts': ['scripts/ast-grep/'], // Fixture source and rules.
  'scripts/packages/distribution-cli-proof-unit.test.ts': ['packages/', 'examples/neutral-store/', 'config/openlup-packages.json', 'config/ci-images.json'], // Pure unit/AST/mock proofs for distribution-cli-proof and starter-reconcile.
  'scripts/packages/distribution-cli-proof-upgrades.test.ts': ['packages/', 'examples/neutral-store/', 'config/openlup-packages.json', 'config/ci-images.json', 'docs/platform/DEVELOPMENT_AND_RELEASE.md'], // Retained unpublished candidate pack and qualification proofs.
  'scripts/packages/distribution-cli-proof.test.ts': ['packages/', 'examples/neutral-store/', 'config/openlup-packages.json', 'config/ci-images.json'], // Starter upgrade/extraction proof, CLI and candidate packs.
  'scripts/packages/distribution-cli-settings.test.ts': ['packages/', 'examples/neutral-store/', 'config/openlup-packages.json', 'config/ci-images.json', 'tests/helpers/packWorkspaceTarball.ts'], // Starter settings discovery/upgrade/MCP proofs and packed platform binary.
  'scripts/packages/eslint-import-map.test.ts': [...PACKAGE_MANIFESTS, ...PACKAGE_SRC_DIRS, 'src/', 'server/'], // Config reads workspace exports and domain directories.
  'scripts/packages/guide-tutorial.test.ts': ['packages/core/docs/guide/start/tutorial.md'], // Reads packages/core/docs/guide/start/tutorial.md plus temp fixtures.
  'scripts/packages/outbox-consumer-proof.test.ts': ['packages/', 'server/runtime/outbox/', 'config/openlup-packages.json', 'config/ci-images.json', 'tests/helpers/packWorkspaceTarball.ts'], // Actual config, image pins, packs, smoke scripts and reference wiring.
  'scripts/packages/package-manifest-policy.test.ts': ['packages/', 'config/openlup-packages.json'], // Actual config, core exports and root tsconfigs.
  'scripts/packages/package-release.test.ts': ['packages/core/scripts/'], // Release module mutations and synthetic Git fixtures.
  'scripts/packages/package-size-policy.test.ts': ['packages/', 'config/openlup-packages.json'], // Actual config, npm packs/browser entries and budgets.
  'scripts/packages/package-tarball-gate.test.ts': ['packages/'], // Tarball and attestation fixtures.
  'scripts/packages/packages-check.test.ts': ['packages/', 'config/openlup-packages.json'], // Actual manifest-only check plus cold fixture builds.
  'scripts/packages/pack-manifest-input.test.ts': [], // Pure synthetic pack/hash and isolation fixtures.
  'scripts/packages/platform-cold-consumer.test.ts': ['packages/', 'tests/helpers/packWorkspaceTarball.ts'], // Actual wrapper, synthetic consumers and compiler.
  'scripts/packages/platform-cold-consumer-domains.test.ts': ['packages/', 'tests/helpers/packWorkspaceTarball.ts'], // Actual wrapper, synthetic consumers and compiler.
  'scripts/packages/platform-cold-consumer-rp2.test.ts': ['packages/', 'tests/helpers/packWorkspaceTarball.ts'], // Actual wrapper, synthetic consumers and compiler.
  'scripts/packages/reference-delegation-consumer.test.ts': ['packages/', 'tests/helpers/packWorkspaceTarball.ts'], // Packs core/platform tarballs and proves isolated delegation consumer.
  'scripts/packages/release-bump.test.ts': ['packages/'], // Reads packages/core/docs/guide/upgrade/v1-3-0.md plus synthetic manifests/locks/changelogs.
  'scripts/packages/release-docs-pass.test.ts': ['packages/core/scripts/'], // Synthetic Git fixtures, fixed release tags and core documentation-contract/consumer-audit helpers.
  'scripts/packages/release-gate.test.ts': ['packages/core/scripts/release-npm-checks.ts'], // Gate mutations, Git and recorded API fixtures.
  'scripts/packages/release-workflow-authenticity.test.ts': [], // Workflow controls under .github/ (already global bailout) and scripted fixtures.
  'scripts/packages/required-package-gates.test.ts': ['packages/core/package.json', 'packages/core/scripts/build-if-missing.ts'], // Cold build/API/consumer fixtures copying core build helper.
  'scripts/packages/set-release.test.ts': ['packages/core/scripts/'], // Set-module mutations and synthetic release fixtures.
  'scripts/packages/starter-carrier.test.ts': ['examples/neutral-store/', 'scripts/packages/', 'config/openlup-packages.json', ...PACKAGE_MANIFESTS], // Extracts fixture trees with the current extractor; checks every committed carrier.
  'tests/postgres/nativeStoreForwardCatalog.serviceRole.test.ts': ['tests/postgres/nativeStoreForwardCatalog.serviceRole.test.ts', ...NATIVE_STORE_CATALOG_SHARED_INPUTS], // Real PostgreSQL native-store catalog witness (with service_role).
  'tests/postgres/nativeStoreForwardCatalog.noServiceRole.test.ts': ['tests/postgres/nativeStoreForwardCatalog.noServiceRole.test.ts', ...NATIVE_STORE_CATALOG_SHARED_INPUTS], // Real PostgreSQL native-store catalog witness (without service_role).
  'tests/postgres/reviewedBatchForwards.test.ts': [
    'tests/postgres/reviewedBatchForwards.test.ts',
    'tests/postgres/reviewedBatchCatalog.ts',
    'tests/postgres/subscriptionNativeFixture.ts',
    'tests/postgres/managed-compat/',
    'tests/helpers/postgresContainer.ts',
    'tests/helpers/pgTemplateBroker.ts',
    'tests/helpers/managedCompatPostgres.ts',
    'tests/helpers/fulfillmentNative.ts',
    'config/ci-images.json',
    'config/ci-postgres-packages.json',
    'config/reviewed-platform-forwards.json',
    'config/platform-migration-manifest.json',
    'db/platform/migrations/',
    'supabase/',
    'packages/',
    'server/adapters/postgres/migrationRunner.ts',
    'server/adapters/postgres/qualifiedInstall.ts',
    'server/adapters/postgres/selectedCatalogProjection.ts',
    'src/domains/commerce/offerAvailability.ts',
  ], // Real PostgreSQL native/managed batch catalog gate, compat harness and inventory/offer witnesses.
  'tests/postgres/subscriptionExactInstallation.test.ts': postgresSuiteInputs('tests/postgres/subscriptionExactInstallation.test.ts', [
    'tests/postgres/current-installation-inventory.json',
    'tests/postgres/nativeStoreForwardCatalog.shared.ts',
  ]), // Real PostgreSQL exact installation matrix control (in NATIVE_CATALOG_CONTROLS).
};
const loadedPostgresSuiteClosures = Object.fromEntries(
  Object.entries(loadPostgresSuiteClosures()).map(([testPath, extras]) => [testPath, postgresSuiteInputs(testPath, extras)]),
);
for (const testPath of Object.keys(loadedPostgresSuiteClosures)) {
  if (Object.hasOwn(STATIC_TOOLING_INPUTS, testPath)) {
    throw new Error(`PostgreSQL suite closure collides with static tooling inputs: ${testPath}`);
  }
}
export const TOOLING_INPUTS = {
  ...STATIC_TOOLING_INPUTS,
  ...loadedPostgresSuiteClosures,
};

const WORKFLOW_PGTAP_INPUTS = [
  'supabase/migrations/',
  'supabase/tests/',
  'tests/postgres/managed-compat/',
  'config/ci-postgres-packages.json',
  'config/ci-images.json',
];
const WORKFLOW_MANAGED_SERVICES_INPUTS = [
  'supabase/migrations/',
  'packages/core/docs/guide/how-to/operate/run-managed-sql-on-plain-postgresql.md',
  'config/managed-restore/',
  'scripts/fixtures/managed-restore/',
  'scripts/managed-restore.mjs',
  'scripts/managed-restore-authority.mjs',
  'scripts/managed-restore-catalog.mjs',
  'scripts/managed-restore-input.mjs',
  'scripts/managed-restore-pg.mjs',
  'scripts/managed-restore-stream.mjs',
  'scripts/managed-restore-target.mjs',
  'scripts/public-ci-managed-services.mjs',
  'config/ci-images.json',
];
// These owned modules are read by the managed client or exposed to the copied unit.
export const OWNED_FILES = /** @type {const} */ ([
  'examples/neutral-store/owned/acquisition-addresses.ts',
  'examples/neutral-store/owned/brief.ts',
  'examples/neutral-store/owned/brief-store.ts',
  'examples/neutral-store/owned/copy.ts',
  'examples/neutral-store/owned/editor-copy.ts',
  'examples/neutral-store/owned/fragments.ts',
  'examples/neutral-store/owned/market.config.ts',
  'examples/neutral-store/owned/quote-copy.ts',
  'examples/neutral-store/owned/quote.config.ts',
  'examples/neutral-store/owned/renewal-copy.ts',
  'examples/neutral-store/owned/renewal.config.ts',
  'examples/neutral-store/owned/store.config.ts',
  'examples/neutral-store/owned/subscription-editing.ts',
]);
// These augment the generated declarations but are not browser entry points.
export const DECLARATION_INPUTS = /** @type {const} */ ([
  'examples/neutral-store/owned/operation-types.ts',
  'examples/neutral-store/owned/host-mount.ts',
]);
// The shipped HTML pages enter the checked JS/TS trees through these modules.
export const CLIENT_HTML_ENTRIES = {
  'index.html': '/src/public-reference/main.tsx',
  'examples/neutral-store/index.html': '/client/main.ts',
  'examples/neutral-store/templates/owned-client/unit/index.html': '/src/main.tsx',
  'examples/storefront-fixture-ui/index.html': '/main.jsx',
  'examples/storefront-fixture-ui/blocks/index.html': '/src/main.tsx',
};
// These example servers retain the installed-browser lanes without a reference build.
export const EXAMPLE_SERVER_FILES = /** @type {const} */ ([
  'examples/neutral-store/templates/owned-client/unit/src/entry-server.tsx',
  'examples/storefront-fixture-ui/blocks/src/entry-server.tsx',
  'examples/storefront-fixture-ui/exclusive-fixture-host.js',
]);
export const CLIENT_DECLARATION_INPUTS = [
  ...Object.keys(CLIENT_HTML_ENTRIES),
  'examples/neutral-store/browser/card-payment-element.ts',
  ...OWNED_FILES, ...DECLARATION_INPUTS,
  'scripts/ci-test-scope.mjs',
  'examples/neutral-store/tsconfig.json',
  'examples/neutral-store/tsconfig.client-types.json',
  'examples/neutral-store/skeleton-extract.mjs',
  'examples/neutral-store/client-unit.mjs',
];
const WORKFLOW_REFERENCE_BUILD_INPUTS = [
  ...CLIENT_DECLARATION_INPUTS,
  'examples/neutral-store/fixture-browser/',
  'examples/neutral-store/package.json',
  'examples/neutral-store/client/',
  'examples/neutral-store/shared/',
  'examples/neutral-store/templates/',
  'examples/storefront-fixture-ui/',
  'scripts/check-client-secret-boundary.ts',
  'src/',
  'server/',
  'api/',
  PACKAGES_NON_DOC,
  'public/',
  'config/',
];
const WORKFLOW_PACKAGE_GATES_INPUTS = [
  'packages/',
  'examples/neutral-store/',
  'db/platform/migrations/',
  'server/',
  'docs/platform/communications-conformance.mjs',
  'config/openlup-packages.json',
  'config/ci-images.json',
  'config/platform-migration-manifest.json',
  'config/reviewed-platform-forwards.json',
  'config/environment-variables.json',
  'config/documentation-guide-allowlist.json',
  'tests/helpers/postgresContainer.ts',
  'AGENTS.md',
];
// The lookup matrix runs against the shared cold pack; a matrix-only change
// packs the candidate and runs lookup-matrix without rerunning install-packages.
const WORKFLOW_LOOKUP_MATRIX_INPUTS = [
  'scripts/agent-context/evaluate.mjs',
  'scripts/agent-context/matrix-exit.mjs',
];
// S3 conformance (`server/adapters/s3/objectStorageConformance.test.ts`) runs
// via `npm run test:hosted` -> `pretest` (`build-packages-incremental.mjs`)
// against VersityGW using `@openlup/platform/{composition,kernel,portability}`
// and `server/adapters/s3/transferObjectSource.ts`.
export const WORKFLOW_BLOB_S3_INPUTS = [
  'server/adapters/s3/',
  'packages/platform/src/',
  'packages/platform/package.json',
  'packages/platform/tsconfig.build.json',
  'packages/core/src/',
  'packages/core/package.json',
  'packages/core/tsconfig.build.json',
  'packages/outbox/src/',
  'packages/outbox/package.json',
  'packages/outbox/tsconfig.build.json',
  'scripts/test-hosted.mjs',
  'tests/helpers/postgresContainer.ts',
  'config/ci-images.json',
];
const WORKFLOW_INSTALL_BROWSER_INPUTS = [
  PACKAGES_NON_DOC,
  'packages/core/docs/guide/how-to/build/customize-the-starter.md',
  'examples/neutral-store/',
  'examples/storefront-fixture-ui/',
  'config/openlup-packages.json',
  'config/ci-images.json',
  'tests/helpers/postgresContainer.ts',
  'tests/postgres/m14ReleasedSchemaUpgrade.proof.ts',
  'tests/postgres/m14ReleasedSchemaUpgradeChild.ts',
];
export const ALL_WORKFLOW_SCOPES_TRUE = Object.freeze({
  run_pgtap: true,
  run_managed_services: true,
  run_reference_build: true,
  run_package_gates: true,
  run_blob_s3: true,
  run_install_browser: true,
  run_install_pack: true,
});

const hasInvalidPath = changedPaths => !Array.isArray(changedPaths) || changedPaths.some(path => typeof path !== 'string'
  || !path || path.startsWith('/') || path.split('/').includes('..') || path.includes('\\'));
const hasGlobalBailout = changedPaths => changedPaths.some(path => (!path.includes('/') && !ROOT_DOC_SET.has(path))
  || path.split('/').some(segment => segment.startsWith('.'))
  || isGlobalBailoutScript(path)
  || SHARED_INPUTS.some(input => coversInput(input, path)));

export function excludedToolingTests(changedPaths) {
  if (hasInvalidPath(changedPaths) || hasGlobalBailout(changedPaths)) return [];
  const touched = inputs => changedPaths.some(path => inputs.some(input => coversInput(input, path)));
  return Object.entries(TOOLING_INPUTS)
    .filter(([test, inputs]) => !touched([test, ...inputs]))
    .map(([test]) => test).sort();
}

export function workflowScopeFromPaths(changedPaths, { hasDeletion = false } = {}) {
  if (hasInvalidPath(changedPaths) || changedPaths.length === 0 || hasGlobalBailout(changedPaths)) {
    return { ...ALL_WORKFLOW_SCOPES_TRUE };
  }
  const touched = inputs => changedPaths.some(path => inputs.some(input => coversInput(input, path)));
  const run_pgtap = touched(WORKFLOW_PGTAP_INPUTS);
  const run_managed_services = touched(WORKFLOW_MANAGED_SERVICES_INPUTS);
  const run_reference_build = changedPaths.some(path => !EXAMPLE_SERVER_FILES.includes(path)
    && WORKFLOW_REFERENCE_BUILD_INPUTS.some(input => coversInput(input, path)));
  // Deleting or renaming any tracked file (reported as D under --no-renames) can
  // break repository-link existence checks in packages/core docs:check.
  const run_package_gates = hasDeletion || touched(WORKFLOW_PACKAGE_GATES_INPUTS);
  const run_blob_s3 = touched(WORKFLOW_BLOB_S3_INPUTS);
  const run_install_browser = touched(WORKFLOW_INSTALL_BROWSER_INPUTS);
  const run_install_pack = run_package_gates || run_install_browser || touched(WORKFLOW_LOOKUP_MATRIX_INPUTS);
  return { run_pgtap, run_managed_services, run_reference_build, run_package_gates, run_blob_s3, run_install_browser, run_install_pack };
}

const isExecutableFile = candidate => {
  try {
    accessSync(candidate, constants.X_OK);
    return statSync(candidate).isFile();
  } catch {
    return false;
  }
};

// Prefer the fixed system Git binary with a locked PATH so a writable PATH
// entry cannot substitute a fake git on standard runners; fall back to PATH
// resolution on setups (e.g. Homebrew/Nix) where /usr/bin/git is absent.
export function resolveGitExecutable({
  preferred = '/usr/bin/git',
  pathValue = processEnvironment.PATH ?? '',
  isExecutable = isExecutableFile,
} = {}) {
  if (preferred && isExecutable(preferred)) return { binary: preferred, path: '/usr/bin:/bin' };
  for (const directory of pathValue.split(delimiter).filter(Boolean)) {
    const candidate = join(directory, 'git');
    if (isExecutable(candidate)) return { binary: candidate, path: pathValue };
  }
  return { binary: 'git', path: pathValue };
}

const runGit = (cwd, args) => {
  const { binary, path } = resolveGitExecutable();
  return execFileSync(binary, args, { cwd, encoding: 'utf8',
    timeout: 30_000, maxBuffer: 16 * 1024 * 1024, env: { ...processEnvironment, PATH: path } });
};

function resolveEventMergeBase({ eventName, event, cwd = process.cwd(), git = args => runGit(cwd, args) }) {
  const base = eventName === 'pull_request' ? event?.pull_request?.base?.sha
    : eventName === 'merge_group' ? event?.merge_group?.base_sha : undefined;
  if (!/^[a-f0-9]{40}$/u.test(base ?? '')) return null;
  const fork = git(['merge-base', 'HEAD', base]).trim();
  if (!/^[a-f0-9]{40}$/u.test(fork)) return null;
  return { fork, git };
}

function readEventDiffPaths(options) {
  try {
    const resolved = resolveEventMergeBase(options);
    if (!resolved) return null;
    const diff = resolved.git(['diff', '--no-renames', '--name-only', '-z', resolved.fork, 'HEAD', '--']);
    if (diff && !diff.endsWith('\0')) return null;
    return diff.split('\0').filter(Boolean);
  } catch {
    return null; // Missing history, malformed metadata and Git errors fail closed.
  }
}

function readEventDiffWithStatus(options) {
  try {
    const resolved = resolveEventMergeBase(options);
    if (!resolved) return null;
    const diff = resolved.git(['diff', '--no-renames', '--name-status', '-z', resolved.fork, 'HEAD', '--']);
    if (!diff) return { paths: [], hasDeletion: false };
    if (!diff.endsWith('\0')) return null;
    const tokens = diff.slice(0, -1).split('\0');
    if (tokens.length % 2 !== 0) return null;
    const paths = [];
    let hasDeletion = false;
    for (let index = 0; index < tokens.length; index += 2) {
      const status = tokens[index];
      const path = tokens[index + 1];
      if (!/^[AMDT]$/u.test(status) || !path) return null;
      if (status === 'D') hasDeletion = true;
      paths.push(path);
    }
    return { paths, hasDeletion };
  } catch {
    return null; // Missing history, malformed metadata and Git errors fail closed.
  }
}

// HEAD is the checked-out candidate, including GitHub's PR merge commit. Diff
// against its merge-base with the event's exact base, never a moving branch.
// --no-renames reports both old and new names, so moving an input triggers it.
export function scopeFromEvent(options) {
  const paths = readEventDiffPaths(options ?? {});
  return paths ? excludedToolingTests(paths) : [];
}

export function workflowScopeFromEvent(options) {
  const diff = readEventDiffWithStatus(options ?? {});
  return diff ? workflowScopeFromPaths(diff.paths, { hasDeletion: diff.hasDeletion }) : { ...ALL_WORKFLOW_SCOPES_TRUE };
}

// Include staged and unstaged paths separately: an index change can be undone
// in the working file while still being part of the contributor's pending work.
export function scopeFromLocal({ base = 'origin/main', cwd = process.cwd(), git = args =>
  runGit(cwd, args) } = {}) {
  try {
    const fork = git(['merge-base', 'HEAD', base]).trim();
    if (!/^[a-f0-9]{40}$/u.test(fork)) return [];
    const outputs = [
      git(['diff', '--no-renames', '--name-only', '-z', fork, 'HEAD', '--']),
      git(['diff', '--no-renames', '--name-only', '-z', '--cached', '--']),
      git(['diff', '--no-renames', '--name-only', '-z', '--']),
      git(['ls-files', '--others', '--exclude-standard', '-z']),
    ];
    if (outputs.some(diff => diff && !diff.endsWith('\0'))) return [];
    return excludedToolingTests(outputs.flatMap(diff => diff.split('\0').filter(Boolean)));
  } catch {
    return []; // A partial diff is never enough evidence to exclude a test.
  }
}

// Package suites already executed in full (with V8 coverage) by install-packages
// when run_package_gates == 'true'. Returning exact repository-relative paths
// keeps vitest.config.ts's exact-path exclusion validation intact.
export const PACKAGE_GATE_DEDUP_PATTERNS = [
  'packages/outbox/test/**/*.{test,spec}.ts',
  'packages/platform/test/**/*.{test,spec}.ts',
];

export function packageGateCoveredTests({ cwd = process.cwd() } = {}) {
  const files = globSync(PACKAGE_GATE_DEDUP_PATTERNS, {
    cwd,
    exclude: ['**/node_modules/**'],
  });
  return [...new Set(files.map(file => file.replaceAll('\\', '/')))]
    .filter(file => !file.startsWith('/') && !file.split('/').includes('..') && !/[*?{}]/u.test(file))
    .sort();
}

export function writeTestScope({ output, eventName, eventPath, base, cwd, dedupPackageTests = false } = {}) {
  // Clear a previous selection first. An unreadable event must not reuse it.
  writeFileSync(output, '');
  let excluded = [];
  try {
    excluded = base !== undefined || (!eventName && !eventPath)
      ? scopeFromLocal({ base, cwd })
      : scopeFromEvent({ eventName, event: JSON.parse(readFileSync(eventPath, 'utf8')), cwd });
  } catch { /* No exclusions on any event-read/selection error. */ }
  const toolingCount = excluded.length;
  let dedupedCount = 0;
  if (dedupPackageTests) {
    try {
      const covered = packageGateCoveredTests({ cwd });
      dedupedCount = covered.length;
      excluded = [...new Set([...excluded, ...covered])].sort();
    } catch { /* Fail closed: run package tests in root shards if discovery fails. */ }
  }
  writeFileSync(output, excluded.length ? `${excluded.join('\n')}\n` : '');
  const scopeLabel = base ?? eventName ?? 'origin/main';
  console.log(
    dedupedCount
      ? `Test scope: ${excluded.length} test files excluded (${scopeLabel}; ${toolingCount} bounded tooling, ${dedupedCount} package-gate tests deduplicated).`
      : `Test scope: ${excluded.length} bounded tooling files excluded (${scopeLabel}).`,
  );
  return excluded;
}

export function writeWorkflowScope({ output, eventName, eventPath, cwd } = {}) {
  let scope = { ...ALL_WORKFLOW_SCOPES_TRUE };
  try {
    if (eventName && eventPath) {
      scope = workflowScopeFromEvent({ eventName, event: JSON.parse(readFileSync(eventPath, 'utf8')), cwd });
    }
  } catch { /* Fail closed to running every workflow lane on any read/selection error. */ }
  const lines = [
    `run_pgtap=${scope.run_pgtap}`,
    `run_managed_services=${scope.run_managed_services}`,
    `run_reference_build=${scope.run_reference_build}`,
    `run_package_gates=${scope.run_package_gates}`,
    `run_blob_s3=${scope.run_blob_s3}`,
    `run_install_browser=${scope.run_install_browser}`,
    `run_install_pack=${scope.run_install_pack}`,
  ].join('\n');
  if (output) appendFileSync(output, `${lines}\n`);
  console.log(`Workflow scope (${eventName ?? 'unknown'}): ${lines.replaceAll('\n', ', ')}`);
  return scope;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2);
  if (args.length === 1 && args[0] === '--workflow-outputs') {
    writeWorkflowScope({
      output: processEnvironment.GITHUB_OUTPUT,
      eventName: processEnvironment.GITHUB_EVENT_NAME,
      eventPath: processEnvironment.GITHUB_EVENT_PATH,
    });
  } else {
    const valid = args.length === 0 || (args.length === 2 && args[0] === '--base' && args[1] && !args[1].startsWith('-'));
    if (!valid) {
      if (processEnvironment.OPENLUP_VITEST_EXCLUDE_FILE) {
        writeFileSync(processEnvironment.OPENLUP_VITEST_EXCLUDE_FILE, '');
      }
      throw new Error('Usage: node scripts/ci-test-scope.mjs [--base <ref> | --workflow-outputs]');
    }
    const excludeOutput = processEnvironment.OPENLUP_VITEST_EXCLUDE_FILE?.trim();
    if (!excludeOutput) {
      console.error('Missing OPENLUP_VITEST_EXCLUDE_FILE; set it to a writable output path or pass --workflow-outputs.');
      process.exit(2);
    }
    writeTestScope({
      output: excludeOutput,
      base: args[1],
      eventName: processEnvironment.GITHUB_EVENT_NAME,
      eventPath: processEnvironment.GITHUB_EVENT_PATH,
      dedupPackageTests: processEnvironment.OPENLUP_CI_DEDUP_PACKAGE_TESTS === '1',
    });
  }
}
