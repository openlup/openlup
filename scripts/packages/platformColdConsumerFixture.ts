/** Shared installed-consumer fixture helpers for platform cold-consumer Vitest suites. */
import { execFileSync } from "node:child_process";
import { copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeAll } from "vitest";
import { packWorkspaceTarballsSync } from "../../tests/helpers/packWorkspaceTarball.ts";
import { isolatedConsumerEnv } from "./pack-manifest-input.ts";
import { ADAPTER_ENTRIES, installA1HostBinding, NON_ADAPTER_ENTRIES } from "./platform-cold-consumer.ts";

export const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

export function createTemporaryTracker() {
  const temporary: string[] = [];
  afterEach(() => {
    for (const path of temporary.splice(0)) rmSync(path, { recursive: true, force: true });
  });
  return {
    track(...paths: string[]) {
      temporary.push(...paths);
    },
    scratch() {
      const path = mkdtempSync(join(tmpdir(), "platform-consumer-falsifier-"));
      temporary.push(path);
      return path;
    },
  };
}

export function packageFixture(consumer: string, name: string, exports: Record<string, unknown>) {
  const path = join(consumer, "node_modules", name);
  mkdirSync(path, { recursive: true });
  writeFileSync(join(path, "package.json"), JSON.stringify({ name, type: "module", exports }));
  writeFileSync(join(path, "index.js"), "export {};\n");
  writeFileSync(join(path, "index.d.ts"), "export interface Synthetic { value: string }\n");
}

export function createConsumerFixture(scratch: () => string): string {
  const consumer = scratch();
  writeFileSync(join(consumer, "package.json"), '{"type":"module"}');
  packageFixture(consumer, "@openlup/core", {
    ".": "./index.js", "./payment": { types: "./dist/payment/index.d.ts", default: "./payment.js" }, "./pricing": { types: "./pricing.d.ts", default: "./index.js" },
    "./readiness": { types: "./dist/readiness/index.d.ts", default: "./readiness.js" },
    "./subscription": { types: "./dist/subscription/index.d.ts", default: "./subscription.js" },
    "./commerce-status": { types: "./dist/commerce-status/index.d.ts", default: "./dist/commerce-status/index.js" },
  });
  cpSync(join(root, "packages/core/dist/pricing/commerceMoneyV2.d.ts"), join(consumer, "node_modules/@openlup/core/pricing.d.ts"));
  writeFileSync(join(consumer, "node_modules/@openlup/core/payment.js"), "export {};\n");
  writeFileSync(join(consumer, "node_modules/@openlup/core/readiness.js"), 'export async function checkReadiness() { throw new Error("synthetic readiness is import-only"); }\n');
  writeFileSync(join(consumer, "node_modules/@openlup/core/subscription.js"), "export const MAX_CADENCE_DAYS = 3660;\n");
  // The built lifecycle and storefront declarations depend on these Core types.
  for (const entry of ["readiness", "outbox", "payment", "subscription", "commerce-status"]) {
    cpSync(join(root, "packages/core/dist", entry), join(consumer, "node_modules/@openlup/core/dist", entry), {
      recursive: true,
      filter: source => entry === "commerce-status" || statSync(source).isDirectory() || source.endsWith(".d.ts"),
    });
  }
  packageFixture(consumer, "@openlup/platform", Object.fromEntries([...NON_ADAPTER_ENTRIES, ...ADAPTER_ENTRIES].map(name => [`./${name}`, { types: "./index.d.ts", default: "./index.js" }])));
  const platformManifest = join(consumer, "node_modules/@openlup/platform/package.json");
  const platformMetadata = JSON.parse(readFileSync(platformManifest, "utf8"));
  platformMetadata.exports["./portability"] = { types: "./portability/index.d.ts", default: "./portability/index.js" };
  platformMetadata.exports["./lifecycle"] = { types: "./lifecycle/index.d.ts", default: "./lifecycle/index.js" };
  platformMetadata.exports["./commerce/server/destinations"].types = "./commerce/server/destinations/index.d.ts";
  platformMetadata.exports["./account-support/contracts"].default = "./contracts.js";
  platformMetadata.exports["./marketing/server"].types = "./marketing-server.d.ts";
  writeFileSync(platformManifest, JSON.stringify(platformMetadata));
  // The real lifecycle entry loads the internal registry, whose types reference the storefront anchors.
  for (const entry of ["_internal", "portability", "lifecycle", "storefront", "catalog/contracts", "commerce/contracts", "commerce/server/destinations"]) {
    cpSync(join(root, "packages/platform/dist", entry), join(consumer, "node_modules/@openlup/platform", entry), { recursive: true });
  }
  writeFileSync(join(consumer, "node_modules/@openlup/platform/contracts.js"), "export {};\n");
  // The server port extends the browser contract with historical commands.
  writeFileSync(join(consumer, "node_modules/@openlup/platform/marketing-server.d.ts"), [
    'import type { AcquisitionCasePort as PortableAcquisitionCasePort } from "./index.js";',
    'export interface AcquisitionCasePort extends PortableAcquisitionCasePort { submit(command: unknown): Promise<unknown>; transition(command: unknown): Promise<unknown> }',
    'export interface AcquisitionCaseDirectDeps { resolveBinding(): Promise<unknown> }',
    'export declare function createAcquisitionCaseHandlers(port: AcquisitionCasePort): unknown;',
    'export declare function createAcquisitionCaseActiveCountDirectHandler(deps: AcquisitionCaseDirectDeps): unknown;',
  ].join("\n") + "\n");
  // The typed consumer registers the payments factory with the composer.
  writeFileSync(join(consumer, "node_modules/@openlup/platform/index.d.ts"), [
    "export interface Synthetic { value: string }",
    'export type TaxQuoteInputV1 = Synthetic;',
    'export type TaxQuoteRequestV1 = { key: string; input: TaxQuoteInputV1 };',
    'export interface TaxCalculationPort { quote(request: TaxQuoteRequestV1): Promise<unknown> }',
    'export type LocalRateTableOptionsV1 = Synthetic;',
    'export type TaxConformanceSubjectV1 = Synthetic;',
    'export type StripeTaxAdapterOptions = Synthetic;',
    'export declare function createStripeTaxAdapter(options: StripeTaxAdapterOptions): TaxCalculationPort;',
    'export declare function localRateTable(options: LocalRateTableOptionsV1): TaxCalculationPort;',
    'export declare function runTaxAdapterConformance(subject: TaxConformanceSubjectV1): Promise<readonly string[]>;',
    'export declare function makeTaxQuoteRequest(key: string, input: TaxQuoteInputV1): TaxQuoteRequestV1;',
    'export declare const taxQuoteRequestV1Schema: { parse(value: unknown): TaxQuoteRequestV1 };',
    'export type PartnerAcquisitionListRequest = { view: "partner_acquisition_v1"; limit: number; cursor?: string };',
    'export type PartnersB2BInquirySubmitRequest = { company: string; country: string; firstName: string; lastName: string; email: string; phone?: string | null; notes?: string | null; openlupInternalCheck?: string };',
    'export declare const partnerAcquisitionListRequestSchema: { parse(value: unknown): PartnerAcquisitionListRequest };',
    'export declare const partnersB2BInquirySubmitRequestSchema: { parse(value: unknown): PartnersB2BInquirySubmitRequest };',
    'export interface PartnerAcquisitionPort { list(query: PartnerAcquisitionListRequest & { actorRef: string }): Promise<unknown>; submit(command: { request: PartnersB2BInquirySubmitRequest; idempotencyKey: string; requesterKey: string; policyVersion: string; sourcePath: "/partners/b2b-inquiries"; acceptedAt: string }): Promise<unknown>; transition(command: { actorRef: string; idempotencyKey: string; request: { id: string; expectedVersion: number; status: "contacted" | "qualified" | "disqualified" | "closed_won" | "closed_lost" } }): Promise<unknown>; close(): Promise<void> }',
    'export type AcquisitionCaseListRequest = { view: "acquisition_case_v1"; limit: number; cursor?: string };',
    'export declare const acquisitionCaseListRequestSchema: { parse(value: unknown): AcquisitionCaseListRequest };',
    'export type PrelaunchAcquisitionListRequest = { view: "prelaunch_acquisition_v1"; limit: number; cursor?: string };',
    'export declare const prelaunchAcquisitionListRequestSchema: { parse(value: unknown): PrelaunchAcquisitionListRequest };',
    'export interface AcquisitionCasePort { list(query: { actorRef: string; scope: "public_tester_application"; limit: number }): Promise<unknown> }',
    'export interface AcquisitionEvidencePort { listSurveys(query: { actorReference: string; view: "acquisition_survey_v1"; limit: number }): Promise<unknown> }',
    'export type AcquisitionNewsletterConsentEvent = { explicitOptInEvidence: boolean };',
    'export interface MarketingResearchSurveySubmitPort { submitSurveyResponse(request: { surveyType: "producer" | "consumer"; responseData: Record<string, unknown> }): Promise<unknown> }',
    'export { buildHeadDescriptor, type HeadDescriptor } from "./seo/metadata.js";',
    'export { organizationLd } from "./seo/jsonLd.js";',
    'export type * from "./contracts/contactLegal.js";',

    'export { tryCompensate, type CheckoutCompensationPort } from "./commerceCheckoutCompensation.js";',
    'export type DbBackedCommerceQuotePortV2Deps = Synthetic; export type QuoteOwnerContext = Synthetic; export type CommerceQuoteV2Request = Synthetic; export type QuoteOutcome = Synthetic;',
    'export interface CommerceQuotePortV2 { createQuote(owner: QuoteOwnerContext, request: CommerceQuoteV2Request): Promise<QuoteOutcome> }',
    'export declare function createDbBackedCommerceQuotePortV2(deps: DbBackedCommerceQuotePortV2Deps): CommerceQuotePortV2;',
    "export type NativeOperatorSubscriptionResult = { outcome: 'refused'; refusalCode: 'operator_subscription_authority_unavailable' };",
    "export interface AccountReadPort<A,L,D> { getAccount(userId: string): Promise<A|null>; listOrders(userId: string, input: {limit:number}): Promise<L|null>; getOrderDetail(userId: string, orderId: string): Promise<D|null> }",
    "export declare function createAccountReadFacade<A,L,D>(ports: { account: Pick<AccountReadPort<A,L,D>, 'getAccount'>; orders: Pick<AccountReadPort<A,L,D>, 'listOrders'|'getOrderDetail'> }): AccountReadPort<A,L,D>;",
    "export interface InvoiceAccessPort { resolveDownload(input: {accountRef:string;orderId:string;documentRef:string}): Promise<unknown> }",

    "export interface CommerceOfferAvailabilityRequestItem { sku: string; productSlug: string; variantId: string; requestedQuantity: number; checkoutMode: \"one_time\" | \"subscription\" }",
    "export interface CommerceOfferAvailabilityPort { getAvailability(input: { items: readonly CommerceOfferAvailabilityRequestItem[] }): Promise<unknown[]> }",
    "export declare function offerAvailabilityRequestItems(variants: readonly { sku: string; slug: string; variantId: string }[], checkoutMode: \"one_time\" | \"subscription\"): CommerceOfferAvailabilityRequestItem[];",
    "export type InvoiceSellerRevision = { seller: object; revisionRef: string }; export type InvoiceDocumentIdentity = Synthetic; export type InvoiceProviderPort = Synthetic; export type InvoiceSettlementPort = Synthetic; export type InvoiceSettlementItem = Synthetic; export type InvoiceDutyReadback = Synthetic; export type InvoiceUnsupported = Synthetic; export type InvoiceDiagnosticCode = Synthetic; export type InvoiceProof = Synthetic; export type InvoiceClearanceObservation = Synthetic; export type InvoiceFacts = Synthetic; export type InvoiceLine = Synthetic; export type InvoiceSeller = Synthetic; export type InvoiceBuyer = Synthetic; export type InvoiceIdentity = Synthetic; export type InvoiceWriteResult = Synthetic; export type InvoiceArtifactResult = Synthetic; export type InvoiceSettlementResult = Synthetic; export type InvoiceCompanyLookupPort = Synthetic; export type { InvoiceStorePort } from \"./invoicing-contracts/index.js\"; export type InvoiceHostPorts = Synthetic; export type InvoiceServicesOptions = Synthetic;",
    "export interface InvoiceCapabilities { providerRef: string }",
    "export interface InvoiceReadbackResult { kind: 'absent'; identity: InvoiceIdentity; evidence: { exact: true; complete: true; scope: InvoiceIdentity; evidenceRef: string; fingerprint: string; observedAt: string } }",
    "export interface InvoiceServices { run(operation: string): Promise<unknown> } export declare function createInvoiceServices(input: unknown): InvoiceServices; export declare function createInvoiceContribution(input: unknown): unknown; export declare function claimInvoiceSellerRevision(input: unknown): Promise<unknown>;",
    "export declare function readInvoiceCapabilities(input: unknown): unknown;",
    "export declare function createNativeUnsupportedInvoicePorts(): unknown;",
    "export declare function runInvoiceAdapterConformance(subjects: readonly unknown[]): Promise<unknown>;",
    "export interface FulfillmentServicesOptions {}",
    "export interface FulfillmentServices { runDispatch(): Promise<unknown> }",
    "export declare function createFulfillmentServices(options: FulfillmentServicesOptions): FulfillmentServices;",
    "export declare function createFulfillmentContribution(input: unknown): unknown;",
    "export declare function createPaymentServices(): { run<T>(work: (port: { kind: \"truth\" }) => Promise<T>): Promise<T> } | null;",
    "export declare function createBundleComposer(binders: { blob: () => null; fulfillment?: () => FulfillmentServices | null; payments?: () => { run<T>(work: (port: unknown) => Promise<T>): Promise<T> } | null }): unknown;",
  ].join("\n") + "\n");
  copyFileSync(join(root, "packages/platform/dist/commerce/server/commerceCheckoutCompensation.d.ts"), join(consumer, "node_modules/@openlup/platform/commerceCheckoutCompensation.d.ts"));
  cpSync(join(root, "packages/platform/src/invoicing/contracts"), join(consumer, "node_modules/@openlup/platform/invoicing-contracts"), { recursive: true });
  const platformRoot = join(consumer, "node_modules/@openlup/platform");
  mkdirSync(join(platformRoot, "seo"), { recursive: true });
  for (const file of ["metadata", "jsonLd", "urls"]) copyFileSync(join(root, `packages/platform/dist/marketing/seo/${file}.d.ts`), join(platformRoot, `seo/${file}.d.ts`));
  mkdirSync(join(platformRoot, "contracts"), { recursive: true });
  for (const file of ["contactLegal", "headDescriptor", "offer"]) copyFileSync(join(root, `packages/platform/dist/marketing/contracts/${file}.d.ts`), join(platformRoot, `contracts/${file}.d.ts`));
  // The lifecycle entry is copied from the build and loads zod at runtime, so the consumer gets the real package.
  cpSync(join(root, "node_modules/zod"), join(consumer, "node_modules/zod"), { recursive: true });
  return consumer;
}

export function packedA1Fixture(consumer: string): string {
  writeFileSync(join(consumer, "package.json"), '{"type":"module"}');
  const names = ["core", "platform"] as const;
  const tarballs = packWorkspaceTarballsSync(
    names.map((name) => join(root, "packages", name)),
    consumer,
    { env: { ...isolatedConsumerEnv(), npm_config_cache: join(consumer, "cache") } },
  );
  const tarExecutable = existsSync("/usr/bin/tar") ? "/usr/bin/tar" : "/bin/tar";
  for (const [index, name] of names.entries()) {
    const target = join(consumer, "node_modules/@openlup", name);
    mkdirSync(target, { recursive: true });
    execFileSync(tarExecutable, ["-xzf", tarballs[index]!, "-C", target, "--strip-components=1"], {
      env: { PATH: "/usr/bin:/bin" },
    });
  }
  cpSync(join(root, "node_modules/zod"), join(consumer, "node_modules/zod"), { recursive: true });
  installA1HostBinding(consumer);
  return consumer;
}

export function createPackedA1Fixture(): () => string {
  let packedA1Consumer = "";
  const packedA1Originals: [string, Buffer][] = [];
  beforeAll(() => {
    packedA1Consumer = mkdtempSync(join(tmpdir(), "platform-consumer-falsifier-"));
    packedA1Fixture(packedA1Consumer);
    for (const path of ["node_modules/@openlup/platform/package.json", "server/runtime/communications/a1ReferenceBinding.js"]) {
      const fullPath = join(packedA1Consumer, path);
      packedA1Originals.push([fullPath, readFileSync(fullPath)]);
    }
  }, 60_000);
  afterAll(() => {
    if (packedA1Consumer) rmSync(packedA1Consumer, { recursive: true, force: true });
  });
  return () => {
    for (const [path, source] of packedA1Originals) writeFileSync(path, source);
    return packedA1Consumer;
  };
}
