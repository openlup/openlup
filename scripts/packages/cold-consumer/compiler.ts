/** TypeScript compilation witnesses for installed consumer surfaces. */
import { lstatSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { isolatedConsumerEnv } from "../pack-manifest-input.ts";
import { REFERENCE_DELEGATION_TYPES } from "../reference-delegation-consumer-proof.ts";
import { command, commandAsync } from "./harness.ts";

/** Separate incremental build info by optional-peer stage and compiler options inside one consumer root. */
export function consumerTsBuildInfo(consumer: string, profile: string): string {
  const stage = lstatSync(join(consumer, "node_modules/@types/pg"), { throwIfNoEntry: false }) ? "peers" : "cold";
  return join(consumer, `.tsbuildinfo-${stage}-${profile}`);
}

export async function compileTypeFilesBatchAsync(
  consumer: string,
  compiler: string,
  profile: string,
  files: readonly string[],
  options: { skipLibCheck?: boolean; target?: "ES2020" | "ES2022"; env?: NodeJS.ProcessEnv } = {},
): Promise<void> {
  const skipLibCheck = options.skipLibCheck ?? false;
  const target = options.target ?? "ES2022";
  const outcomes = await Promise.allSettled((["NodeNext", "Bundler"] as const).map(async (mode) => {
    const configuration = join(consumer, `${profile}-${mode.toLowerCase()}-tsconfig.json`);
    writeFileSync(configuration, JSON.stringify({
      compilerOptions: {
        target,
        module: mode === "NodeNext" ? "NodeNext" : "ESNext",
        moduleResolution: mode,
        strict: true,
        skipLibCheck,
        noEmit: true,
        types: ["node"],
        typeRoots: [join(consumer, "node_modules/@types")],
        incremental: true,
        tsBuildInfoFile: consumerTsBuildInfo(consumer, `${profile}-${mode}`),
      },
      files,
    }));
    return await commandAsync(process.execPath, [compiler, "-p", configuration], consumer, options.env);
  }));
  const failures: unknown[] = [];
  for (const outcome of outcomes) {
    if (outcome.status === "fulfilled") {
      if (outcome.value) process.stdout.write(outcome.value);
    } else {
      failures.push(outcome.reason);
    }
  }
  if (failures.length === 1) throw failures[0];
  if (failures.length > 1) {
    throw new AggregateError(failures, `TypeScript batch ${profile} failed in multiple resolution modes`);
  }
}

export function writeMarketingAnalyticsConsumerSource(consumer: string): string {
  const file = join(consumer, "marketing-analytics.ts");
  writeFileSync(file, [
    'import { createAnalyticsDataLayer, projectPaidPurchase, selectMarketingHistoricalConsentTime } from "@openlup/platform/marketing";',
    'import type { AnalyticsEventMap, PurchaseOrder, MarketingHistoricalConsentCommand } from "@openlup/platform/marketing/contracts";',
    'const analytics = createAnalyticsDataLayer<"choose" | "confirm">();',
    'analytics.pushAnalyticsEvent("configurator_step_view", { step_number: 1, step_name: "choose" });',
    '// @ts-expect-error the host literal union stays closed',
    'analytics.pushAnalyticsEvent("configurator_step_view", { step_number: 1, step_name: "other" });',
    'declare const order: PurchaseOrder;',
    'export const purchase: AnalyticsEventMap["purchase"] | null = projectPaidPurchase(order);',
    'declare const command: MarketingHistoricalConsentCommand;',
    'export const consent = selectMarketingHistoricalConsentTime({ command, state: { consent: "unknown", suppressions: [] }, now: new Date() });',
  ].join("\n"));
  return file;
}

/** Installed type witness for neutral analytics facts and host step literals. */
export function compileMarketingAnalyticsConsumer(consumer: string, compiler: string): void {
  const file = writeMarketingAnalyticsConsumerSource(consumer);
  for (const mode of ["NodeNext", "Bundler"]) {
    const configuration = join(consumer, "marketing-analytics-tsconfig.json");
    writeFileSync(configuration, JSON.stringify({ compilerOptions: {
      target: "ES2020", module: mode === "NodeNext" ? "NodeNext" : "ESNext", moduleResolution: mode,
      strict: true, skipLibCheck: false, noEmit: true, types: ["node"],
      typeRoots: [join(consumer, "node_modules/@types")],
      incremental: true, tsBuildInfoFile: consumerTsBuildInfo(consumer, `marketing-${mode}`),
    }, files: [file] }));
    process.stdout.write(command(process.execPath, [compiler, "-p", configuration], consumer));
  }
}

export function writeOperationsConsumerSource(consumer: string): string {
  const file = join(consumer, "operations-types.ts");
  writeFileSync(file, `
import { createOperationsClients } from "@openlup/platform/operations";
import type { OperationsRequestBff } from "@openlup/platform/operations";
import type { PlatformControlPlanePort } from "@openlup/platform/operations/contracts";
import { runPlatformWatchdog } from "@openlup/platform/operations/server";
declare const requestBff: OperationsRequestBff;
const clients=createOperationsClients(requestBff);
const setting: {key:string;saved:true}=await clients.updateAdminSetting("token",{key:"enabled",value:true});
const pipeline: {emailSendCount:number}=await clients.getAdminPipeline("token");
// @ts-expect-error a setting write does not return a pipeline result
const wrong: {emailSendCount:number}=await clients.updateAdminSetting("token",{key:"enabled",value:true});
// @ts-expect-error values remain the existing scalar setting contract
clients.updateAdminSetting("token",{key:"enabled",value:{invented:true}});
declare const control: PlatformControlPlanePort;
control.mutateControlPlane({action:"set-control",idempotencyKey:"key",controlKey:"enabled",enabled:true});
// @ts-expect-error heartbeat inputs cannot masquerade as control writes
control.mutateControlPlane({action:"set-control",idempotencyKey:"key",health:"healthy"});
declare const ledgerPort: import("@openlup/platform/operations/contracts").AlertLedgerPort;
declare const sinkPort: import("@openlup/platform/operations/contracts").AlertSinkPort;
runPlatformWatchdog({evidencePort:{collectSnapshot:async()=>({checkedAt:"instant",sample:7})},ledgerPort,sinkPort,catalog:[{name:"example"}],checkOnly:true,evaluate(snapshot,catalog){const sample:number=snapshot.sample;const name:string=catalog[0].name;void sample;void name;return [];}});
declare const hostLedger: import("@openlup/platform/operations/contracts").AlertLedgerPort<"operator-pager">;
declare const hostSink: import("@openlup/platform/operations/contracts").AlertSinkPort<"operator-pager">;
const hostDecision: import("@openlup/platform/operations/contracts").AlertDecision<"operator-pager">={dedupeKey:"example",severity:"p0",owner:"ops",runbookUrl:"/runbook",title:"Example",message:"Synthetic",channels:["operator-pager"],payload:{}};
const hostRun=await runPlatformWatchdog({evidencePort:{collectSnapshot:async()=>({checkedAt:"instant"})},ledgerPort:hostLedger,sinkPort:hostSink,catalog:[],checkOnly:false,evaluate:()=>[hostDecision]});
const hostChannel: "operator-pager"=hostRun.decisions[0].channels[0];
// @ts-expect-error the host sink preserves its own channel key
hostSink.send({...hostDecision,channels:["other-channel"]},{id:"alert",dedupeKey:"example",status:"open",severity:"p0",lastNotifiedAt:null});
const otherDecision: import("@openlup/platform/operations/contracts").AlertDecision<"other-channel">={...hostDecision,channels:["other-channel"]};
// @ts-expect-error composition cannot widen a narrow host sink/ledger to another channel
runPlatformWatchdog({evidencePort:{collectSnapshot:async()=>({checkedAt:"instant"})},ledgerPort:hostLedger,sinkPort:hostSink,catalog:[],checkOnly:false,evaluate:()=>[otherDecision]});
void setting;void pipeline;void wrong;void hostChannel;
`);
  return file;
}

/** Two separate methods keep their own request and result shapes in both module-resolution modes. */
export function compileOperationsConsumer(consumer: string, compiler: string): void {
  const file = writeOperationsConsumerSource(consumer);
  const configuration=join(consumer,"operations-types.json");
  for(const [module,moduleResolution] of [["NodeNext","NodeNext"],["ESNext","Bundler"]]) {
    writeFileSync(configuration,JSON.stringify({compilerOptions:{module,moduleResolution,target:"ES2022",strict:true,noEmit:true,skipLibCheck:false,types:["node"],typeRoots:[join(consumer,"node_modules/@types")],incremental:true,tsBuildInfoFile:consumerTsBuildInfo(consumer,`operations-${moduleResolution}`)},files:[file]}));
    command(process.execPath,[compiler,"-p",configuration],consumer,isolatedConsumerEnv());
  }
}

export function writeS3LoaderConsumerSources(consumer: string): string[] {
  const legacyFile = join(consumer, "s3-loader-legacy.ts");
  writeFileSync(legacyFile, `
import { createS3ClientFromEnv } from "@openlup/platform/blob";

const sdk151 = {
  S3Client: class { async send() { return { Contents: [{ Key: "example" }] }; } },
  PutObjectCommand: class {
    constructor(readonly input: { Bucket: string; Key: string; Body: Uint8Array | Buffer; ContentType?: string }) {}
  },
  HeadObjectCommand: class {},
  DeleteObjectCommand: class {},
  ListObjectsV2Command: class {},
};
const legacy = () => sdk151;
export const clientWithRequiredPutBody = createS3ClientFromEnv({}, legacy);

class LegacyResult {
  Contents = [{ Key: "example" }];
  private Body = "opaque";
}
export const clientWithPrivateResultBody = createS3ClientFromEnv({}, () => ({
  ...sdk151,
  PutObjectCommand: class {},
  S3Client: class { async send() { return new LegacyResult(); } },
}));

export const clientWithExtraGetCommand = createS3ClientFromEnv({}, () => ({
  ...sdk151,
  PutObjectCommand: class {},
  GetObjectCommand: class {
    constructor(readonly input: { Bucket: string; Key: string; Tenant: string }) {}
  },
}));

export const clientWithLegacyChecksumOption = createS3ClientFromEnv({}, () => ({
  ...sdk151,
  PutObjectCommand: class {},
  S3Client: class {
    constructor(readonly config: { region: string; forcePathStyle: boolean; requestChecksumCalculation?: "WHEN_SUPPORTED" }) {}
    async send() { return { Contents: [{ Key: "example" }] }; }
  },
}));

export const clientWithLegacyPutCondition = createS3ClientFromEnv({}, () => ({
  ...sdk151,
  PutObjectCommand: class {
    constructor(readonly input: { Bucket: string; Key: string; ContentType?: string; IfNoneMatch?: number }) {}
  },
}));

export const clientWithLegacyContinuationToken = createS3ClientFromEnv({}, () => ({
  ...sdk151,
  PutObjectCommand: class {},
  ListObjectsV2Command: class {
    constructor(readonly input: { Bucket: string; Prefix?: string; ContinuationToken?: number }) {}
  },
}));

export function make(l?: typeof legacy) {
  return createS3ClientFromEnv({}, l);
}
declare const inject: boolean;
export const conditionalClient = createS3ClientFromEnv({}, inject ? () => sdk151 : undefined);
export const loadSdk: NonNullable<Parameters<typeof createS3ClientFromEnv>[1]> = () => sdk151;
`);

  const currentFile = join(consumer, "s3-loader-current.ts");
  writeFileSync(currentFile, `
import { createS3ClientFromEnv, type S3ObjectClient } from "@openlup/platform/blob";

type LoaderSdk = ReturnType<NonNullable<Parameters<typeof createS3ClientFromEnv>[1]>>;
export function usePresigner(sdk: LoaderSdk) {
  return createS3ClientFromEnv({}, () => sdk, () => ({
    async getSignedUrl(client, command) {
      const { Body } = await client.send(command);
      const readable: Awaited<ReturnType<NonNullable<S3ObjectClient["getObject"]>>>["Body"] = Body;
      return String(readable);
    },
  }));
}
`);

  return [legacyFile, currentFile];
}

/** Compile legacy and current S3 loader calls against the installed declarations. */
export function compileS3LoaderConsumer(consumer: string, compiler: string): void {
  const files = writeS3LoaderConsumerSources(consumer);
  const configuration = join(consumer, "s3-loader-tsconfig.json");
  for (const mode of ["NodeNext", "Bundler"]) {
    writeFileSync(configuration, JSON.stringify({ compilerOptions: {
      target: "ES2022", module: mode === "NodeNext" ? "NodeNext" : "ESNext", moduleResolution: mode,
      strict: true, skipLibCheck: false, noEmit: true, types: ["node"],
      typeRoots: [join(consumer, "node_modules/@types")],
      incremental: true, tsBuildInfoFile: consumerTsBuildInfo(consumer, `s3-${mode}`),
    }, files }));
    command(process.execPath, [compiler, "-p", configuration], consumer);
    console.log(`S3 loader declarations PASS (${mode})`);
  }
}

export function writeConsumerSources(
  consumer: string,
  entries: readonly string[],
  taxAdapterEntry: string,
  fileName = "consumer.ts",
): string {
  const file = join(consumer, fileName);
  const surfaces = entries.map((name, index) => `import type * as Entry${index} from "@openlup/platform/${name}";\nexport type Surface${index} = typeof Entry${index};`);
  if (entries.includes("tax") && entries.includes("tax/contracts")) surfaces.push(
    'import { localRateTable, makeTaxQuoteRequest, runTaxAdapterConformance, type LocalRateTableOptionsV1, type TaxConformanceSubjectV1 } from "@openlup/platform/tax";',
    'import { taxQuoteRequestV1Schema, type TaxCalculationPort, type TaxQuoteInputV1 } from "@openlup/platform/tax/contracts";',
    'declare const options: LocalRateTableOptionsV1, subject: TaxConformanceSubjectV1, taxInput: TaxQuoteInputV1;',
    'const taxAdapter: TaxCalculationPort = localRateTable(options);',
    'export const taxQualification = () => runTaxAdapterConformance(subject);',
    'export const taxQuote = taxAdapter.quote(taxQuoteRequestV1Schema.parse(makeTaxQuoteRequest("quote", taxInput)));',
  );
  if (entries.includes(taxAdapterEntry)) surfaces.push(
    `import { createStripeTaxAdapter, makeStripeTaxRequestDigest, type StripeTaxAdapterOptions } from "@openlup/platform/${taxAdapterEntry}";`,
    'declare const taxProviderOptions: StripeTaxAdapterOptions;',
    'export const configuredTaxProvider = () => createStripeTaxAdapter(taxProviderOptions);',
    'export const reserveTaxEffect = makeStripeTaxRequestDigest;',
  );
  if (entries.includes("marketing") && entries.includes("marketing/contracts")) surfaces.push([
    'import { acquisitionCaseListRequestSchema, prelaunchAcquisitionListRequestSchema, buildHeadDescriptor, organizationLd, type HeadDescriptor } from "@openlup/platform/marketing";',
    'import type { AcquisitionCaseListRequest, AcquisitionNewsletterConsentEvent, MarketingResearchSurveySubmitPort, AcquisitionCasePort, AcquisitionEvidencePort, PrelaunchAcquisitionListRequest, ContactContent, LegalDocumentContent, PrivacyProcessorDisclosure } from "@openlup/platform/marketing/contracts";',
    'import { partnerAcquisitionListRequestSchema, partnersB2BInquirySubmitRequestSchema } from "@openlup/platform/marketing";',
    'import type { PartnerAcquisitionPort, PartnerAcquisitionListRequest, PartnersB2BInquirySubmitRequest } from "@openlup/platform/marketing/contracts";',
    'export const partnerList: PartnerAcquisitionListRequest = partnerAcquisitionListRequestSchema.parse({ view: "partner_acquisition_v1" });',
    'export const partnerSubmit: PartnersB2BInquirySubmitRequest = partnersB2BInquirySubmitRequestSchema.parse({ company: "North Studio", country: "GB", firstName: "Ada", lastName: "Vale", email: "ada@studio.example" });',
    'declare const partnerPort: PartnerAcquisitionPort;',
    'export const partnerRows = partnerPort.list({ ...partnerList, actorRef: "actor" });',
    'export const partnerCaptured = partnerPort.submit({ request: partnerSubmit, idempotencyKey: "partner-key", requesterKey: "requester", policyVersion: "privacy-v1", sourcePath: "/partners/b2b-inquiries", acceptedAt: "2026-01-12T10:00:00Z" });',
    'export const marketingRequest: AcquisitionCaseListRequest = acquisitionCaseListRequestSchema.parse({ view: "acquisition_case_v1" });',
    '// @ts-expect-error parsed default is required in the output type',
    'export const missingMarketingLimit: AcquisitionCaseListRequest = { view: "acquisition_case_v1" };',
    'export const prelaunchRequest: PrelaunchAcquisitionListRequest = prelaunchAcquisitionListRequestSchema.parse({ view: "prelaunch_acquisition_v1" });',
    'declare const casePort: AcquisitionCasePort;',
    'export const caseList = casePort.list({ actorRef: "actor:one", scope: "public_tester_application", limit: 25 });',
    '// @ts-expect-error retired submission is application-owned',
    'casePort.submit({});',
    'declare const evidencePort: AcquisitionEvidencePort;',
    'export const surveyList = evidencePort.listSurveys({ actorReference: "actor:one", view: "acquisition_survey_v1", limit: 50 });',
    'declare const marketingEvent: AcquisitionNewsletterConsentEvent;',
    'export const explicitConsent: boolean = marketingEvent.explicitOptInEvidence;',
    'declare const surveyPort: MarketingResearchSurveySubmitPort;',
    'export const surveyResult = surveyPort.submitSurveyResponse({ surveyType: "consumer", responseData: { answer: true } });',
    'declare const contact: ContactContent;',
    'export const processor: PrivacyProcessorDisclosure = { processorName: "Example Processor", purpose: "Example purpose", dataCategories: ["Example data"] };',
    'export const legal: LegalDocumentContent = { title: "Example document", intro: "Example introduction", sections: [{ title: "Example section", body: "Example body" }] };',
    'export const contactInput: ContactContent = { organization: contact.organization, supportEmail: "support@example.invalid", addressLine: "Example address", registrationIdentifiers: [] };',
    'export const siteIdentity = contact.organization.name;',
    'export const processorName = processor.processorName;',
    'export const head: HeadDescriptor = buildHeadDescriptor({ origin: "https://shop.example", route: { id: "home", locale: "alpha", canonicalPath: "/" }, routes: [], xDefaultLocale: "alpha", htmlLang: "alpha", title: "Example", description: "Example content", siteName: "Example Store", ogImage: "https://shop.example/image.png", ogImageWidth: 1200, ogImageHeight: 630, twitterHandle: "@example", ogLocale: "alpha", twitterImage: "https://shop.example/card.png", jsonLd: organizationLd("https://shop.example", "Organization", contact.organization) });',
    '// @ts-expect-error organization facts are required for contact content',
    'const missingContact: ContactContent = { supportEmail: "support@example.invalid", addressLine: "Example address", registrationIdentifiers: [] };',
    '// @ts-expect-error legal document sections are required',
    'const missingSections: LegalDocumentContent = { title: "Example", intro: "Example introduction" };',
    '// @ts-expect-error processor data categories are required',
    'const missingCategories: PrivacyProcessorDisclosure = { processorName: "Example", purpose: "Example purpose" };',
    'void missingContact; void missingSections; void missingCategories;',
  ].join("\n"));
  if (entries.includes("marketing/server")) surfaces.push([
    'import { createAcquisitionCaseHandlers, createAcquisitionCaseActiveCountDirectHandler } from "@openlup/platform/marketing/server";',
    'import type { AcquisitionCasePort as ServerAcquisitionCasePort, AcquisitionCaseDirectDeps } from "@openlup/platform/marketing/server";',
    'declare const acquisitionPort: ServerAcquisitionCasePort;',
    'declare const acquisitionDirect: AcquisitionCaseDirectDeps;',
    'export const acquisitionHandlers = createAcquisitionCaseHandlers(acquisitionPort);',
    'export const acquisitionCount = createAcquisitionCaseActiveCountDirectHandler(acquisitionDirect);',
  ].join("\n"));
  if (entries.includes("lifecycle")) surfaces.push([
    'import { planAppUpgrade, applyAppUpgrade, inspectLegacyPostgresInstallRoles } from "@openlup/platform/lifecycle";',
    'import type { AppVersionSnapshot, AppUpgradeInput, AppUpgradePlan, PostgresInstallQuery, LegacyPostgresInstallRequest, LegacyPostgresInstallRoleReport } from "@openlup/platform/lifecycle";',
    'declare const from: AppVersionSnapshot; declare const to: AppVersionSnapshot;',
    'const upgrade: AppUpgradeInput = { root: "/example-app", from, to, schemaVersion: 2 };',
    'export const plannedUpgrade: Promise<AppUpgradePlan> = planAppUpgrade(upgrade);',
    'export const appliedUpgrade = applyAppUpgrade(upgrade);',
    'declare const roleDb: PostgresInstallQuery;',
    'const roleRequest: LegacyPostgresInstallRequest = { migrationLogin: "migration", runtimeLogin: "migration", roleMode: "installer-managed" };',
    'export const legacyRoles: Promise<LegacyPostgresInstallRoleReport> = inspectLegacyPostgresInstallRoles(roleDb, roleRequest);',
    '// @ts-expect-error qualification modes are explicit and do not imply install readiness',
    'inspectLegacyPostgresInstallRoles(roleDb, { ...roleRequest, roleMode: "ready" });',
    '// @ts-expect-error schema admission uses an explicit integer ordinal',
    'planAppUpgrade({ ...upgrade, schemaVersion: "2" });',
  ].join("\n"));
  if (entries.includes("portability")) surfaces.push([
    'import { captureCompatiblePostgresRows, restoreCompatiblePostgresRows, copyTransferObjects } from "@openlup/platform/portability";',
    'import type { CompatiblePostgresSnapshot, CompatiblePostgresTarget, CompatiblePostgresPacket, TransferObjectInventory, TransferObjectStore } from "@openlup/platform/portability";',
    'declare const source: CompatiblePostgresSnapshot; declare const target: CompatiblePostgresTarget;',
    'export const captured: Promise<CompatiblePostgresPacket> = captureCompatiblePostgresRows({source,sourceId:"source",catalogueId:"catalogue",tables:["outbox_events"],maximumRows:10,maximumBytes:1024});',
    'export const restored = restoreCompatiblePostgresRows({target,catalogueId:"catalogue",packet:await captured});',
    'declare const inventory: TransferObjectInventory; declare const objects: TransferObjectStore;',
    'export const copied = copyTransferObjects({inventory,source:objects,destination:objects,accessMapping:{private:"private"},maximumObjectBytes:1024,maximumTotalBytes:1024});',
    '// @ts-expect-error migration ledgers are not compatible data candidates',
    'captureCompatiblePostgresRows({source,sourceId:"source",catalogueId:"catalogue",tables:["platform_schema_migrations"],maximumRows:10,maximumBytes:1024});',
  ].join("\n"));
  if (entries.includes("commerce/server")) surfaces.push([
    'import { tryCompensate, createDbBackedCommerceQuotePortV2 } from "@openlup/platform/commerce/server";',
    'import type { CheckoutCompensationPort, CommerceQuotePortV2, CommerceQuoteV2Request, DbBackedCommerceQuotePortV2Deps, QuoteOwnerContext, QuoteOutcome } from "@openlup/platform/commerce/server";',
    'declare const compensationPort: CheckoutCompensationPort;',
    'export const compensationResult: Promise<void> = tryCompensate(compensationPort, "intent-key", "order-1");',
    'declare const deps: DbBackedCommerceQuotePortV2Deps, owner: QuoteOwnerContext, request: CommerceQuoteV2Request;',
    'const quotes: CommerceQuotePortV2 = createDbBackedCommerceQuotePortV2(deps);',
    'export const nativeQuote: Promise<QuoteOutcome> = quotes.createQuote(owner, request);',
  ].join("\n"));
  if (entries.includes("commerce/server/destinations")) surfaces.push([
    'import { createPostgresDestinationPort } from "@openlup/platform/commerce/server/destinations";',
    'import type { DestinationDocument, DestinationQueryExecutor } from "@openlup/platform/commerce/server/destinations";',
    'declare const destinationDb: DestinationQueryExecutor;',
    'const destinationPort = createPostgresDestinationPort(destinationDb);',
    'export const destination: DestinationDocument = await destinationPort.read("order", "order-1");',
  ].join("\n"));
  if (entries.includes("commerce") && entries.includes("commerce/contracts")) surfaces.push([
    'import { offerAvailabilityRequestItems } from "@openlup/platform/commerce";',
    'import type { CommerceOfferAvailabilityPort } from "@openlup/platform/commerce/contracts";',
    'export const commerceItems = offerAvailabilityRequestItems([], "one_time");',
    'declare const commercePort: CommerceOfferAvailabilityPort;',
    'export const commerceResult = commercePort.getAvailability({ items: commerceItems });',
    '// @ts-expect-error checkout mode is a closed contract',
    'offerAvailabilityRequestItems([], "unsupported");',
  ].join("\n"));
  if (entries.includes("account-support") && entries.includes("account-support/contracts")) surfaces.push([
    'import { createAccountReadFacade } from "@openlup/platform/account-support";',
    'import type { AccountReadPort, InvoiceAccessPort, NativeOperatorSubscriptionResult } from "@openlup/platform/account-support/contracts";',
    'export const nativeRefusal: NativeOperatorSubscriptionResult = { outcome: "refused", refusalCode: "operator_subscription_authority_unavailable" };',
    'const accountRead: AccountReadPort<{ revision: string }, { orders: string[] }, { orderId: string }> = createAccountReadFacade({ account: { getAccount: async () => ({ revision: "original" }) }, orders: { listOrders: async () => ({ orders: [] }), getOrderDetail: async (_userId, orderId) => ({ orderId }) } });',
    'export const accountResult = accountRead.listOrders("principal-a", { limit: 17 });',
    '// @ts-expect-error cursor pagination is not an owner capability',
    'accountRead.listOrders("principal-a", { limit: 17, cursor: "invented" });',
    'declare const invoiceAccess: InvoiceAccessPort;',
    '// @ts-expect-error account and order scope are required for download authorization',
    'invoiceAccess.resolveDownload({ documentRef: "document-a" });',
  ].join("\n"));
  // The composer's structural payments slot must accept the payments factory result for typed hosts.
  if (entries.includes("composition") && entries.includes("payments")) surfaces.push([
    'import { createBundleComposer } from "@openlup/platform/composition";',
    'import type { createPaymentServices } from "@openlup/platform/payments";',
    "declare const services: NonNullable<ReturnType<typeof createPaymentServices>>;",
    "export const composedWithPayments = createBundleComposer({ blob: () => null, payments: () => services });",
  ].join("\n"));
  if (entries.includes("fulfillment") && entries.includes("fulfillment/contracts") && entries.includes("composition")) surfaces.push([
    'import { createFulfillmentServices } from "@openlup/platform/fulfillment";',
    'import { createFulfillmentContribution, createBundleComposer as composeFulfillment } from "@openlup/platform/composition";',
    'import type { FulfillmentServicesOptions, FulfillmentServices } from "@openlup/platform/fulfillment/contracts";',
    'declare const fulfillmentOptions: FulfillmentServicesOptions;',
    'const fulfillment: FulfillmentServices = createFulfillmentServices(fulfillmentOptions);',
    'export const composedFulfillment = composeFulfillment({blob:()=>null,fulfillment:()=>fulfillment});',
    'export const fulfillmentContribution = createFulfillmentContribution({version:"0.21.0",requiredSchema:{version:"fixture",migration:"fixture",objects:[]},fulfillment:{dispatch:fulfillment.runDispatch},handlers:[],schedules:[],routes:[]});',
  ].join("\n"));
  if (entries.includes("invoicing") && entries.includes("invoicing/contracts")) surfaces.push([
    'import { createInvoiceServices, createInvoiceContribution, claimInvoiceSellerRevision, type InvoiceServices, readInvoiceCapabilities, createNativeUnsupportedInvoicePorts, runInvoiceAdapterConformance } from "@openlup/platform/invoicing";',
    'import type { InvoiceFacts, InvoiceLine, InvoiceSeller, InvoiceBuyer, InvoiceIdentity, InvoiceWriteResult, InvoiceReadbackResult, InvoiceArtifactResult, InvoiceSettlementResult, InvoiceCapabilities, InvoiceCompanyLookupPort, InvoiceStorePort, InvoiceHostPorts, InvoiceServicesOptions, InvoiceDocumentIdentity, InvoiceProviderPort, InvoiceSettlementPort, InvoiceSettlementItem, InvoiceDutyReadback, InvoiceUnsupported, InvoiceDiagnosticCode, InvoiceProof, InvoiceClearanceObservation, InvoiceSellerRevision } from "@openlup/platform/invoicing/contracts";',
    'declare const invoiceCapability: InvoiceCapabilities;',
    'declare const invoiceOptions: InvoiceServicesOptions;',
    'export const invoiceServices: InvoiceServices = createInvoiceServices({ ...invoiceOptions, factories: {} });',
    'export const invoiceRun: Promise<unknown> = invoiceServices.run("issue");',
    'declare const sellerRevision: InvoiceSellerRevision;',
    'export const selectedSeller = claimInvoiceSellerRevision(async () => ({ kind: "found", ...sellerRevision }));',
    'export const invoiceContribution = createInvoiceContribution({ version: "test", requiredSchema: { version: "complete", migration: "complete", objects: [] }, invoicing: {}, handlers: [], routes: [], schedules: [] });',
    'export const unsupportedInvoices = createNativeUnsupportedInvoicePorts();',
    'export type InvoiceConformanceSubject = Parameters<typeof runInvoiceAdapterConformance>[0][number];',
    'export const invoiceSelection = readInvoiceCapabilities({ enabled: true, selection: { providerRef: invoiceCapability.providerRef }, capability: invoiceCapability });',
    'export type InvoiceConsumer = [InvoiceFacts, InvoiceLine, InvoiceSeller, InvoiceBuyer, InvoiceIdentity, InvoiceWriteResult, InvoiceReadbackResult, InvoiceArtifactResult, InvoiceSettlementResult, InvoiceCompanyLookupPort, InvoiceStorePort, InvoiceHostPorts, InvoiceServicesOptions, InvoiceDocumentIdentity, InvoiceProviderPort, InvoiceSettlementPort, InvoiceSettlementItem, InvoiceDutyReadback, InvoiceUnsupported, InvoiceDiagnosticCode, InvoiceProof, InvoiceClearanceObservation];',
    // CI compiles the 14 pinned SQL seam mappings from portFit.test.ts against installed types.
    // Distribute over union arms so absent evidence and before_send phase cannot disappear.
    'type RequiredKeys<T> = T extends object ? { [K in keyof T]-?: object extends Pick<T, K> ? never : K }[keyof T] : "$value";',
    'type SeamInput<M extends keyof InvoiceStorePort> = Parameters<InvoiceStorePort[M]>[0];',
    'export const invoiceSeam_captureDuty = {"requestKey": "p_key", "sourceKind": "p_source_kind", "sourceId": "p_source_id", "orderId": "p_order_id", "occurredAt": "p_occurred_at", "evidence": "p_evidence"} satisfies Record<RequiredKeys<SeamInput<"captureDuty">>, string>;',
    'export const invoiceSeam_installFacts = {"dutyId": "p_duty", "facts": "p_facts + p_revision"} satisfies Record<RequiredKeys<SeamInput<"installFacts">>, string>;',
    'export const invoiceSeam_sweep = {"$value": "p_limit"} satisfies Record<RequiredKeys<SeamInput<"sweep">>, string>;',
    'export const invoiceSeam_prepareFacts = {"dutyId": "p_duty", "token": "p_token"} satisfies Record<RequiredKeys<SeamInput<"prepareFacts">>, string>;',
    'export const invoiceSeam_finishFacts = {"dutyId": "p_duty", "token": "p_token", "result": "p_result"} satisfies Record<RequiredKeys<SeamInput<"finishFacts">>, string>;',
    'export const invoiceSeam_readDuties = {"$value": "p_order_id"} satisfies Record<RequiredKeys<SeamInput<"readDuties">>, string>;',
    'export const invoiceSeam_claim = {"limit": "p_limit", "visibilitySeconds": "p_visibility / managed local lease", "providerRef": "p_provider / managed binding validation"} satisfies Record<RequiredKeys<SeamInput<"claim">>, string>;',
    'export const invoiceSeam_preflight = {"claim": "p_duty + p_token + p_generation", "amountMinor": "p_evidence", "currency": "p_evidence", "status": "p_evidence", "proof": "p_evidence (observed arm)", "evidence": "p_evidence (absent arm)"} satisfies Record<RequiredKeys<SeamInput<"preflight">>, string>;',
    'export const invoiceSeam_finish = {"claim": "p_duty + p_token + p_generation", "result": "p_external + p_number + p_proof"} satisfies Record<RequiredKeys<SeamInput<"finish">>, string>;',
    'export const invoiceSeam_fail = {"claim": "p_duty + p_token + p_generation", "retrySeconds": "p_delay", "kind": "p_kind", "phase": "p_evidence (retryable arm)", "proof": "p_evidence", "evidence": "p_evidence (absent arm)"} satisfies Record<RequiredKeys<SeamInput<"fail">>, string>;',
    'export const invoiceSeam_requestReversal = {"requestKey": "p_key", "orderId": "p_order", "reason": "p_reason", "proof": "p_evidence"} satisfies Record<RequiredKeys<SeamInput<"requestReversal">>, string>;',
    'export const invoiceSeam_recordObservation = {"requestKey": "p_key", "documentId": "p_document", "eventRef": "p_observation", "eventKind": "p_observation", "identity": "p_observation", "providerDocumentRef": "p_observation", "providerDocumentNumber": "p_observation", "clearance": "p_observation", "artifacts": "p_observation", "observedAt": "p_observation", "payloadHash": "p_observation", "source": "p_observation"} satisfies Record<RequiredKeys<SeamInput<"recordObservation">>, string>;',
    'export const invoiceSeam_claimDeliveries = {"limit": "p_limit", "visibilitySeconds": "p_visibility", "requireClearance": "p_require_clearance"} satisfies Record<RequiredKeys<SeamInput<"claimDeliveries">>, string>;',
    'export const invoiceSeam_settleDelivery = {"deliveryRef": "p_delivery", "token": "p_token", "generation": "p_generation", "providerDocumentRef": "local claimed document validation", "retrySeconds": "p_evidence (native); p_retry_seconds (managed)", "result": "p_kind + p_receipt (NULL when uncertain) + p_evidence (retryable and uncertain receipt hint)"} satisfies Record<RequiredKeys<SeamInput<"settleDelivery">>, string>;',
    'declare const invoiceIdentity: InvoiceIdentity;',
    'export const invoiceAbsent: InvoiceReadbackResult = { kind: "absent", identity: invoiceIdentity, evidence: { exact: true, complete: true, scope: invoiceIdentity, evidenceRef: "lookup-a", fingerprint: "fingerprint-a", observedAt: "2026-10-22T12:00:00Z" } };',
  ].join("\n"));
  writeFileSync(file, surfaces.join("\n"));
  return file;
}

export function compileConsumerWithTax(consumer: string, entries: readonly string[], compiler: string, taxAdapterEntry: string): void {
  const file = writeConsumerSources(consumer, entries, taxAdapterEntry);
  for (const mode of ["NodeNext", "Bundler"]) {
    const configuration = join(consumer, "tsconfig.json");
    writeFileSync(configuration, JSON.stringify({ compilerOptions: {
      target: "ES2022", module: mode === "NodeNext" ? "NodeNext" : "ESNext", moduleResolution: mode,
      strict: true, skipLibCheck: false, noEmit: true, types: ["node"],
      typeRoots: [join(consumer, "node_modules/@types")],
      incremental: true, tsBuildInfoFile: consumerTsBuildInfo(consumer, `consumer-${mode}`),
    }, files: [file] }));
    process.stdout.write(command(process.execPath, [compiler, "-p", configuration], consumer));
    console.log(`Platform declarations PASS (${mode}; ${entries.join(", ")})`);
  }
}

export function writeReferenceDelegationTypesSource(consumer: string): string {
  const file = join(consumer, "reference-delegation-types.ts");
  writeFileSync(file, REFERENCE_DELEGATION_TYPES);
  return file;
}

export function compileReferenceDelegationTypes(consumer: string, compiler: string): void {
  const file = writeReferenceDelegationTypesSource(consumer);
  const configuration = join(consumer, "reference-delegation-types.json");
  for (const mode of ["NodeNext", "Bundler"]) {
    writeFileSync(configuration, JSON.stringify({ compilerOptions: {
      target: "ES2022", module: mode === "NodeNext" ? "NodeNext" : "ESNext", moduleResolution: mode,
      strict: true, skipLibCheck: false, noEmit: true, types: ["node"],
      typeRoots: [join(consumer, "node_modules/@types")],
      incremental: true, tsBuildInfoFile: consumerTsBuildInfo(consumer, `ref-${mode}`),
    }, files: [file] }));
    command(process.execPath, [compiler, "-p", configuration], consumer);
  }
}

export function writeGcsConsumerSource(consumer: string): string {
  const file = join(consumer, "gcs-proof.ts");
  writeFileSync(file, `
import assert from "node:assert/strict";
import { mock } from "node:test";
import type { BlobStoragePort } from "@openlup/core/platform-runtime";
import * as stableBlob from "@openlup/platform/blob";
import { createGcsBlobStorage, type GcsBlobOptions, type GcsSignedUploadOptions } from "@openlup/platform/blob/gcs";

assert.equal(Object.hasOwn(stableBlob, "createGcsBlobStorage"), false);
const unexpected = async (): Promise<never> => { throw new Error("GCS grant consulted storage"); };
const client = { putObject: unexpected, headObject: unexpected, deleteObject: unexpected, listObjectsV2: unexpected };
const config = {
  bucket: "fixture-bucket",
  signing: { algorithm: "GOOG4-HMAC-SHA256", accessKeyId: "fixture-access", secretAccessKey: "fixture-secret" },
  verifiedSignedUploadConstraints: new Set(["no_overwrite", "content_length_range"]),
} satisfies GcsBlobOptions;
const request = {
  contentType: "application/octet-stream", expiresInSeconds: 300, noOverwrite: true, maxBytes: 4,
} satisfies GcsSignedUploadOptions;
const gcs = createGcsBlobStorage(client, config);
const port: BlobStoragePort = gcs;
assert.equal(port, gcs);
mock.timers.enable({ apis: ["Date"], now: new Date("2035-06-01T12:00:00Z") });
try {
  const grant = await gcs.signedUploadUrl("reports/size 4 + café%!.bin", request);
  assert.equal(grant.method, "PUT");
  assert.deepEqual(grant.headers, {
    "Content-Type": "application/octet-stream",
    "x-goog-if-generation-match": "0",
    "x-goog-content-length-range": "0,4",
  });
  const url = new URL(grant.url);
  assert.equal(url.origin + url.pathname, "https://storage.googleapis.com/fixture-bucket/reports/size%204%20%2B%20caf%C3%A9%25%21.bin");
  assert.equal(url.searchParams.get("X-Goog-Signature"), "7d7457bfb402d16f479d6e751ebd8f47359b2cb2e7402174ddbf87dc1acf803f");
} finally {
  mock.timers.reset();
}
`);
  return file;
}

/** Compile and emit the GCS runtime witness using only the installed declarations. */
export function compileGcsConsumer(consumer: string, compiler: string): void {
  const file = writeGcsConsumerSource(consumer);
  command(process.execPath, [
    compiler, "--ignoreConfig", "--module", "NodeNext", "--target", "ES2022", "--strict", "--types", "node", file,
  ], consumer, isolatedConsumerEnv());
}

export async function compileGcsConsumerAsync(consumer: string, compiler: string): Promise<void> {
  const file = writeGcsConsumerSource(consumer);
  const out = await commandAsync(process.execPath, [
    compiler, "--ignoreConfig", "--module", "NodeNext", "--target", "ES2022", "--strict", "--types", "node", file,
  ], consumer, isolatedConsumerEnv());
  if (out) process.stdout.write(out);
}
