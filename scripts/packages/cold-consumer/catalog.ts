/** Catalog, pricing, and promotions installed-consumer proofs. */
import { execFileSync } from "node:child_process";
import { closeSync, mkdtempSync, openSync, rmSync, writeFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PLATFORM_MIGRATION_MANIFEST, type PlatformMigrationPlan } from "../../platform-migration-manifest.ts";
import { isolatedConsumerEnv } from "../pack-manifest-input.ts";
import { command, consumerNode, root } from "./harness.ts";

/** Packed JSON checker, copied static skeleton and recipe links; no database or repository imports. */
export function proveCatalogConformanceConsumer(consumer: string): void {
  console.log(consumerNode(consumer, `
import assert from "node:assert/strict";
import { cpSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { runCatalogExtensionConformance } from "@openlup/platform/catalog/testing";
import * as sellable from "@openlup/platform/catalog/read-contracts";
import * as catalogEntry from "@openlup/platform/catalog";
for (const name of ["SELLABLE_CATALOG_CONTRACT_VERSION", "sellableCatalogItemSchema", "sellableCatalogProfileSchema", "sellableCatalogListResponseSchema"]) {
  assert.ok(sellable[name]);
  assert.equal(sellable[name], catalogEntry[name]);
}
import { CATALOG_CONFORMANCE_RULES, validateCatalogAttributes, prepareCatalogAttributeProjection, validateCatalogCombinationChangesV2, CatalogCombinationError } from "@openlup/platform/catalog";
const guideRoot = join(process.cwd(), "node_modules/@openlup/core/docs/guide");
const owned = join(process.cwd(), "catalogue-skeleton");
cpSync(join(guideRoot, "how-to/extend/catalogue-pack-skeleton"), owned, { recursive: true });
const bin = join(process.cwd(), "node_modules/@openlup/platform/src/lifecycle/openlup.mjs");
const invoke = args => {
 const result = spawnSync(process.execPath, [bin, ...args, "--json"], { encoding: "utf8" });
 assert.equal(result.error, undefined); assert.equal(result.signal, null);
 const report = JSON.parse(result.stdout); assert.equal(report.formatVersion, 1); assert.equal(report.exitCode, result.status);
 assert.equal(result.stdout.trim().split("\\n").length, 1); return report;
};
const registry = "./catalogue-skeleton/catalogue.json";
const command = ["catalogue", "check", "--packs", registry];
const text = readFileSync(join(owned, "catalogue.json"), "utf8"), subject = JSON.parse(text);
const write = (name, value) => { const path = join(owned, name); writeFileSync(path, JSON.stringify(value)); return ["catalogue", "check", "--packs", path]; };
const findingIdentity = ({code,path,severity}) => ({code,path,severity});
const cases = [
 { name: "guide_skeleton_reports_unavailable_content_evidence", async run() {
   assert.equal(subject.packs[0].drafts[0].schemaVersion, 3);
   for (const report of [await runCatalogExtensionConformance(text), invoke(command)]) {
     assert.equal(report.state,"unavailable"); assert.equal(report.exitCode,2);
     assert.deepEqual(report.findings.map(findingIdentity), [
       {code:"conformance_owner_unavailable",path:"/packs/0/drafts/0/product/sharedContent",severity:"error"},
     ]);
   }
 } },
 { name: "catalogue_check_cli_reports_stable_codes_and_exit", async run() {
   assert.equal(invoke([...command, "--app", "unused"]).exitCode, 64);
   assert.equal(invoke(["verify", "--packs", registry]).exitCode, 64);
   assert.equal(invoke(["upgrade", "plan", "--packs", registry]).exitCode, 64);
   for (const flag of ["--root", "--from", "--to", "--schema-version"]) assert.equal(invoke([...command, flag, "unused"]).exitCode, 64);
   const unavailable = invoke(write("unavailable.json", {...subject, requiredChecks:["taxonomy"]}));
   assert.equal(unavailable.exitCode, 2);
   assert(unavailable.findings.some(f => f.code === "conformance_owner_unavailable" && f.path === "/requiredChecks/0"));
   const invalidSubject = structuredClone(subject); invalidSubject.packs[0].pack.types.push(invalidSubject.packs[0].pack.types[0]);
   const invalidArgs = write("invalid.json", invalidSubject), invalid = invoke(invalidArgs);
   assert.equal(invalid.exitCode, 1); assert(invalid.findings.some(f => f.code === "definition_duplicate_identity")); assert.deepEqual(invalid, invoke(invalidArgs));
   for (const finding of invalid.findings) { assert(finding.path.startsWith("/packs/")); assert(finding.fix); assert(finding.recipe); assert.equal(finding.recheck, "npx --no -- openlup " + [...invalidArgs, "--json"].join(" ")); }
   const source = 'import {writeFileSync} from "node:fs"; writeFileSync("catalogue-effect", "effect"); export default {packs:[]}; // SENSITIVE_LOAD_DETAIL';
   writeFileSync(join(owned,"executable.mjs"), source);
   await assert.rejects(runCatalogExtensionConformance(source), SyntaxError);
   const failure = invoke(["catalogue", "check", "--packs", join(owned,"executable.mjs")]);
   assert.equal(failure.exitCode, 64); assert(!JSON.stringify(failure).includes("SENSITIVE_LOAD_DETAIL")); assert(!existsSync("catalogue-effect"));
   assert.equal(invoke(["catalogue", "check", "--packs", "./absent.json"]).exitCode, 74);
   assert.equal(invoke(["catalogue", "check"]).exitCode, 64);
   let reads = 0; const inspect = () => { reads++; throw Error("inspection"); };
   const promise = Promise.resolve(); Object.defineProperty(promise,"constructor",{get:inspect});
   const species = Promise.resolve(); Object.defineProperty(species,"constructor",{value:Object.defineProperty({},Symbol.species,{get:inspect})});
   for (const value of [promise,species,new Proxy({},{get:inspect,getPrototypeOf:inspect,ownKeys:inspect}),Object("{}"),Object.defineProperty({},"packs",{get:inspect})]) {
     const report = await runCatalogExtensionConformance(value); assert.equal(report.exitCode,1); assert.equal(report.findings[0].path,""); assert.equal(report.findings[0].code,"conformance_subject_invalid");
   }
   assert.equal(reads,0);
   for (const field of ["incoming","retained"]) for (const row of [{},null]) {
     const malformed = {packs:[{pack:subject.packs[0].pack,combinations:[{type:{key:"stationery:notebook",version:1},input:{axes:[],typed:true,incoming:[],retained:[],[field]:[row]}}]}]};
     for (const report of [await runCatalogExtensionConformance(JSON.stringify(malformed)),invoke(write("malformed.json",malformed))]) {
       assert.equal(report.exitCode,1); assert.equal(report.findings[0].code,"conformance_subject_invalid"); assert.equal(report.findings[0].path,"/packs/0/combinations/0/input/"+field+"/0");
     }
   }
 } },
 { name: "conformance_reuses_row_validators", async run() {
   const pack = structuredClone(subject.packs[0].pack), type = {key:pack.types[0].key,version:1};
   pack.types[0].attributes = [{key:"flag",scope:"variant",valueType:{kind:"boolean"},required:false,cardinality:{min:0,max:1},filterable:true,facetable:true,public:true,displayOrder:0,labels:{}}];
   pack.types[0].dimensions = [{key:"flag",kind:"boolean"}]; pack.types[0].axes = [{key:"flag",attributeKey:"flag"}];
   const definition = {...pack.types[0],validateContent:()=>[{code:"conformance_owner_unavailable",path:""}]};
   const input = {productAttributes:{flag:true},skus:[{id:"00000000-0000-4000-8000-000000000002"}]};
   const prepared = prepareCatalogAttributeProjection(await validateCatalogAttributes(definition,input),"7"); assert.equal(prepared.prepared,false);
   const attributes = {packs:[{pack,attributes:[{type,input,publicationRevision:"7"}]}]};
   const definitionWarnings = [
     {code:"advisory_filter_flags_unused",path:"/packs/0/pack/types/0/attributes/0/filterable",severity:"warning"},
   ];
   for (const report of [await runCatalogExtensionConformance(JSON.stringify(attributes)),invoke(write("attributes.json",attributes))]) {
     assert.equal(report.state,"violated"); assert.equal(report.exitCode,1);
     assert.deepEqual(report.findings.map(findingIdentity),[
       ...prepared.issues.map(issue=>({...issue,path:"/packs/0/attributes/0/input"+issue.path,severity:"error"})),
       ...definitionWarnings,
     ]);
   }
   const changes = {axes:["flag"],typed:true,retained:[],incoming:[{skuId:"one",state:"active",optionValues:{flag:{kind:"boolean",value:true}}},{skuId:"two",state:"active",optionValues:{flag:{kind:"boolean",value:true}}}]};
   let issue; try {validateCatalogCombinationChangesV2({...changes,definition});} catch(error) {assert(error instanceof CatalogCombinationError);issue=error;}
   assert(issue);
   const combinations={packs:[{pack,combinations:[{type,input:changes}]}]};
   for (const report of [await runCatalogExtensionConformance(JSON.stringify(combinations)),invoke(write("combinations.json",combinations))]) {
     assert.equal(report.state,"violated"); assert.equal(report.exitCode,1);
     assert.deepEqual(report.findings.map(findingIdentity),[
       {code:issue.code,path:"/packs/0/combinations/0/input/incoming/1/skuId",severity:"error"},
       ...definitionWarnings,
     ]);
   }
 } },
 { name: "catalogue_codes_link_existing_recipes", run() {
   const guide = readFileSync(join(guideRoot, "how-to/extend/catalogue-extension.md"), "utf8");
   const codes = readFileSync(join(guideRoot, "reference/refusal-codes.md"), "utf8");
   const anchors = new Set([...guide.matchAll(/^## (.+)$/gm)].map(match => match[1].toLowerCase().replace(/[^a-z0-9 -]/g, "").replaceAll(" ", "-")));
   for (const [code, rule] of Object.entries(CATALOG_CONFORMANCE_RULES)) {
     assert(anchors.has(rule.recipe.split("#")[1]), code); assert(codes.includes("[\`" + code + "\`](../" + rule.recipe + ")"), code);
   }
   for (const fragment of codes.split("[\`")) {
     if (!fragment.includes("\`](../how-to/extend/catalogue-extension.md#")) continue;
     const [code, rest] = fragment.split("\`](../"); assert.equal(CATALOG_CONFORMANCE_RULES[code]?.recipe, rest.split(")")[0]);
   }
 } },
];
for (const test of cases) { await test.run(); console.log(test.name + ": PASS"); }
const three = [1,2,3].map(index => {
 const entry = subject.packs[0], namespace = "synthetic" + index;
 const type = {...entry.pack.types[0], key:namespace + ":notebook"};
 return {...entry, pack:{...entry.pack, id:namespace, namespace, types:[type]}, drafts:entry.drafts.map(draft => ({...draft, product:{...draft.product, type:{key:type.key, version:type.version}}}))};
});
const start = performance.now(); const report = await runCatalogExtensionConformance(JSON.stringify({packs:three}));
// Synthetic fixture timing only, not full reference-pack completion or a timing gate.
console.log("synthetic three-pack warm check ms=" + (performance.now()-start).toFixed(3));
assert.equal(report.exitCode, 2);
assert.deepEqual(report.findings.map(finding => finding.code), three.map(() => "conformance_owner_unavailable"));
`).trim());
}

const catalogDescriptor = "packages/platform/src/catalog/sql.ts";
type CatalogMigrationTuple = { catalogPath: string; position: number; sha256: string };

export function catalogMigrationExpectations(descriptor: string, manifest: Pick<PlatformMigrationPlan, "baseline" | "forward">): CatalogMigrationTuple[] {
  const entries = [manifest.baseline, ...manifest.forward];
  const stub = `
const entries = ${JSON.stringify(entries)};
export function packagedPlatformMigrationPosition(path, sha256) {
  const position = entries.findIndex(entry => entry.file === path && entry.sha256 === sha256);
  if (position === -1) throw new Error("no canonical path and SHA-256 match for " + path + ". Use the canonical path and SHA-256");
  return position;
}
`;
  let tuples: CatalogMigrationTuple[];
  // A fixed EOF avoids synchronous pipe shutdown stalls on large manifests.
  const directory = mkdtempSync(join(tmpdir(), "openlup-catalog-"));
  let fd: number | undefined;
  try {
    const input = join(directory, "input.json");
    writeFileSync(input, JSON.stringify({ source: stripTypeScriptTypes(descriptor), stub }), { flag: "wx", mode: 0o600 });
    fd = openSync(input, "r");
    const result = execFileSync(process.execPath, ["--input-type=module", "--eval", `
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
const { source, stub } = JSON.parse(readFileSync(0, "utf8"));
const descriptorUrl = new URL(${JSON.stringify(catalogDescriptor)}, import.meta.url).href;
const stubSpecifier = "../migrations/index.js";
const stubUrl = new URL(stubSpecifier, descriptorUrl).href;
registerHooks({
  resolve(specifier, { parentURL }) {
    if (parentURL === import.meta.url && specifier === descriptorUrl) return { url: descriptorUrl, shortCircuit: true };
    if (parentURL === descriptorUrl && specifier === stubSpecifier) return { url: stubUrl, shortCircuit: true };
    throw new Error("unsupported import " + specifier + ". Extend the catalogue descriptor stub map");
  },
  load(url) {
    return { format: "module", source: url === descriptorUrl ? source : stub, shortCircuit: true };
  },
});
try {
  const { CATALOG_MIGRATIONS } = await import(descriptorUrl);
  if (!Array.isArray(CATALOG_MIGRATIONS)) throw new Error("export CATALOG_MIGRATIONS as an array");
  const tuples = [];
  for (let index = 0; index < CATALOG_MIGRATIONS.length; index++) {
    const entry = CATALOG_MIGRATIONS[index];
    const { catalogPath, position, sha256 } = entry && typeof entry === "object" ? entry : {};
    if (typeof catalogPath !== "string" || typeof position !== "number" || typeof sha256 !== "string") {
      throw new Error("CATALOG_MIGRATIONS[" + index + "] must be an object with a string catalogPath, a numeric position and a string sha256. To fix it, remove the extra comma or restore the entry");
    }
    tuples.push({ catalogPath, position, sha256 });
  }
  process.stdout.write(JSON.stringify(tuples));
} catch (error) {
  process.stderr.write(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
`], {
      cwd: root, env: isolatedConsumerEnv(), encoding: "utf8", timeout: 120_000, stdio: [fd, "pipe", "pipe"],
    });
    tuples = JSON.parse(result);
  } catch (error) {
    const failure = error as Error & { stderr?: string };
    throw new Error(`committed ${catalogDescriptor} does not evaluate: ${failure.stderr?.trim() || failure.message}`);
  } finally {
    try { if (fd !== undefined) closeSync(fd); }
    finally { rmSync(directory, { recursive: true, force: true }); }
  }
  for (const tuple of tuples) {
    const position = entries.findIndex(entry => entry.file === tuple.catalogPath);
    const canonical = entries[position];
    const unit = `committed ${catalogDescriptor}: ${tuple.catalogPath}`;
    if (!canonical) throw new Error(`${unit} is absent from the canonical manifest. Select a path from ${PLATFORM_MIGRATION_MANIFEST}`);
    if (tuple.position !== position) throw new Error(`${unit} position differs from the canonical manifest. Set position to ${position}`);
    if (tuple.sha256 !== canonical.sha256) throw new Error(`${unit} sha256 differs from the canonical manifest. Set sha256 to ${canonical.sha256}`);
  }
  const seen = new Set<string>();
  for (const { catalogPath } of tuples) {
    if (seen.has(catalogPath)) throw new Error(`committed ${catalogDescriptor}: duplicate path ${catalogPath}. Remove the repeated entry`);
    seen.add(catalogPath);
  }
  if (!tuples.length) throw new Error(`committed ${catalogDescriptor}: empty CATALOG_MIGRATIONS selection. Restore at least one migration entry`);
  return tuples;
}

/** SDK-absent catalog operations and inert structural contribution, reused by the selected P7 case. */
export function proveCatalogCompositionConsumer(consumer: string) {
  // HEAD owns expectations independently of both working-tree edits and packed bytes.
  const descriptor = command("git", ["show", `HEAD:${catalogDescriptor}`], root, isolatedConsumerEnv());
  const manifest = JSON.parse(command("git", ["show", `HEAD:${PLATFORM_MIGRATION_MANIFEST}`], root, isolatedConsumerEnv()));
  const expected = catalogMigrationExpectations(descriptor, manifest);
  consumerNode(consumer, `
import assert from "node:assert/strict";
import { renameSync } from "node:fs";
const manifest = new URL("./node_modules/@openlup/platform/sql/manifest.json", import.meta.url);
const aside = new URL("manifest.json.presence-probe", manifest);
renameSync(manifest, aside);
try {
  const catalog = await import("@openlup/platform/catalog");
  await import("@openlup/platform/composition");
  assert.equal(typeof catalog.CATALOG_MIGRATIONS.at(-1).id, "string");
} catch (cause) {
  throw new Error("presence-only import failed without the packaged SQL manifest", { cause });
} finally {
  renameSync(aside, manifest);
}
`);
  consumerNode(consumer, `
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import * as catalog from "@openlup/platform/catalog";
import { createCatalogContribution } from "@openlup/platform/composition";
const statements = [];
const executor = { query: async (sql, values) => { statements.push([sql, values]); return { rows: [] }; } };
const native = catalog.createPostgresCatalogSkuEnvelopeReadPort(executor);
assert.deepEqual(await native.listActiveSkuEnvelopes({ cursor: null, limit: 1, skuCodes: ["P7-UNIT"] }), { items: [], nextCursor: null });
assert.equal(statements.length, 1);
await assert.rejects(native.getSkuEnvelope({ kind: "sku_code", skuCode: "ABSENT" }), error => error instanceof catalog.CatalogSkuAuthorityError && error.code === "catalog_sku_authority_sku_absent");
const draft = catalog.createPostgresCatalogDraftStore({ query: async () => { throw { code: "42501" }; } });
assert.deepEqual(await draft.apply({ canonicalCommand: "{}", fingerprint: "a".repeat(64), actorId: "synthetic" }), { outcome: "unauthorized", reason: "operator_required" });
assert.deepEqual(catalog.CATALOG_MIGRATIONS.map(unit => unit.position), ${JSON.stringify(expected.map(unit => unit.position))}, "installed catalogue migrations differ from the committed canonical manifest");
for (const unit of catalog.CATALOG_MIGRATIONS) assert.equal(createHash("sha256").update(readFileSync(unit.url)).digest("hex"), unit.sha256);
const quote = () => { throw new Error("synthetic_quote_unavailable"); };
const selected = createCatalogContribution({ version: JSON.parse(readFileSync(new URL("./node_modules/@openlup/platform/package.json", import.meta.url))).version, requiredSchema: { version: "complete", migration: "complete", objects: [] },
  catalog: { read: native.getSkuEnvelope, draft: draft.apply }, pricing: { quote }, promotions: {}, routes: [] });
assert.equal(selected.ports["@openlup/platform/catalog:read"], native.getSkuEnvelope);
assert.equal(selected.ports["@openlup/platform/catalog:draft"], draft.apply);
assert.equal(selected.ports["@openlup/platform/pricing:quote"], quote);
assert.throws(selected.ports["@openlup/platform/pricing:quote"], /synthetic_quote_unavailable/);
assert.deepEqual(selected.contributions.map(item => item.manifest.module.id), ["catalog", "pricing", "promotions"]);
assert.deepEqual(catalog.CATALOG_MIGRATIONS.map(({ catalogPath, position, sha256 }) => ({ catalogPath, position, sha256 })),
  ${JSON.stringify(expected)}, "installed catalogue migrations differ from the committed canonical manifest");
`);
}

/** Inline catalog, pricing, and promotions installed runtime checks. */
export function proveCatalogPricingPromotionsConsumer(consumer: string): void {
    consumerNode(consumer, `
import assert from "node:assert/strict";
import * as catalog from "@openlup/platform/catalog";
import * as contracts from "@openlup/platform/catalog/contracts";
assert.equal(catalog.CatalogSkuAuthorityError, contracts.CatalogSkuAuthorityError);
assert.equal(catalog.canonicalCatalogDraftJson, contracts.canonicalCatalogDraftJson);
assert.equal(contracts.canonicalCatalogDraftJson({z:2,a:1}), '{"a":1,"z":2}');
assert.throws(() => contracts.canonicalCatalogDraftJson({value:NaN}), /draft_json_invalid/);
assert.throws(() => contracts.requireCurrentCatalogDocumentAuthority("product", null, null), contracts.CatalogSkuAuthorityError);
assert.deepEqual(catalog.parseCatalogActiveSkuSelection([" ITEM-1 "]), ["ITEM-1"]);
assert.throws(() => catalog.parseCatalogActiveSkuSelection(["ITEM-1", " ITEM-1 "]), /catalog_active_sku_selection_invalid/);
const handler = catalog.createCatalogDraftHandler({ store: {}, registry: {}, authorizeOperator: async () => null });
assert.deepEqual(await handler.execute({}, {}), { outcome: "unauthorized", reason: "draft_operator_required" });
// Catalog imports without pg: the native read store uses only the supplied executor.
const statements = [];
const native = catalog.createPostgresBundleCatalogStore({ query: async (sql, values) => { statements.push([sql, values]); return { rows: [] }; } });
assert.deepEqual(await native.listBundles({ status: "all", limit: 10, offset: 0 }), { bundles: [], total: 0 });
assert.equal(await native.getBundle({ code: "absent" }), null);
assert.deepEqual(await native.listActiveBundleCompositions(), []);
assert.deepEqual(await native.listBundleHistory({ code: "absent", limit: 10, offset: 0 }), { events: [], total: 0 });
assert.equal(statements.length, 6);
assert.deepEqual(catalog.BUNDLE_MIGRATIONS.map(unit => unit.position), [16, 19]);
await assert.rejects(() => catalog.createPostgresBundleCatalogStore({ query: async () => { throw Error("synthetic read failure"); } }).getBundle({ code: "absent" }), catalog.BundleCatalogReadError);
const composition = { code: "fixed-set", title: "Fixed set", fulfillmentMode: "virtual", currency: "XXX", targetPriceMinor: 2001, mode: "one_time",
  components: [
    { sku: "UNIT-A", title: "Unit A", productSlug: "unit-a", variantId: "variant-a", quantity: 2, isAddon: false, sortOrder: 0, referenceUnitPriceMinor: 1000 },
    { sku: "UNIT-B", title: "Unit B", productSlug: "unit-b", variantId: "variant-b", quantity: 1, isAddon: true, sortOrder: 1, referenceUnitPriceMinor: 500 },
  ] };
assert.deepEqual(catalog.evaluateBundleComposition(composition.components), { ok: true, violations: [] });
assert.deepEqual(catalog.evaluateBundleComposition([composition.components[0], composition.components[0]]), { ok: false, violations: ["DUPLICATE_COMPONENT"] });
const { deriveBundleAvailability } = catalog.createBundleAvailability({
  offerAvailabilityStatusFor: (value, threshold) => value === null ? "unknown" : value <= 0 ? "out_of_stock" : value <= threshold ? "low_stock" : "available",
  offerAvailabilityReasonCode: status => status,
});
const { createBundleAvailabilityService } = catalog.createBundleAvailabilityServices({ deriveBundleAvailability });
const rows = await createBundleAvailabilityService({ bundleCatalogReadPort: { listActiveBundleCompositions: async () => [composition] }, offerAvailabilityPort: catalog.createUnknownOfferAvailabilityPort() }).describeActiveBundles();
assert.equal(rows[0].availability.sellableNow, null);
const bundle = catalog.toSellableBundle(rows[0].composition, rows[0].availability);
assert.deepEqual(bundle.components.map(line => line.lineSubtotalMinor), [801, 800, 400]);
assert.equal(bundle.components.reduce((sum, line) => sum + line.lineSubtotalMinor, 0), 2001);
for (const line of bundle.components) assert.equal(line.effectiveUnitPriceMinor * line.quantity, line.lineSubtotalMinor);
assert.equal("createBundleAvailability" in contracts, false);
assert.equal("createAdminBundleHandlers" in contracts, false);

`);
    consumerNode(consumer, `
import assert from "node:assert/strict";
import * as pricing from "@openlup/platform/pricing";
import * as contracts from "@openlup/platform/pricing/contracts";
import * as offer from "@openlup/platform/pricing/read-contracts";
for (const name of ["ACQUISITION_TERMS_CAPABILITY", "OFFER_POLICY_V1", "OFFER_POLICY_V2", "OFFER_POLICY_V2_CAPABILITY", "PROMOTION_ENGINE_V1", "PROMOTION_ENGINE_V2"]) {
  assert.ok(offer[name]);
  assert.equal(offer[name], contracts[name], name);
}
assert.equal(pricing.OFFER_POLICY_V2, contracts.OFFER_POLICY_V2);
assert.equal(contracts.ACQUISITION_TERMS_CAPABILITY, "subscription-acquisition.v1");
assert.equal(contracts.COMMERCE_OFFER_PRICING_V3_CONTRACT_VERSION, "commerce.offer-pricing.v3");
assert.equal("selectAcquisitionTerms" in contracts, false);
assert.throws(() => pricing.selectAcquisitionTerms([], "2026-10-01T00:00:00Z", "ZZ", undefined),
  error => error instanceof pricing.AcquisitionTermsError && error.reason === "acquisition_terms_policy_unconfigured");
assert.equal(pricing.acquisitionExpectationChanged(undefined, undefined), false);
assert.equal(pricing.acquisitionExpectationChanged({ revision: "example-a", delivery2DiscountBps: 1700 }, undefined), true);
assert.deepEqual(pricing.acquisitionQuoteBinding(), {});
assert.equal(contracts.COMMERCE_CONTRACT_VERSION, "commerce.v0");
assert.equal("createCommerceQuoteSchemas" in contracts, false);
assert.equal("catalogFactsProvenanceSchema" in contracts, false);
assert.deepEqual(pricing.splitIncludedVat(12300, 2300), { netMinor: 10000, vatMinor: 2300 });
assert.deepEqual(pricing.calculateIncludedVat(12300, 2300), { netMinor: 10000, vatMinor: 2300 });
assert.equal(contracts.COMMERCE_OFFER_PRICING_CONTRACT_VERSION, "commerce.offer-pricing.v1");
assert.equal("createCommerceOfferPricingHandler" in contracts, false);
const readiness = pricing.createOfferPolicyReadinessCache({ now: () => 0 });
assert.equal((await readiness.read({ readOfferPolicyV2Readiness: async () => ({ ready: true }) })).ready, false);
const cache = pricing.createCommerceOfferPricingCache({ ttlMs: 10, now: () => 0 });
const value = { contractVersion: contracts.COMMERCE_OFFER_PRICING_CONTRACT_VERSION };
assert.equal(await cache.read("v1", async () => value), value);
assert.equal(await cache.read("v1", async () => { throw new Error("cached"); }), value);
const { z } = await import("zod");
const schemas = pricing.createCommerceQuoteSchemas({ currencySchema: z.string().regex(/^[A-Z]{3}$/),
  productSlugSchema: z.string().min(1), contextSchema: z.object({ mode: z.enum(["one_time", "subscription"]), promoCodes: z.array(z.string()) }) });
assert(schemas.createQuoteRequestSchema.safeParse({ lines: [{ sku: "ITEM", quantity: 1 }] }).success);
assert(!schemas.createQuoteRequestSchema.safeParse({ mode: "subscription", lines: [{ sku: "ITEM", quantity: 1 }] }).success);
assert(!pricing.quoteDiscountSchema.safeParse({ promotionEngineVersion: "promotion-engine.v2" }).success);
const profile = { included: true, country: "AA", category: "standard", vatRateBps: 2300, legalBasis: "Example" };
assert.throws(() => pricing.assertSupportedCommerceTaxProfile(profile, []), error => error instanceof pricing.CommerceQuoteError && error.code === "UNSUPPORTED_TAX_PROFILE");
assert.equal(pricing.deriveSubscriptionUnitPrice(1490, { discountBps: 1000, roundingQuantumMinor: 10, roundingRule: "FLOOR_TO_QUANTUM" }), 1340);
assert.equal("createPricingPolicyToken" in contracts, false);
assert.equal("subscriptionPricePolicyRevisionSchema" in contracts, false);
assert.throws(() => pricing.pricingPolicySnapshotSchema.parse({ offerPolicyVersion: contracts.OFFER_POLICY_V1, promotionEngineVersion: contracts.PROMOTION_ENGINE_V2 }));
const authority = pricing.createCommercePriceAuthorityPort({ listPriceLists: async () => [] });
await assert.rejects(authority.resolvePrice({ variantId: "item", mode: "one_time", regionCode: "AA", currency: "XXX", channel: "test", atTime: "2026-09-09T00:00:00.000Z" }), error => error instanceof pricing.CommercePriceAuthorityError && error.code === "active_price_list_not_found");
`);
    consumerNode(consumer, `
import assert from "node:assert/strict";
import * as promotions from "@openlup/platform/promotions";
import * as contracts from "@openlup/platform/promotions/contracts";
assert.deepEqual(Object.keys(contracts), []);
// Promotions imports without pg: its store uses only the host executor. The selected
// data gateway retains the existing named missing-pg refusal (proveAdapterRefusals).
assert.equal(typeof promotions.createPostgresCommercePromoDataPort, "function");
let sqlCalls = 0;
const executor = { query: async sql => { sqlCalls++; assert(sql.includes("active_definitions")); return { rows: [{ result: [] }] }; } };
assert.deepEqual(await promotions.createPostgresCommercePromoDataPort(executor).listActivePromotions(), []);
assert.equal(sqlCalls, 1);
assert.deepEqual(promotions.PROMOTIONS_MIGRATIONS.map(unit => unit.position), [47, 48]);
const { applyPromotionCodesV2 } = promotions.createQuotePromotionCodeAdjustments({ minimumProductPayableMinor: 100 });
let reads = 0;
const input = { clientId: null, mode: "one_time", promoCodes: ["save"], referenceProductMinor: 10000,
  subtotalGrossMinor: 10000, shippingGrossMinor: 0, discounts: [], codeRejections: [], atTime: "2026-10-01T00:00:00.000Z" };
const result = await applyPromotionCodesV2({ ...input, port: { async resolve(facts) {
  reads++; assert.equal(facts.purchaseScope, "one_time");
  return { candidates: [{ promotionId: "promotion", codeId: "code", source: "code", name: "Example", code: "SAVE",
    lane: "product", kind: "target_percentage", valueBps: 8000, scopes: ["one_time"], codeRevision: 1,
    definitionFingerprint: "a".repeat(64), minimumReferenceMinor: 0, validTo: null }], codeRejections: [], codeRejectionDetails: [] };
} } });
assert.equal(reads, 1);
assert.equal(result.discounts[0].amountOffMinor, 8000);
const money = amountMinor => ({ amountMinor, currency: "XXX" });
const quote = { currency: "XXX", taxIncluded: true, lines: [], discounts: result.discounts,
  totalGross: money(2000), netTotal: money(2000), taxTotal: money(0), subtotalGross: money(10000), discountTotalGross: money(8000) };
const request = { promoCodes: ["save"] }, keyring = { current: "synthetic-acceptance-key-000000000000000000" }, now = new Date(input.atTime);
const acceptance = promotions.createPromotionQuoteAcceptance({ projectRequest: value => value });
const token = acceptance.issuePromotionQuoteAcceptance({ request, quote, keyring, now });
assert(token);
assert(acceptance.verifyPromotionQuoteAcceptance({ token, request, quote, keyring, now, expectedTotal: quote.totalGross }));
assert(!acceptance.verifyPromotionQuoteAcceptance({ token, request, quote: { ...quote, totalGross: money(2001) }, keyring, now, expectedTotal: quote.totalGross }));
await assert.rejects(applyPromotionCodesV2({ ...input, port: { resolve: async () => { throw new Error("read unavailable"); } } }), /read unavailable/);
assert.throws(() => promotions.resolvePromotionBenefitDefinition({ discount_type: "unknown", discount_value: 0 }), /promotion_v1_benefit_invalid/);
`);
}
