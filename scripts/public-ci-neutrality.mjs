import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { closeSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, renameSync, rmSync, rmdirSync, unlinkSync, writeFileSync } from "node:fs";
import { Worker, isMainThread, parentPort, workerData } from "node:worker_threads";
import { availableParallelism, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { env as processEnvironment } from "node:process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { DuplicateJsonKeyError, parseStrictJson } from "./oss-strict-json.mts";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const baselinePath = "config/openlup-neutrality-baseline.json";
const hash = (value) => createHash("sha256").update(value).digest("hex");
const blobIdentity = (bytes) => createHash("sha1").update(`blob ${bytes.length}\0`).update(bytes).digest("hex");
const scannerPaths = [
  "packages/core/scripts/neutrality-source-scanner.ts",
  "packages/core/scripts/neutrality-shell-fold.ts",
  "packages/core/scripts/neutrality-tree-counts.ts",
  "packages/ui/smoke/neutrality.ts",
];
// Exact initial counting interfaces, reviewed with this installation. Existing
// matcher and shell-fold bytes must additionally equal the trusted base.
const initialAdapters = {
  "packages/core/scripts/neutrality-tree-counts.ts": "2999eae190b237ababb4ab75a82e9288c58c4b3c",
  "packages/ui/smoke/neutrality.ts": "18a59f35931a273537d02a460e9b0b4b69c02c1f",
};
const categoryPattern = /^(?:brand|legacy-env|ui-(?:[0-9]|1[0-7])|store-[01])$/;
// Store vocabulary of one adopter's domain (store-0, store-1) in Markdown, counted outside the pinned
// scanners, so reader documentation starts and stays at zero. Fragments keep this file free of the
// counted words. Singular and plural count; longer words and identifiers do not.
const storeTerms = [["store-0", "p" + "et"], ["store-1", "do" + "nor"]];
export const storeCategories = storeTerms.map(([category]) => category);
export function storeTermCounts(contents) {
  return Object.fromEntries(storeTerms.flatMap(([category, term]) => {
    const count = [...contents.matchAll(new RegExp(`\\b${term}s?\\b`, "gi"))].length;
    return count ? [[category, count]] : [];
  }));
}
/**
 * A store category that no accepted baseline row carries yet is being introduced: its baseline may be
 * seeded up to the measured base tree, never above it and never from the candidate. Once any row
 * carries the category, it ratchets like every other category.
 */
export function seededIntroductions(increases, parentCounts, measuredBaseRows) {
  const established = new Set(Object.values(parentCounts).flatMap((counts) => Object.keys(counts)));
  return increases.filter((row) => !(storeCategories.includes(row.category) && !established.has(row.category)
    && row.after <= (measuredBaseRows[row.path]?.[row.category] ?? 0)));
}
const record = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const label = (path) => JSON.stringify(path);

// Owner-approved opt-in adapter vocabulary. Only ui-12 is affected; all
// other categories and neutral sources stay checked. Subpath vocabulary outside
// adapter directories is limited to the exact owner-approved files below.
const adapterNames = ["res" + "end", "kla" + "viyo"];
const adapterWord = new RegExp(`\\b${adapterNames[0]}\\b`, "gi");
const adapterPaths = new RegExp(`^packages/platform/(?:src|test)/communications/(?:${adapterNames.join("|")})/`);
const adapterReports = new Set(adapterNames.map((name) => `packages/platform/api/communications-${name}.api.md`));
const adapterLedger = "docs/platform/plans/oss-a1-communications-adapters.md";
const adapterSubpathFiles = new Set([
  "server/runtime/communications/a1ReferenceBinding.ts",
  "server/runtime/communications/a1ReferenceBinding.test.ts",
  "packages/platform/package.json",
  "packages/platform/release-gates.json",
  // owner-approved via #526/#585 (2026-11-07)
  "packages/platform/AGENTS.md",
  "packages/platform/test/packageBoundary.test.ts",
  "config/openlup-publication-catalog.json",
  "packages/platform/CHANGELOG.md",
  "packages/platform/CHANGELOG-HISTORY.md",
  "docs/platform/CANONICAL_CONTRACTS.md",
  "docs/platform/ARCHITECTURE_AND_EXTENSIONS.md",
  adapterLedger,
]);
// Match complete path segments, including installed file paths, but not longer
// or differently cased tokens. ui-12 counts only the first adapter name.
const adapterSubpath = new RegExp(`(?<![\\w-])communications/(?:${adapterNames.join("|")})(?![\\w-])`, "g");
// Coordinator-approved filename and relative-entry tokens remain file-scoped.
const adapterReportFiles = new Set([
  "packages/platform/release-gates.json",
  "config/openlup-publication-catalog.json",
]);
const adapterReportToken = new RegExp(`(?<![\\w.-])communications-(?:${adapterNames.join("|")})\\.api\\.md(?![\\w./-])`, "g");
// Assembled release notes and the machine-derived release index may carry the same adapter identifiers as their inputs.
// The release bump moves older changelog sections verbatim into CHANGELOG-HISTORY.md, so the history keeps the same admission.
const releaseAdapterTokenCarrier = /^packages\/(?:core\/(?:CHANGELOG(?:-HISTORY)?\.md|docs\/guide\/upgrade\/v[0-9-]+\.md|meta\/release-index\.json)|platform\/CHANGELOG(?:-HISTORY)?\.md)$/;
function adapterCarrierTokens(path, contents, subpathFiles, subpath, report) {
  const releaseNotes = releaseAdapterTokenCarrier.test(path);
  if (!releaseNotes && !subpathFiles.has(path) && !/^packages\/platform\/changes\/[^/]+\.md$/.test(path)) return undefined;
  const tokens = [...contents.matchAll(subpath)];
  if (releaseNotes || adapterReportFiles.has(path)) tokens.push(...contents.matchAll(report));
  return tokens;
}

const adapterRelativeEntry = new RegExp(`(?<![\\w./-])\\./(?:${adapterNames.join("|")})/index\\.js(?![\\w./-])`, "g");
// Exact complete cold-proof lines, rather than a file-wide or arbitrary marked
// block exemption. Editing a line requires another explicit policy review.
const coldProofLines = Object.fromEntries(Object.entries({
  "scripts/packages/platform-cold-consumer.ts": [
    "  \"communications/$ADAPTER\",",
    "const adapter = await import(\"@openlup/platform/communications/$ADAPTER\");",
    "    compileConsumer(consumer, [\"communications/$ADAPTER\"], compiler);"
  ],
  "scripts/packages/platform-cold-consumer.test.ts": [
    "  metadata.exports[\"./communications/$ADAPTER\"] = \"./communications/$ADAPTER/index.js\";",
    "  mkdirSync(join(packageRoot, \"communications/$ADAPTER\"), { recursive: true });",
    "  for (const path of [\"$ADAPTER/index.js\", \"emailTransport.js\", \"emailEgress.js\", \"emailObservation.js\", \"deliveryReconciliation.js\"]) {",
    "  const path = join(packageRoot, \"communications/$ADAPTER/index.js\");",
    "it(\"proves the installed $Adapter surface with no SDK/optional peers and only injected IO\", () => {",
    "it(\"refuses extra exports and raw bypass in the installed $Adapter adapter\", () => {"
  ]
}).map(([path, lines]) => [
  path, new Set(lines.map((line) => line.replaceAll("$ADAPTER", adapterNames[0]).replaceAll("$Adapter", "Res" + "end"))),
]));
function allowedAdapterWords(path, contents) {
  // public provider matrix of shipped opt-in adapters requested by the project owner; the same names the package API and README already publish
  if (path === "ROADMAP.md") return Math.min(2, [...contents.matchAll(adapterWord)].length);
  if (adapterPaths.test(path) || adapterReports.has(path) || path === adapterLedger) return [...contents.matchAll(adapterWord)].length;
  const tokens = adapterCarrierTokens(path, contents, adapterSubpathFiles, adapterSubpath, adapterReportToken);
  if (tokens) {
    if (path === "packages/platform/test/packageBoundary.test.ts") tokens.push(...contents.matchAll(adapterRelativeEntry));
    return tokens.reduce((count, [token]) => count + [...token.matchAll(adapterWord)].length, 0);
  }
  const lines = coldProofLines[path];
  if (!lines) return 0;
  return contents.split("\n").filter((line) => lines.has(line)).reduce((count, line) => count + [...line.matchAll(adapterWord)].length, 0);
}

// Owner-approved first-party adoption prose and screenshot references only.
// Complete lines are admitted once at these exact documentation carriers. Code,
// new wording, duplicate lines, other brands and every other category stay checked.
const adoptionLines = new Map(Object.entries({
  "README.md": [
    "Shaped by real subscription-commerce work at [$Adopter](https://$adopter.com/)",
    "OpenLup's development is grounded in [$Adopter](https://$adopter.com/), a D2C",
    "$Adopter also exercises the full first-party adoption loop: changes go through",
    "$Adopter is first-party operating experience. It is not independent-adopter",
    "reference profile reproduces the complete $Adopter application. $Adopter retains",
    "[![$Adopter's English storefront, a first-party D2C application shaped by OpenLup commerce work](docs/platform/assets/$adopter-storefront-en.png)](https://$adopter.com/en)",
    "*$Adopter's English storefront. Application-specific branding and content;"
  ],
  "docs/platform/DOCUMENTATION.md": [
    "The root README uses an actual English-language $Adopter storefront capture at",
    "`docs/platform/assets/$adopter-storefront-en.png`, with a caption distinguishing",
    "The root README's [$Adopter storefront screenshot](assets/$adopter-storefront-en.png)"
  ],
  "config/openlup-publication-catalog.json": [
    "      \"path\": \"docs/platform/assets/$adopter-storefront-en.png\","
  ]
}));
function allowedAdoptionCounts(path, contents, brand) {
  const lines = adoptionLines.get(path);
  if (!lines) return {};
  const display = brand[0].toUpperCase() + brand.slice(1);
  const present = new Set(contents.split("\n"));
  const approved = lines.map((line) => line.replaceAll("$Adopter", display).replaceAll("$adopter", brand))
    .filter((line) => present.has(line)).join("\n");
  const names = [...approved.matchAll(new RegExp(`\\b${brand}\\b`, "gi"))].length;
  return { brand: names, "ui-0": names, "ui-2": [...approved.matchAll(new RegExp(`${brand}\\.com`, "gi"))].length };
}

// Owner-approved platform adapter vocabulary (CONTRIBUTING.md, Package, policy
// and release checks). Every entry uses the same package paths and carriers.
const paymentAdapterNames = ["str" + "ipe", "tp" + "ay"];
const paymentAdapterLedger = "docs/platform/plans/oss-a2-payment-adapters.md";
const platformManifest = "packages/platform/package.json";
const platformGates = "packages/platform/release-gates.json";
const publicationCatalogue = "config/openlup-publication-catalog.json";
const adapterRegistrationCarriers = new Set([platformManifest, platformGates, publicationCatalogue]);
const platformAdapterCarriers = new Set([
  ...adapterRegistrationCarriers,
  "packages/platform/test/packageBoundary.test.ts", "packages/platform/README.md",
  "docs/platform/ARCHITECTURE_AND_EXTENSIONS.md",
  "docs/platform/CANONICAL_CONTRACTS.md", "scripts/packages/platform-cold-consumer.ts",
  "scripts/packages/platform-cold-consumer.test.ts",
  // owner-approved via #526/#585 (2026-11-07)
  "packages/platform/AGENTS.md",
]);
const platformAdapterPairs = [
  ...paymentAdapterNames.map((provider) => ["payments", provider]),
  ["tax", paymentAdapterNames[0]],
];
const platformAdapterEntries = platformAdapterPairs.map(([module, provider]) => {
  const subpath = `${module}/${provider}`;
  const reportName = `${module}-${provider}`;
  return {
    provider, subpath,
    trees: ["src", "test"].map((area) => `packages/platform/${area}/${subpath}/`),
    snapshot: `api/${reportName}.api.md`,
    subpathToken: new RegExp(`(?<![\\w-])${subpath}(?![\\w-])`, "g"),
    reportToken: new RegExp(`(?<![\\w.-])${reportName}\\.api\\.md(?![\\w./-])`, "g"),
  };
});

function parseAdapterRegistration(path, contents) {
  try {
    parseStrictJson(contents, path);
    // Keep an escape marker so decoding cannot create an allowance for a
    // literal occurrence elsewhere. Canonical registration paths use no escapes.
    return JSON.parse(contents.replace(/\\(?:["\\/bfnrt]|u[0-9a-fA-F]{4})/g, "\\\\"));
  } catch (error) {
    if (error instanceof DuplicateJsonKeyError) throw error;
    return undefined;
  }
}

// The fixed prefix supplies the only allowed root (and leading "./" for an
// export target). Every remaining segment must stay below that root.
function adapterTreePrefixes(values, prefix) {
  return values.filter((value) => typeof value === "string" && value.startsWith(prefix)
    && !value.includes("\\")
    && value.slice(prefix.length).split("/").every((segment) => segment && segment !== "." && segment !== ".."))
    .map(() => prefix);
}

function adapterRegistrationText(path, carrier, { subpath, trees, snapshot }) {
  if (path === publicationCatalogue) {
    if (!Array.isArray(carrier?.publicPaths)) return "";
    const paths = carrier.publicPaths.map((row) => row?.path);
    const reportPath = `packages/platform/${snapshot}`;
    return [...trees.flatMap((tree) => adapterTreePrefixes(paths, tree)), ...paths.filter((value) => value === reportPath)].join("\n");
  }
  const key = `./${subpath}`;
  if (path === platformManifest) {
    const exports = carrier?.exports;
    if (!record(exports) || !Object.hasOwn(exports, key)) return "";
    const entry = exports[key];
    const targets = record(entry) ? [entry.types, entry.import, entry.default] : [entry];
    return [key, ...adapterTreePrefixes(targets, `./dist/${subpath}/`)].join("\n");
  }
  const surface = carrier?.packageSurface;
  if (!record(surface)) return "";
  // Smoke evidence can be reused by other registered subpaths.
  const evidence = Object.values(surface).flatMap((entry) => Array.isArray(entry?.packageSmokeEvidence) ? entry.packageSmokeEvidence : []);
  const tokens = adapterTreePrefixes(evidence, `test/${subpath}/`);
  if (Object.hasOwn(surface, key)) {
    const entry = surface[key];
    tokens.push(key, ...adapterTreePrefixes([entry?.entrypoint], `dist/${subpath}/`));
    if (entry?.snapshot === snapshot) tokens.push(snapshot);
  }
  return tokens.join("\n");
}

export function allowedPaymentAdapterWords(path, contents, category = "ui-13") {
  if (category === "ui-8") {
    const reportingPath = `packages/platform/src/payments/${paymentAdapterNames[1]}/tpayPaymentReconciliationProvider.ts`;
    const declaration = `const REPORTING_TIME_ZONE = "${["Europe", "Warsaw"].join("/")}";`;
    return path === reportingPath ? contents.split("\n").filter(line => line === declaration).length : 0;
  }
  if (category === "ui-5") {
    const ownPath = new RegExp(`^packages/platform/(?:src|test)/payments/${paymentAdapterNames[1]}/`);
    const currency = String.fromCharCode(80, 76, 78);
    if (path === `packages/platform/api/payments-${paymentAdapterNames[1]}.api.md`) {
      const declaration = `    currency: "${currency}";`;
      return contents.split("\n").filter(line => line === declaration).length;
    }
    return ownPath.test(path) ? [...contents.matchAll(new RegExp(`\\b${currency}\\b`, "g"))].length : 0;
  }
  const name = paymentAdapterNames[category === "ui-13" ? 0 : category === "ui-14" ? 1 : -1];
  if (!name) return 0;
  const adapters = platformAdapterEntries.filter(({ provider }) => provider === name);
  const word = new RegExp(`\\b${name}\\b`, "gi");
  // public provider matrix of shipped opt-in adapters requested by the project owner; the same names the package API and README already publish
  if (path === "ROADMAP.md") return Math.min(2, [...contents.matchAll(word)].length);
  // Exact-file exception for the cross-adapter parity witness.
  if (category === "ui-13" && path === `packages/platform/test/payments/${paymentAdapterNames[1]}/tpayFailureEvidence.test.ts`) {
    return [...contents.matchAll(word)].length;
  }
  if (path === paymentAdapterLedger || adapters.some(({ trees, snapshot }) =>
    path === `packages/platform/${snapshot}` || trees.some((tree) => path.startsWith(tree)))) return [...contents.matchAll(word)].length;
  if (category === "ui-13") {
    const starterWords = {
      "examples/neutral-store/host/us-exclusive-tax.ts": [
        `import { stripePaymentCapabilities } from '@openlup/platform/payments/${name}';`,
      ],
      "examples/neutral-store/host/tax-transactions.ts": [
        `import { makeStripeTaxRequestDigest } from '@openlup/platform/tax/${name}';`,
        `import { makeStripeTaxRequestDigest, verifyRenewalTaxProbe } from '@openlup/platform/tax/${name}';`,
      ],
      "tests/postgres/checkoutUsMixedFixture.ts": [
        `import { createStripeWebhookVerifyPort, stripePaymentCapabilities } from "@openlup/platform/payments/${name}";`,
      ],
      "examples/neutral-store/browser/us-exclusive-tax.spec.ts": [
        `import { createStripeTaxAdapter } from '@openlup/platform/tax/${name}';`,
      ],
      "examples/neutral-store/host/provider-transport.ts": [
        `import type ProviderSdk from '${name}';`,
        `  const { default: Sdk } = await import('${name}');`,
        `import { createStripeTaxAdapter, makeStripeTaxRequestDigest, type StripeTaxAdapterOptions } from '@openlup/platform/tax/${name}';`,
        `const origin = 'https://api.${name}.com';`,
        `    || !path.startsWith('/v1/') || Object.keys(headers).some(name => /^${name}-(?:account|context)$/iu.test(name) && headers[name])) {`,
      ],
      "examples/neutral-store/host/provider-qualification.ts": [
        `      apiVersion: version, sdk: '${name}', sdkVersion, keyRetentionHours: 24, records }, null, 2) + '\\n', { flag: 'wx', mode: 0o600 });`,
      ],
      "examples/neutral-store/package.json": [`      "${name}": "22.5.0"`],
    };
    const countStarterWords = (targetPath, targetContents, jsonLabel = targetPath) => {
      if (!Object.hasOwn(starterWords, targetPath)) return 0;
      if (targetPath === "examples/neutral-store/package.json") {
        const parsedPkg = parseAdapterRegistration(jsonLabel, targetContents);
        if (parsedPkg?.providerQualification?.dependencies?.[name] !== "22.5.0") return 0;
      }
      const lines = targetContents.split("\n");
      // A release snapshot can contain the earlier import. Both versions
      // share the single existing tax import in the same transaction owner.
      const count = starterWords[targetPath].filter(line => lines.includes(line)).length;
      return targetPath === "examples/neutral-store/host/tax-transactions.ts" ? Math.min(1, count) : count;
    };
    if (Object.hasOwn(starterWords, path)) return countStarterWords(path, contents);
    if (/^examples\/neutral-store\/release-inputs\/openlup-core-v\d+\.\d+\.\d+\/snapshot\.json$/.test(path)) {
      let parsed;
      try {
        parseStrictJson(contents, path);
        // Neutralize Unicode escapes in keys and values so odd-backslash \uXXXX sequences
        // cannot mint an allowance for raw-text scanner misses elsewhere.
        parsed = JSON.parse(contents.replace(/(\\+)u([0-9a-fA-F]{4})/g, (match, slashes, hex) =>
          slashes.length % 2 === 1 ? `${slashes}\\u${hex}` : match));
      } catch (error) {
        if (error instanceof DuplicateJsonKeyError) throw error;
        return 0;
      }
      if (!record(parsed) || !record(parsed.files)) return 0;
      let total = 0;
      for (const [relativePath, fileContents] of Object.entries(parsed.files)) {
        if (typeof fileContents !== "string") continue;
        total += countStarterWords(`examples/neutral-store/${relativePath}`, fileContents, `${path}#${relativePath}`);
      }
      return total;
    }
  }
  // Native regression witnesses use these published imports with neutral fixture data.
  const nativeImports = {
    "tests/postgres/paymentReconciliationStore.test.ts": "createTpayPaymentReconciliationProvider",
    "tests/postgres/stripePortableRail.test.ts": "createTpayPaymentAdapter",
  };
  if (category === "ui-14" && Object.hasOwn(nativeImports, path)) {
    const adapterImport = `import { ${nativeImports[path]} } from "@openlup/platform/payments/${name}";`;
    return contents.split("\n").includes(adapterImport) ? 1 : 0;
  }
  const registration = adapterRegistrationCarriers.has(path);
  const carrier = registration ? parseAdapterRegistration(path, contents) : undefined;
  return adapters.reduce((count, adapter) => {
    const text = registration ? adapterRegistrationText(path, carrier, adapter) : contents;
    const tokens = adapterCarrierTokens(path, text, platformAdapterCarriers, adapter.subpathToken, adapter.reportToken);
    return count + (tokens?.length ?? 0);
  }, 0);
}

// One vendor category, with exact paths and complete, case-sensitive carrier tokens.
const fulfillmentAdapterName = "omni" + "pack";
export const documentedAdapterPairs = [
  ...platformAdapterPairs,
  ...adapterNames.map(name => ["communications", name]),
  ["fulfillment", fulfillmentAdapterName],
];
const fulfillmentAdapterWord = new RegExp(`\\b${fulfillmentAdapterName}\\b`, "gi");
const fulfillmentAdapterPaths = new RegExp(`^packages/platform/(?:src|test)/fulfillment/${fulfillmentAdapterName}/`);
const fulfillmentAdapterSubpath = new RegExp(`(?<![\\w-])fulfillment/${fulfillmentAdapterName}(?![\\w-])`, "g");
const fulfillmentAdapterReport = new RegExp(`(?<![\\w.-])fulfillment-${fulfillmentAdapterName}\\.api\\.md(?![\\w./-])`, "g");
export function allowedFulfillmentAdapterWords(path, contents) {
  // public provider matrix of shipped opt-in adapters requested by the project owner; the same names the package API and README already publish
  if (path === "ROADMAP.md") return Math.min(2, [...contents.matchAll(fulfillmentAdapterWord)].length);
  if (fulfillmentAdapterPaths.test(path) || path === `packages/platform/api/fulfillment-${fulfillmentAdapterName}.api.md`
    || path === "docs/platform/plans/oss-a3-fulfillment-adapter.md") return [...contents.matchAll(fulfillmentAdapterWord)].length;
  const tokens = adapterCarrierTokens(path, contents, platformAdapterCarriers, fulfillmentAdapterSubpath, fulfillmentAdapterReport);
  return tokens?.reduce((count, [token]) => count + [...token.matchAll(fulfillmentAdapterWord)].length, 0) ?? 0;
}

export function neutralityIncreases(baseline, current) {
  const increases = [];
  for (const [path, counts] of Object.entries(current)) for (const [category, count] of Object.entries(counts)) {
    if (!Number.isSafeInteger(count) || count < 0) throw new Error("neutrality counts must be nonnegative integers");
    if (count > (baseline[path]?.[category] ?? 0)) increases.push({ path, category, before: baseline[path]?.[category] ?? 0, after: count });
  }
  return increases;
}
// Bounded historical vocabulary retains the original managed/native slots and
// characterization witnesses below with their exact bytes and count tuples.
// The historical native path class covers only the two introduction slots and
// their mirrors; witness eligibility remains exact. The separately reviewed
// declaration pair adds policy data only, never provider predicates.
// Exact category/before/after tuples and whole-file pins apply on any base.
// The two exact profile-declaration carriers below were approved separately.
// Historical slots and donor witnesses retain their unchanged pins.
// Adding an entry requires the control review and coordinator read in CONTRIBUTING.md.
export const reviewedPinnedIntroductions = [
  ["db/platform/migrations/20261121090000_payment_provider_profiles.sql","b13c029c00c15516de48268d578fa119bc4e751c1a626a2523a014e0032ef154",[["ui-13",0,1],["ui-14",0,1]]],
  ["packages/platform/sql/20261121090000_payment_provider_profiles.sql","b13c029c00c15516de48268d578fa119bc4e751c1a626a2523a014e0032ef154",[["ui-13",0,1],["ui-14",0,1]]],
  ["tests/postgres/stripePortableRail.test.ts","98f85b2f79092329224af5771f83110884582276eb5679ead1d1cbc4e096e057",[["ui-13",0,3]]],
  ["tests/postgres/fixtures/paymentMethods/replayed.sql","039b65952dfacf1810f60e327dcab41b2d5df858a74d4b0ec76e03562e2dc41e",[["ui-14",0,6]]],
  ["tests/postgres/fixtures/paymentMethods/subscription_switch.sql","cf453ffcae8f3a61375595e9241b0a430d43c6208f4d9b2585627c8f6e12c55e",[["ui-13",0,3]]],
  ["tests/postgres/fixtures/paymentMethods/scope_repair.sql","e2dcc12ff8f76ec519bdb5444c83fb1e748b341c135cff1f3b92de1ea33cacc2",[["ui-13",0,10],["ui-14",0,1]]],
  ["db/platform/migrations/20261114100000_payment_provider_attempt_store.sql", "e99f59e7146ee5cdd57c9b24c60ba7951db264d332d24a9c84b3bb1e9de61511", [["ui-13", 0, 4], ["ui-14", 0, 3]]],
  ["packages/platform/sql/20261114100000_payment_provider_attempt_store.sql", "e99f59e7146ee5cdd57c9b24c60ba7951db264d332d24a9c84b3bb1e9de61511", [["ui-13", 0, 4], ["ui-14", 0, 3]]],
  ["db/platform/migrations/20261114120000_payment_reconciliation_refund_evidence.sql","53e6675a8346accaf31805d03118940df09c5dfc1cc063578af53714d2abcc5f",[["ui-13",0,9],["ui-14",0,5]]],
  ["packages/platform/sql/20261114120000_payment_reconciliation_refund_evidence.sql","53e6675a8346accaf31805d03118940df09c5dfc1cc063578af53714d2abcc5f",[["ui-13",0,9],["ui-14",0,5]]],
  ["tests/postgres/fixtures/paymentReconciliation/setup.sql","8a17e1de319f07597dc2ca606800c08b9fcf5fba2e7231c06c21fd50ed6bca20",[["ui-13",0,4],["ui-14",0,2]]],
  ["tests/postgres/fixtures/paymentReconciliation/evidence.sql","e55fa02a9d000143617a73fad40f1e760125bc3aebf6192476015d145f69d95c",[["ui-13",0,1]]],
  ["tests/postgres/fixtures/paymentProvider/durability.sql", "968618b954dd39f33034076633daa618ca81208ac27b7bc039e5a7988661da59", [["ui-13", 0, 6], ["ui-14", 0, 5]]],
  ["packages/platform/sql/20260814010000_platform_control_plane.sql", "b0c8ef6424ebc6f1a84cb132c37908f4831fa40484a729c3713cfb35936559c9", [["ui-12", 0, 1]]],
  ["config/reviewed-platform-forwards.json", "f036750c10aae1e9600d98c737d573e5e4672ad817e83bd63aafe860e0685957", [["ui-13", 0, 1]]],
  ["scripts/fixtures/reviewed-m10/supabase/migrations/20261024160000_subscription_dunning_continuity.sql", "327ce8e60d69213b47777f993fab76d23e754a27df1159580a2d22d854eecc74", [["ui-13", 0, 2], ["ui-14", 0, 3]]],
  ["scripts/fixtures/reviewed-m10/supabase/migrations/20261024175000_inventory_available_to_promise.sql", "70706de1ea07c3ba8a17a7099da4931a51e01c5cfd60caa5266674e16428ccb0", [["ui-15", 0, 3]]],
  ["scripts/fixtures/reviewed-m10/supabase/migrations/20261024180000_subscription_stock_wait.sql", "b13b602c33e725f9f2ed94ed91d27fa62793d8322a5fbe4ea92be19838fd8963", [["ui-15", 0, 6]]],
  ["scripts/fixtures/reviewed-m10/supabase/migrations/20261024184000_inventory_reserve_order_uses_seam.sql", "41a99e7306f33bbb85ad504b9158aaf8074bd4c577d284ab6fb82af748514993", [["ui-15", 0, 2]]],
  ["scripts/fixtures/reviewed-m10/supabase/migrations/20261024185000_provider_refund_evidence.sql", "1c5960eb1aced19f91b4a20a8333503a7978f7d5ab60c95fe7515d4da866d215", [["ui-13", 0, 7]]],
  ["scripts/fixtures/reviewed-m10/supabase/migrations/20261024185100_m07_refund_parity.sql", "a4e2fb59eed52f5f16313a465a7a1884fde44ab2f0f84271b11886998685f1ee", [["ui-13", 0, 7]]],
  ["supabase/migrations/20261024160000_subscription_dunning_continuity.sql", "327ce8e60d69213b47777f993fab76d23e754a27df1159580a2d22d854eecc74", [["ui-13", 0, 2], ["ui-14", 0, 3]]],
  ["supabase/migrations/20261024175000_inventory_available_to_promise.sql", "70706de1ea07c3ba8a17a7099da4931a51e01c5cfd60caa5266674e16428ccb0", [["ui-15", 0, 3]]],
  ["supabase/migrations/20261024180000_subscription_stock_wait.sql", "b13b602c33e725f9f2ed94ed91d27fa62793d8322a5fbe4ea92be19838fd8963", [["ui-15", 0, 6]]],
  ["supabase/migrations/20261024184000_inventory_reserve_order_uses_seam.sql", "41a99e7306f33bbb85ad504b9158aaf8074bd4c577d284ab6fb82af748514993", [["ui-15", 0, 2]]],
  ["supabase/migrations/20261024185000_provider_refund_evidence.sql", "1c5960eb1aced19f91b4a20a8333503a7978f7d5ab60c95fe7515d4da866d215", [["ui-13", 0, 7]]],
  ["supabase/migrations/20261024185100_m07_refund_parity.sql", "a4e2fb59eed52f5f16313a465a7a1884fde44ab2f0f84271b11886998685f1ee", [["ui-13", 0, 7]]],
  ["supabase/migrations/20261219231834_managed_retry_authority.sql", "6d8a3366441b2d40807e2a409dd8e698c223a9c478228002f00385c2975f07b5", [["ui-13", 0, 8], ["ui-14", 0, 3]]],
  ["supabase/migrations/20261225095200_managed_apply_result_terminal_cycle_guard.sql", "3877e29d094e8062a356fc9cb73f4855ae2e89d53f331f26353cab32bb889b99", [["ui-13", 0, 6]]],
  ["supabase/migrations/20261226120002_managed_renewal_pause_dunning_hardening.sql", "902611fd49fecf09a65f02dbfaf7297aa0a35af7fd6a3c7e49041eaf8acad193", [["ui-13", 0, 4], ["ui-14", 0, 5]]],
  ["supabase/migrations/20261227140019_managed_full_correction.sql", "f156ca4b8c75100586fa2b52c3edbf684c3e768ca0c97ccd23ecb7c49c157b97", [["ui-13", 0, 1], ["ui-17", 0, 2]]],
];
const nativePaymentIntroductionPaths = new Set([
  "db/platform/migrations/20261114100000_payment_provider_attempt_store.sql",
  "db/platform/migrations/20261114120000_payment_reconciliation_refund_evidence.sql",
  "packages/platform/sql/20261114100000_payment_provider_attempt_store.sql",
  "packages/platform/sql/20261114120000_payment_reconciliation_refund_evidence.sql",
]);
// Defense against extending this allowance into other native/package SQL, tests or fixtures.
// This path-class guard does not admit entries: the closed list above still owns
// every exact path, digest and count tuple.
export function validateReviewedPinnedIntroductions(entries) {
  for (const [path] of entries) {
    validPath(path);
    if (path !== "packages/platform/sql/20261121090000_payment_provider_profiles.sql"
      && path !== "db/platform/migrations/20261121090000_payment_provider_profiles.sql"
      && path !== "config/reviewed-platform-forwards.json"
      && path !== "packages/platform/sql/20260814010000_platform_control_plane.sql"
      && path !== "tests/postgres/fixtures/paymentProvider/durability.sql"
      && path !== "tests/postgres/fixtures/paymentMethods/replayed.sql"
      && path !== "tests/postgres/fixtures/paymentMethods/subscription_switch.sql"
      && path !== "tests/postgres/fixtures/paymentMethods/scope_repair.sql"
      && path !== "tests/postgres/fixtures/paymentReconciliation/setup.sql"
      && path !== "tests/postgres/fixtures/paymentReconciliation/evidence.sql"
      && path !== "tests/postgres/stripePortableRail.test.ts"
      && !nativePaymentIntroductionPaths.has(path)
      && !/^(?:scripts\/fixtures\/reviewed-m10\/supabase\/migrations\/|supabase\/migrations\/)[^/]+\.sql$/.test(path)) {
      throw new Error(`unsupported pinned introduction path: ${label(path)}`);
    }
  }
}
validateReviewedPinnedIntroductions(reviewedPinnedIntroductions);
function pinnedIntroductionMatches(path, bytes, digest) {
  if (path !== "config/reviewed-platform-forwards.json") return hash(bytes) === digest;
  // The registry is edited by later approvals: pin only the exact SQL COMMENT
  // text, not its JSON escaping or unrelated registry entries. The scanner's
  // exact total still refuses any additional counted vocabulary in this file.
  try {
    const pin = parseStrictJson(bytes.toString("utf8"), path).batchedForwards.find(entry =>
      entry.path === "supabase/migrations/20261024185100_m07_refund_parity.sql");
    return pin.statements.filter(statement => typeof statement.sql === "string" && hash(statement.sql) === digest).length === 1;
  } catch (error) {
    if (error instanceof DuplicateJsonKeyError) throw error;
    return false;
  }
}
export function unreviewedPinnedIntroductionIncreases(increases, snapshots) {
  return increases.filter(row => !reviewedPinnedIntroductions.some(([path, digest, counts]) =>
    row.path === hash(path) && counts.some(([category, before, after]) =>
      row.category === category && row.before === before && row.after === after)
      && snapshots.has(path) && pinnedIntroductionMatches(path, snapshots.get(path), digest)));
}

export function validateBaseline(baseline) {
  if (!record(baseline) || baseline.schemaVersion !== 2 || !/^[a-f0-9]{40}$/.test(baseline.sourceCommit) || !record(baseline.counts)) throw new Error("invalid neutrality baseline");
  if (!record(baseline.scannerPins) || JSON.stringify(Object.keys(baseline.scannerPins).sort()) !== JSON.stringify([...scannerPaths].sort())) throw new Error("invalid neutrality scanner pins");
  for (const pin of Object.values(baseline.scannerPins)) if (!/^[a-f0-9]{40}$/.test(pin)) throw new Error("invalid neutrality scanner pin identity");
  for (const [path, counts] of Object.entries(baseline.counts)) {
    if (!/^[a-f0-9]{64}$/.test(path) || !record(counts)) throw new Error("invalid neutrality baseline path");
    for (const [category, count] of Object.entries(counts)) if (!categoryPattern.test(category) || !Number.isSafeInteger(count) || count < 0) throw new Error("invalid neutrality baseline count");
  }
  for (const [path, , counts] of reviewedPinnedIntroductions) {
    const accepted = baseline.counts[hash(path)];
    if (accepted && (Object.keys(accepted).length !== counts.length
      || counts.some(([category, , after]) => accepted[category] !== after))) {
      throw new Error(`pinned introduction baseline count mismatch: ${label(path)}`);
    }
  }
}
// Keep this bootstrap script self-contained in standalone scanner fixtures.
const gitExecutable = process.platform === "win32" ? "C:\\Program Files\\Git\\cmd\\git.exe" : "/usr/bin/git";
const gitBufferBytes = 256 * 1024 * 1024;
function git(args, options = {}) {
  try { return execFileSync(gitExecutable, args, { cwd: root, maxBuffer: gitBufferBytes, ...options }); }
  catch { throw new Error("neutrality Git inventory or object unavailable"); }
}
function inventoryRecords(args) {
  try {
    const data = new TextDecoder("utf-8", { fatal: true }).decode(git(args));
    if (!data) return [];
    if (!data.endsWith("\0")) throw new Error("truncated inventory");
    return data.slice(0, -1).split("\0");
  }
  catch { throw new Error("unsupported or unavailable UTF-8 Git inventory"); }
}
function validPath(path) {
  if (!path || path.startsWith("/") || path.includes("\\") || path.split("/").some((part) => !part || part === "." || part === "..")) throw new Error(`unsupported inventory path: ${label(path)}`);
  return path;
}
function readLocal(path, deletionAllowed = false) {
  validPath(path);
  const components = path.split("/");
  for (let index = 1; index <= components.length; index++) {
    const component = components.slice(0, index).join("/");
    let stat;
    try { stat = lstatSync(join(root, component)); }
    catch (error) {
      if (deletionAllowed && error.code === "ENOENT") return undefined;
      throw new Error(`unreadable inventory path: ${label(path)}`);
    }
    if (stat.isSymbolicLink() || (index < components.length ? !stat.isDirectory() : !stat.isFile())) throw new Error(`unsupported filesystem entry: ${label(component)}`);
  }
  try { return readFileSync(join(root, path)); }
  catch { throw new Error(`unreadable inventory path: ${label(path)}`); }
}
function readBlobBatch(entries, snapshots) {
  // Requests contain only immutable object identities, never path expressions.
  const output = git(["cat-file", "--batch"], { input: entries.map(({ oid }) => oid + "\n").join("") });
  let offset = 0;
  for (const { oid, path, size } of entries) {
    const header = Buffer.from(oid + " blob " + size + "\n");
    if (!output.subarray(offset, offset + header.length).equals(header)) throw new Error(`unreadable inventory blob: ${label(path)}`);
    offset += header.length;
    const bytes = output.subarray(offset, offset + size);
    if (output[offset + size] !== 10 || blobIdentity(bytes) !== oid) throw new Error(`invalid inventory blob: ${label(path)}`);
    snapshots.set(path, bytes);
    offset += size + 1;
  }
  if (offset !== output.length) throw new Error("invalid Git blob transport");
}

export function treeBytes(ref, batchBytes = 32 * 1024 * 1024) {
  const snapshots = new Map();
  const paths = new Set();
  let batch = [];
  let total = 0;
  for (const entry of inventoryRecords(["ls-tree", "-r", "-l", "-z", ref])) {
    const match = /^(\d{6}) (\w+) ([a-f0-9]{40}) +(\d+|-)\t([\s\S]+)$/.exec(entry);
    if (!match) throw new Error("unsupported Git inventory record");
    const [, mode, type, oid, length, name] = match;
    const size = Number(length);
    const path = validPath(name);
    if (!["100644", "100755"].includes(mode) || type !== "blob" || !Number.isSafeInteger(size) || paths.has(path)) {
      throw new Error(`unsupported Git inventory object: ${label(path)}`);
    }
    paths.add(path);
    // Include the header and trailing LF. Larger single blobs retain git()'s hard limit.
    const framed = size + oid.length + " blob ".length + length.length + 2;
    if (framed > gitBufferBytes) throw new Error(`inventory blob exceeds Git buffer including framing: ${label(path)}`);
    if (batch.length && total + framed > batchBytes) {
      readBlobBatch(batch, snapshots);
      batch = [];
      total = 0;
    }
    batch.push({ oid, path, size });
    total += framed;
  }
  if (batch.length) readBlobBatch(batch, snapshots);
  return snapshots;
}
function workingBytes() {
  const snapshots = new Map();
  for (const entry of inventoryRecords(["ls-files", "--stage", "-z"])) {
    const match = /^(\d{6}) [a-f0-9]{40} (\d)\t([\s\S]+)$/.exec(entry);
    if (!match) throw new Error("unsupported Git index record");
    if (!["100644", "100755"].includes(match[1]) || match[2] !== "0") throw new Error(`unsupported or unmerged Git index object: ${label(match[3])}`);
    const bytes = readLocal(match[3], true);
    if (bytes !== undefined) snapshots.set(match[3], bytes);
  }
  for (const path of inventoryRecords(["ls-files", "--others", "--exclude-standard", "-z"])) snapshots.set(path, readLocal(path));
  return new Map([...snapshots].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0));
}
function pinsFor(snapshots) {
  return Object.fromEntries(scannerPaths.map((path) => {
    const bytes = snapshots.get(path);
    if (!bytes) throw new Error(`missing scanner source: ${label(path)}`);
    return [path, blobIdentity(bytes)];
  }));
}
function validateScannerChain(snapshots) {
  for (const path of scannerPaths) {
    const source = snapshots.get(path)?.toString("utf8");
    if (source === undefined) throw new Error(`missing scanner source: ${label(path)}`);
    if (/\b(?:import|require)\s*\(/u.test(source) || /^[ \t]*import\s*["']/m.test(source)) throw new Error(`unchecked scanner dependency: ${label(path)}`);
    for (const [, specifier] of source.matchAll(/^[ \t]*(?:import|export)\s+[^;]*?\bfrom\s*["']([^"']+)["'];/gm)) {
      if (specifier.startsWith("node:")) continue;
      const dependency = resolve(root, dirname(path), specifier);
      if (!scannerPaths.some((allowed) => join(root, allowed) === dependency)) throw new Error(`unchecked scanner dependency: ${label(path)}`);
    }
  }
}
function verifyPins(parent, current, base) {
  validateScannerChain(current);
  const pins = pinsFor(current);
  for (const path of scannerPaths) {
    const approved = parent ? parent.scannerPins[path] : initialAdapters[path] ?? (base.get(path) && blobIdentity(base.get(path)));
    if (!approved || pins[path] !== approved) throw new Error(`${parent ? "scanner pin drift" : "unreviewed initial scanner identity"}: ${label(path)}`);
    if (parent && (!base.get(path) || blobIdentity(base.get(path)) !== approved)) throw new Error(`base scanner pin drift: ${label(path)}`);
  }
  return pins;
}
export function scanSnapshots(snapshots) {
  const sources = [], binary = [];
  for (const [path, bytes] of snapshots) {
    try {
      if (bytes.includes(0)) throw new Error("binary");
      sources.push({ path, contents: new TextDecoder("utf-8", { fatal: true }).decode(bytes) });
    } catch { binary.push(path); }
  }
  const invoke = (path, input, args = []) => {
    let temporary, fd;
    try {
      try {
        temporary = mkdtempSync(join(tmpdir(), "openlup-neutrality-"));
        const inputPath = join(temporary, "input.json");
        writeFileSync(inputPath, JSON.stringify(input), { flag: "wx", mode: 0o600 });
        fd = openSync(inputPath, "r");
        // Fixed file EOF avoids a synchronous input-pipe shutdown stall. Remove
        // its names before the child starts so a later timeout leaves no named copy.
        unlinkSync(inputPath);
        rmdirSync(temporary);
        temporary = undefined;
        return JSON.parse(execFileSync(process.execPath, ["--experimental-strip-types", path, ...args], { cwd: root, encoding: "utf8", stdio: [fd, "pipe", "pipe"], maxBuffer: 64 * 1024 * 1024 }));
      } finally {
        try { if (fd !== undefined) closeSync(fd); }
        finally { if (temporary !== undefined) rmSync(temporary, { recursive: true, force: true }); }
      }
    }
    catch { throw new Error(`neutrality scanner failed: ${label(path)}`); }
  };
  const ui = invoke("packages/ui/smoke/neutrality.ts", sources, ["--counts-json"]);
  if (!record(ui) || !Array.isArray(ui.counts) || !record(ui.policy)) throw new Error("invalid neutrality scanner output");
  // Reuse the first name in the pinned tree-brand policy; no second brand registry.
  const adoptionBrand = ui.policy.rules?.find((rule) => rule.id === "tree-brand")?.terms?.[0];
  if (typeof adoptionBrand !== "string" || !/^[a-z]+$/.test(adoptionBrand)) throw new Error("invalid adoption brand policy");
  const sourceContents = new Map(sources.map(({ path, contents }) => [path, contents]));
  for (const row of ui.counts) {
    if (row.counts?.["ui-15"]) {
      row.counts["ui-15"] -= allowedFulfillmentAdapterWords(row.path, sourceContents.get(row.path) ?? "");
      if (row.counts["ui-15"] === 0) delete row.counts["ui-15"];
    }
    for (const category of ["ui-13", "ui-14", "ui-5", "ui-8"]) {
      if (row.counts?.[category]) {
        row.counts[category] -= allowedPaymentAdapterWords(row.path, sourceContents.get(row.path) ?? "", category);
        if (row.counts[category] === 0) delete row.counts[category];
      }
    }
    if (row.counts?.["ui-12"]) {
      row.counts["ui-12"] -= allowedAdapterWords(row.path, sourceContents.get(row.path) ?? "");
      if (row.counts["ui-12"] === 0) delete row.counts["ui-12"];
    }
  }
  const core = invoke("packages/core/scripts/neutrality-tree-counts.ts", { sources, policy: ui.policy });
  if (!Array.isArray(core)) throw new Error("invalid neutrality scanner output");
  const paths = Object.fromEntries([...snapshots.keys()].map((path) => [hash(path), path]));
  const rows = {};
  for (const row of [...ui.counts, ...core]) {
    if (!record(row) || !snapshots.has(row.path) || !record(row.counts)) throw new Error("invalid neutrality scanner row");
    const adoption = allowedAdoptionCounts(row.path, sourceContents.get(row.path) ?? "", adoptionBrand);
    for (const [category, count] of Object.entries(adoption)) {
      if (row.counts[category] && count) {
        row.counts[category] -= count;
        if (row.counts[category] === 0) delete row.counts[category];
      }
    }
    for (const [category, count] of Object.entries(row.counts)) {
      if (count < 0) throw new Error(`neutrality allowance over-subtracted ${category} in ${label(row.path)}: ${count}`);
      if (!categoryPattern.test(category) || !Number.isSafeInteger(count)) throw new Error("invalid neutrality scanner count");
    }
    if (Object.keys(row.counts).length) rows[hash(row.path)] = { ...rows[hash(row.path)], ...row.counts };
  }
  for (const { path, contents } of sources) {
    if (!path.endsWith(".md")) continue;
    const counts = storeTermCounts(contents);
    if (Object.keys(counts).length) rows[hash(path)] = { ...rows[hash(path)], ...counts };
  }
  return { rows: Object.fromEntries(Object.entries(rows).sort()), paths, textFiles: sources.length, binaryFiles: binary.length, binary };
}
export function scanTree(ref) { return scanSnapshots(ref ? treeBytes(ref) : workingBytes()); }
function baseCommit(args) {
  const index = args.indexOf("--base-commit");
  const explicit = index < 0 ? undefined : args[index + 1];
  if (index >= 0 && !explicit) throw new Error("missing neutrality base SHA");
  if (explicit && (!/^[a-f0-9]{40}$/.test(explicit) || /^0+$/.test(explicit))) throw new Error("neutrality base must be a nonzero full commit SHA");
  if (index >= 0) args.splice(index, 2);
  return git(["rev-parse", "--verify", `${explicit ?? "origin/main"}^{commit}`], { encoding: "utf8" }).trim();
}
function parseBaseline(bytes) {
  let value;
  try { value = parseStrictJson(bytes.toString("utf8"), baselinePath); }
  catch (error) {
    if (error instanceof DuplicateJsonKeyError) throw error;
    throw new Error("invalid neutrality baseline JSON");
  }
  validateBaseline(value);
  return value;
}
function report(increases, paths) {
  for (const row of increases) console.error(`${label(paths[row.path] ?? row.path)}: ${row.category} increased ${row.before} -> ${row.after}`);
}
function entryCacheKey(path, bytes) {
  return hash(Buffer.concat([Buffer.from(`${path}\0`, "utf8"), bytes]));
}
function isValidCachedEntry(value) {
  if (!record(value)) return false;
  for (const key of Object.keys(value)) {
    if (key !== "b" && key !== "c") return false;
  }
  if (value.b !== undefined && value.b !== 1) return false;
  if (value.c !== undefined) {
    if (value.b === 1 || !record(value.c)) return false;
    for (const [category, count] of Object.entries(value.c)) {
      if (!categoryPattern.test(category) || !Number.isSafeInteger(count) || count <= 0) return false;
    }
  }
  return true;
}
function readNeutralityCache(cacheFile) {
  const cached = new Map();
  try {
    const parsed = JSON.parse(readFileSync(cacheFile, "utf8"));
    if (!record(parsed) || parsed.version !== 1 || !record(parsed.entries)) return cached;
    for (const [key, entry] of Object.entries(parsed.entries)) {
      if (/^[a-f0-9]{64}$/.test(key) && isValidCachedEntry(entry)) cached.set(key, entry);
    }
  } catch { /* Missing, unreadable or corrupt cache falls back to scanning. */ }
  return cached;
}
function writeNeutralityCache(cacheDir, cacheFile, entries) {
  try {
    mkdirSync(cacheDir, { recursive: true, mode: 0o700 });
    const tempPath = `${cacheFile}.${process.pid}.${randomUUID()}.tmp`;
    writeFileSync(tempPath, JSON.stringify({ version: 1, entries: Object.fromEntries(entries) }), { mode: 0o600 });
    renameSync(tempPath, cacheFile);
  } catch { /* Best-effort cache write must never fail neutrality verification. */ }
}
function projectCachedSnapshot(snapshots, cached) {
  const rows = {};
  const binary = [];
  let textFiles = 0;
  const paths = Object.fromEntries([...snapshots.keys()].map((path) => [hash(path), path]));
  for (const [path, bytes] of snapshots) {
    const entry = cached.get(entryCacheKey(path, bytes));
    if (!entry) throw new Error(`missing cached neutrality entry: ${label(path)}`);
    if (entry.b === 1) {
      binary.push(path);
    } else {
      textFiles += 1;
      if (entry.c && Object.keys(entry.c).length) rows[hash(path)] = { ...entry.c };
    }
  }
  return { rows: Object.fromEntries(Object.entries(rows).sort()), paths, textFiles, binaryFiles: binary.length, binary };
}
function projectIncrementalSnapshot(currentBytes, measuredBase, scannedDelta, baseBytes) {
  const rows = {};
  const binary = [];
  let textFiles = 0;
  const baseBinary = new Set(measuredBase.binary);
  const deltaBinary = new Set(scannedDelta.binary);
  const paths = Object.fromEntries([...currentBytes.keys()].map((path) => [hash(path), path]));
  for (const [path, bytes] of currentBytes) {
    const unchanged = baseBytes.get(path)?.equals(bytes) === true;
    const isBinary = unchanged ? baseBinary.has(path) : deltaBinary.has(path);
    if (isBinary) {
      binary.push(path);
    } else {
      textFiles += 1;
      const key = hash(path);
      const counts = unchanged ? measuredBase.rows[key] : scannedDelta.rows[key];
      if (counts && Object.keys(counts).length) rows[key] = { ...counts };
    }
  }
  return { rows: Object.fromEntries(Object.entries(rows).sort()), paths, textFiles, binaryFiles: binary.length, binary };
}
// A cold cache scans the complete release history. Keep each file intact and
// wait for the worker to exit before allowing either result into the cache.
function scanWorker(entries) {
  return new Promise((resolveScan, reject) => {
    const worker = new Worker(new URL(import.meta.url), { workerData: entries });
    let result, failure;
    worker.once("message", value => { result = value; });
    worker.once("error", error => { failure = error; });
    worker.once("exit", code => {
      if (failure || code !== 0 || !result) reject(failure ?? new Error("neutrality worker failed"));
      else resolveScan(result);
    });
  });
}

export async function scanInventory(snapshots, slots = availableParallelism(), threshold = 64 * 1024 * 1024) {
  if (slots < 2 || snapshots.size < 2) return scanSnapshots(snapshots);
  const entries = [...snapshots];
  const total = entries.reduce((sum, [, bytes]) => sum + bytes.length, 0);
  if (total < threshold) return scanSnapshots(snapshots);
  let split = 0, remaining = total / 2;
  do { remaining -= entries[split++][1].length; } while (remaining > 0 && split < entries.length - 1);
  const [right, left] = await Promise.allSettled([
    scanWorker(entries.slice(split)),
    Promise.resolve().then(() => scanSnapshots(new Map(entries.slice(0, split)))),
  ]);
  if (left.status === "rejected") throw left.reason;
  if (right.status === "rejected") throw right.reason;
  const a = left.value, b = right.value;
  return {
    rows: Object.fromEntries([...Object.entries(a.rows), ...Object.entries(b.rows)].sort()),
    paths: { ...a.paths, ...b.paths },
    textFiles: a.textFiles + b.textFiles,
    binaryFiles: a.binaryFiles + b.binaryFiles,
    binary: [...a.binary, ...b.binary],
  };
}

async function scanVerifiedPair(baseBytes, currentBytes, scannerPins) {
  const rawCacheSetting = processEnvironment.OPENLUP_NEUTRALITY_CACHE_DIR?.trim();
  if (rawCacheSetting === "off") {
    const measuredBase = await scanInventory(baseBytes);
    const identicalSnapshots = baseBytes.size === currentBytes.size
      && [...baseBytes].every(([path, bytes]) => currentBytes.get(path)?.equals(bytes));
    if (identicalSnapshots) return { measuredBase, current: measuredBase };
    const changedCurrent = new Map();
    for (const [path, bytes] of currentBytes) {
      if (!baseBytes.get(path)?.equals(bytes)) changedCurrent.set(path, bytes);
    }
    const scannedDelta = await scanInventory(changedCurrent);
    return {
      measuredBase,
      current: projectIncrementalSnapshot(currentBytes, measuredBase, scannedDelta, baseBytes),
    };
  }
  const selfBytes = readFileSync(fileURLToPath(import.meta.url));
  const cacheNamespace = hash(Buffer.concat([selfBytes, Buffer.from(JSON.stringify(scannerPins))]));
  const cacheDir = rawCacheSetting || join(resolve(root, git(["rev-parse", "--git-common-dir"], { encoding: "utf8" }).trim()), "openlup-cache", "neutrality-v1");
  const cacheFile = join(cacheDir, `${cacheNamespace}.json`);
  const cached = readNeutralityCache(cacheFile);

  const batches = [];
  const queuedKeys = new Set();
  const queueIfMissing = (snapshots) => {
    for (const [path, bytes] of snapshots) {
      const key = entryCacheKey(path, bytes);
      if (cached.has(key) || queuedKeys.has(key)) continue;
      queuedKeys.add(key);
      let batch = batches.find((candidate) => !candidate.has(path));
      if (!batch) {
        batch = new Map();
        batches.push(batch);
      }
      batch.set(path, bytes);
    }
  };
  queueIfMissing(baseBytes);
  queueIfMissing(currentBytes);

  let updated = false;
  for (const batch of batches) {
    if (batch.size === 0) continue;
    const scanned = await scanInventory(batch);
    const binarySet = new Set(scanned.binary);
    for (const [path, bytes] of batch) {
      const key = entryCacheKey(path, bytes);
      if (binarySet.has(path)) {
        cached.set(key, { b: 1 });
      } else {
        const counts = scanned.rows[hash(path)];
        cached.set(key, counts && Object.keys(counts).length ? { c: counts } : {});
      }
      updated = true;
    }
  }
  if (updated) writeNeutralityCache(cacheDir, cacheFile, cached);
  return {
    measuredBase: projectCachedSnapshot(baseBytes, cached),
    current: projectCachedSnapshot(currentBytes, cached),
  };
}
async function main() {
  const options = process.argv.slice(2);
  const base = baseCommit(options);
  if (options.length > 1 || (options[0] !== undefined && options[0] !== "--write-baseline")) throw new Error("expected no option or --write-baseline");
  const baseBytes = treeBytes(base);
  const parent = baseBytes.has(baselinePath) ? parseBaseline(baseBytes.get(baselinePath)) : undefined;
  const currentBytes = workingBytes();
  const scannerPins = verifyPins(parent, currentBytes, baseBytes);
  const { measuredBase, current } = await scanVerifiedPair(baseBytes, currentBytes, scannerPins);
  for (const path of current.binary) if (Object.keys(measuredBase.rows[hash(path)] ?? {}).length) throw new Error(`contaminated text became binary: ${label(path)}`);
  const baseIncreases = unreviewedPinnedIntroductionIncreases(neutralityIncreases(measuredBase.rows, current.rows), currentBytes);
  if (options[0] === "--write-baseline") {
    const counts = parent ? current.rows : measuredBase.rows;
    const raised = parent ? unreviewedPinnedIntroductionIncreases(seededIntroductions(neutralityIncreases(parent.counts, counts), parent.counts, measuredBase.rows), currentBytes) : [];
    if (baseIncreases.length || raised.length) {
      report([...baseIncreases, ...raised], { ...measuredBase.paths, ...current.paths });
      throw new Error("baseline regeneration would increase accepted debt");
    }
    readLocal(baselinePath, true); // Refuse a symlink or nonregular target.
    const baseline = { schemaVersion: 2, sourceCommit: base, scannerPins, counts };
    validateBaseline(baseline);
    try { writeFileSync(join(root, baselinePath), `${JSON.stringify(baseline, null, 2)}\n`); }
    catch { throw new Error(`unable to write neutrality baseline: ${label(baselinePath)}`); }
  } else {
    if (!currentBytes.has(baselinePath)) throw new Error("neutrality baseline missing or removed");
    const baseline = parseBaseline(currentBytes.get(baselinePath));
    for (const path of scannerPaths) if (baseline.scannerPins[path] !== scannerPins[path]) throw new Error(`baseline scanner pin drift: ${label(path)}`);
    if (!parent && (baseline.sourceCommit !== base || JSON.stringify(baseline.counts) !== JSON.stringify(measuredBase.rows))) throw new Error("initial neutrality baseline must equal the measured base tree");
    const raised = parent ? unreviewedPinnedIntroductionIncreases(seededIntroductions(neutralityIncreases(parent.counts, baseline.counts), parent.counts, measuredBase.rows), currentBytes) : [];
    // The candidate must fit the explicitly recalibrated baseline, even at introduction.
    const increases = neutralityIncreases(baseline.counts, current.rows);
    report([...baseIncreases, ...raised, ...increases], { ...measuredBase.paths, ...current.paths });
    console.log(`Neutrality: ${current.textFiles} text files, ${current.binaryFiles} binary files inventoried; ${baseIncreases.length + raised.length + increases.length} increases. Base ${base}; candidate ${git(["rev-parse", "HEAD"], { encoding: "utf8" }).trim()}; path keys are SHA-256 hashes of exact relative paths.`);
    if (baseIncreases.length || raised.length || increases.length) process.exitCode = 1;
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    if (isMainThread) await main();
    else parentPort.postMessage(scanSnapshots(new Map(workerData)));
  } catch (error) { console.error(error.message); process.exitCode = 1; }
}
