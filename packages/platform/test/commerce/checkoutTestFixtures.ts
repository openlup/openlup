import { vi } from "vitest";
import { z } from "zod";
import { createBffResponder } from "../../src/bff/index.js";
import type { HttpRequest, HttpResponse } from "../../src/http/index.js";
import type { CreateQuoteRequest, CreateQuoteResponse, PricingPolicySnapshot, ResolvedAcquisitionTerms } from "../../src/pricing/index.js";
import { mapAcquisitionTermsFailure } from "../../src/pricing/index.js";
import { stableJson } from "../../src/promotions/index.js";
import * as Browser from "../../src/commerce/index.js";
import * as Core from "../../src/commerce/server/index.js";
import type { ConfiguratorIntent, FinalizedCheckoutOrder } from "../../src/commerce/contracts/index.js";
import { ADDRESS_ID, CLIENT_ID, createCheckoutRuntimeFixtures, makeInventoryPort, makeOrderPort, makePaymentPort,
  makeReadinessPort, orderDraftSummary, quoteSnapshot } from "./checkoutRuntimeFixtures.js";
import type { Draft, Execution, ExecutionPort, PaymentPort, Plan, Rail, Readiness, Reservation,
  ResultRequest, RuntimeRequest, RuntimeResponse, Settlement, Snapshot, SyntheticExecution } from "./checkoutRuntimeFixtures.js";

export * from "./checkoutRuntimeFixtures.js";

type StarterDeclaration = NonNullable<ReturnType<Parameters<typeof Core.createStarterOfferGuard>[0]["declaration"]>>;
export type Intent = ConfiguratorIntent & { selectedDelivery?: unknown; acquisitionCapability?: unknown; starterOffer?: StarterDeclaration; tag?: string };
export type Provisioned = { clientId: string; addressId: string; replayed: boolean };
export const quoteSchema = z.custom<Snapshot>();
const moneySchema = z.object({ amountMinor: z.number().int(), currency: z.string() });
const expectation = z.object({ totalGross: moneySchema, pricingPolicy: z.custom<PricingPolicySnapshot>().optional(), acquisitionTerms: z.object({ revision: z.string(), delivery2DiscountBps: z.number() }).optional(), promotionAcceptanceToken: z.string().optional() });
export const checkoutResponseSchema = Browser.createCheckoutResponseSchemas({ quoteSchema, quoteExpectationSchema: expectation, clientActionSchema: z.union([z.object({ kind: z.literal("none") }), z.object({ kind: z.literal("provider_embedded"), provider: z.literal("embedded"), clientSecret: z.string().optional() }), z.object({ kind: z.literal("redirect"), url: z.string() })]), paymentIntentStatusSchema: z.string(), paymentAttemptStatusSchema: z.string(), failureDisplaySchema: z.string() }).checkoutResponseSchema;
export type Response = z.output<typeof checkoutResponseSchema>;
export const responder = createBffResponder();
export function createResponse(): HttpResponse {
  const res = { setHeader: vi.fn(), status: vi.fn(), json: vi.fn(), end: vi.fn() } as unknown as HttpResponse;
  vi.mocked(res.status).mockReturnValue(res); vi.mocked(res.json).mockReturnValue(res); return res;
}
export function request(method: string, body?: unknown, headers: Record<string, string> = {}): HttpRequest { return { method, body, headers, query: {} } as HttpRequest; }
export function intent(mode: "one_time" | "subscription" = "one_time"): Intent {
  return { version: Browser.CONFIGURATOR_INTENT_VERSION, idempotencyKey: "intent-example-a", mode, cadenceDays: mode === "subscription" ? 21 : null, promoCodes: [], contact: { firstName: "Buyer", lastName: "Example", email: "buyer@example.test", phone: "123456789" }, address: { street: "Example 12", postalCode: "00000", city: "Example", country: "AA" }, selectedVariants: [{ variantId: "variant-a", sku: "ITEM-A", qty: 14 }], selectedDelivery: { kind: "courier", deliveryKind: "courier", providerKind: "carrier-a", carrierKind: "carrier-a", carrierCode: "A", service: "standard", serviceCode: "standard", providerRef: null, pickupPoint: null } };
}

const { responseCore, runtimeBindings } = createCheckoutRuntimeFixtures(Core);
export { runtimeBindings };
const mapFailure = Core.createCheckoutStartRuntimeFailure({ checkoutProviderAttemptFailure: () => null, prepareConflictReason: "payment_control_provider_attempt_prepare_idempotency_conflict" }).mapStartRuntimeFailure;
export const orchestrateCheckoutJourney = Core.createPaidOrderOrchestration<Provisioned, CreateQuoteRequest, Snapshot, Draft, object, RuntimeResponse, Settlement, SyntheticExecution, Rail, string>({ defaultPaymentProvider: "hidden_rehearsal", rehearsalPaymentProvider: "hidden_rehearsal", confirmationProvider: "embedded", missingConfirmationMessage: "confirmation_missing", providerFlowFor: (_provider, execution) => execution?.flow ?? "one_time_payment", runtimeRequestExtension: () => ({}), mapStartRuntimeFailure: mapFailure }).orchestrateCheckoutJourney;
const runtimeCore = Core.createCommerceRuntimeService<RuntimeRequest, FinalizedCheckoutOrder<string>, Reservation, PaymentPort, Execution, null, ExecutionPort, object, Error, Readiness, RuntimeResponse, ResultRequest, Settlement, "embedded" | "redirect">(runtimeBindings);
export const commandSchemas = Browser.createCheckoutCommandSchemas({ sku: z.string(), paymentIntentStatus: z.string(), paymentAttemptStatus: z.string() });
const command = Core.createCheckoutCommandExecutor<Provisioned, Snapshot, Draft, object, RuntimeResponse, Settlement, ExecutionPort, SyntheticExecution, Rail, string>({ commandSchema: commandSchemas.checkoutCommandV1Schema, commandProvisioned: (persistence) => ({ clientId: persistence.clientId, addressId: persistence.shippingAddressId, replayed: persistence.replayed }), orchestrateCheckoutJourney });
type CommandDeps = Parameters<typeof command.executeCheckoutCommand>[1];
export function createCommerceRuntimeService(deps: Parameters<typeof runtimeCore>[0] & Pick<CommandDeps, "quotePort" | "persistencePort" | "orderDraftPort" | "compensationPort" | "now">) {
  const runtime = runtimeCore(deps);
  return { ...runtime, startCheckoutCommand: (request: Parameters<typeof command.executeCheckoutCommand>[0]) => command.executeCheckoutCommand(request, { ...deps, startRuntime: runtime.startRuntime, applyPaymentResult: runtime.applyPaymentResult }) };
}

const buildQuoteRequest = (input: Intent, _provisioned?: Provisioned, policy?: PricingPolicySnapshot): CreateQuoteRequest & { pricingPolicy?: { capability: string; token: string } } => ({ ...(policy?.pricingPolicyToken ? { pricingPolicy: { capability: "commerce.offer-policy.v2", token: policy.pricingPolicyToken } } : {}), mode: input.mode, lines: input.selectedVariants.map(line => ({ sku: line.sku, quantity: line.qty, modeAtLine: input.mode })), cadenceDays: input.cadenceDays, promoCodes: input.promoCodes });
const runtimeMetadata = (input: Intent) => ({ deliveryContact: Browser.buildOrderDeliveryContact({ recipientName: `${input.contact.firstName} ${input.contact.lastName}`, contactEmail: input.contact.email, contactPhone: input.contact.phone, line1: input.address.street, city: input.address.city, postalCode: input.address.postalCode, country: input.address.country, selectedDelivery: input.selectedDelivery }), invoiceBuyerSnapshot: { email: input.contact.email } });
const starter = Core.createStarterOfferGuard<Intent, Provisioned, CreateQuoteRequest, Snapshot, Plan>({ declaration: input => input.starterOffer, defaultTermsPort: { async resolve() { return { kind: "terms", terms: { intervalDays: 14, steadyCadenceDays: 21, steadyUnits: 14 } }; } }, defaultDiscountBps: 3000, discountMinor: () => 300, planSchema: z.custom<Plan>(), aggregateBySku: entries => entries, rescaleBasket: entries => entries, steadyIntent: (input, cadenceDays, _units, selectedVariants) => ({ ...input, cadenceDays, promoCodes: [], selectedVariants }), buildQuoteRequest });
const quoteGuard = Core.createCheckoutQuoteGuard<Intent, Provisioned, CreateQuoteRequest, Snapshot, Extract<Response, { status: "price_changed" }>, never, Plan>({ buildQuoteRequest, responseSchema: checkoutResponseSchema.options[1], resolveStarterOfferGuard: starter.resolveStarterOfferGuard, withStarterPackContext: Core.withStarterPackContext });
const resume = Core.createCheckoutResumeGuard<Intent, Response>({ responseSchema: checkoutResponseSchema, statusUrl: (orderId, paymentIntentId, clientId) => `/status?orderId=${orderId}&paymentIntentId=${paymentIntentId}&clientId=${clientId}` });
const saved = Core.createSavedAcquisitionContinuation<Intent, Provisioned, CreateQuoteRequest, Snapshot, unknown, Response>({ quoteSchema, buildQuoteRequest, sameSubjectContext: () => true, runtimeMetadata, starterDeclaration: input => input.starterOffer, starterPlan: snapshot => snapshot.quote.context?.starterPack, buildSavedOrderResumeResponse: resume.buildSavedOrderResumeResponse });
const helpers = Core.createCheckoutHandlerHelpers<Intent, Provisioned, Snapshot, Response>({ checkoutClientAction: Core.createCheckoutClientAction("embedded", "redirect"), responder, responseSchema: checkoutResponseSchema, statusUrl: (orderId, paymentIntentId, clientId) => `/status?orderId=${orderId}&paymentIntentId=${paymentIntentId}&clientId=${clientId}`, resolveResumeOpenOrderResponse: resume.resolveResumeOpenOrderResponse });
const promotion = Core.createPromotionPriceChange<Intent, Provisioned, CreateQuoteRequest, Snapshot, Response>({ responder, buildQuoteRequest, buildCheckoutPriceChangedResponse: quoteGuard.buildCheckoutPriceChangedResponse, respondQuoteFailure: (res, error) => { const failure = mapAcquisitionTermsFailure(error); if (!failure) return false; responder.sendBffError(res, failure.code, "Acquisition terms unavailable", { details: failure.details }); return true; } });
const failure = Core.createCheckoutFailureHandler<Intent, Provisioned, CreateQuoteRequest, Snapshot>({ responder, logProviderFailure: () => {}, respondQuoteFailure: () => false, previewDiagnosticsEnabled: () => false, respondToPromotionCodePriceChange: promotion.respondToPromotionCodePriceChange });
const intentSchema = Browser.createConfiguratorIntentSchemas(z.string()).configuratorIntentCoreSchema.extend({ selectedDelivery: z.unknown().optional(), acquisitionCapability: z.unknown().optional(), starterOffer: z.custom<StarterDeclaration>().optional(), tag: z.string().optional() });
const requestSchema = z.object({ intent: intentSchema, paymentProvider: z.enum(["hidden_rehearsal", "noop_payment", "embedded", "redirect"]).default("hidden_rehearsal"), returnContext: z.enum(["public", "account"]).default("public"), paymentAttemptSequence: z.number().optional(), paymentExecution: z.custom<SyntheticExecution>().optional(), declaredBankId: z.string().optional(), invoicePreference: z.unknown().default({ kind: "consumer" }), expectedQuote: expectation.optional() });
const admission = Core.createCheckoutAdmission({ requestSchema, responder, deliveryAllowed: () => true, respondDeliveryRequired: () => {}, rejectMissingPromotionExpectedQuote: promotion.rejectMissingPromotionExpectedQuote });
function observeRuntime(runtime: ReturnType<typeof createCommerceRuntimeService>): ReturnType<typeof createCommerceRuntimeService> { return { ...runtime, startRuntime: vi.fn(runtime.startRuntime), applyPaymentResult: vi.fn(runtime.applyPaymentResult) }; }
export function createPorts() { return { persistencePort: { persistIntent: vi.fn(async (_input: Intent): Promise<Provisioned> => ({ clientId: CLIENT_ID, addressId: ADDRESS_ID, replayed: false })) }, quotePort: { createQuote: vi.fn(async (_request: CreateQuoteRequest, _options?: Browser.CreateQuoteOptions<import("../../src/pricing/index.js").CreateQuoteOptions>) => quoteSnapshot()) }, orderDraftPort: { createOrderDraft: vi.fn(async (_input: { idempotencyKey: string; quoteSnapshot: Snapshot }, _options?: { clientId?: string | null }): Promise<Draft> => ({ contractVersion: "commerce.v0", orderDraft: orderDraftSummary() })) }, runtimePort: observeRuntime(createCommerceRuntimeService({ orderPort: makeOrderPort(), inventoryPort: makeInventoryPort(), paymentPort: makePaymentPort(), readinessPort: makeReadinessPort() })), compensationPort: { releaseOrderReservations: vi.fn().mockResolvedValue({ releasedCount: 1 }), cancelUnstartedPromotionOrder: vi.fn().mockResolvedValue({ cancelled: false }), cancelAbandonedOrder: vi.fn().mockResolvedValue({ cancelled: true }) }, checkRateLimit: vi.fn().mockResolvedValue({ allowed: true }), rateLimitMessage: () => "limited", now: () => new Date("1999-01-01T00:00:00.000Z") }; }
export const { resolveSavedPaymentMethodForCheckout } = Core.createCheckoutSavedPaymentMethodResolver((execution: SyntheticExecution | undefined): { flow: "saved_once" | "saved_recurring"; savedMethodId: string } | null => {
  if (execution?.provider !== "redirect" || !execution.savedMethodId || (execution.flow !== "saved_once" && execution.flow !== "saved_recurring")) return null;
  return { flow: execution.flow, savedMethodId: execution.savedMethodId };
});
export type Deps = ReturnType<typeof createPorts> & {
  mintPaymentContinuationCookie?: Core.CheckoutPaymentContinuationMinter<"embedded" | "redirect">;
  savedPaymentMethodResolverPort?: Parameters<typeof resolveSavedPaymentMethodForCheckout>[0]["savedPaymentMethodResolverPort"];
  resolvePricingPolicy?: Parameters<typeof quoteGuard.resolveCheckoutQuoteGuard>[0]["resolvePricingPolicy"];
  verifyPromotionAcceptance?: Parameters<typeof quoteGuard.resolveCheckoutQuoteGuard>[0]["verifyPromotionAcceptance"];
  starterTermsPort?: never;
  customerDefaultsPort?: undefined;
 resumableOrderPort?: Browser.CommerceResumableOrderReadPort; resumeWindowMinutes?: number; offerPolicy?: Browser.CheckoutOfferPolicyPort<Intent, Snapshot["quote"]> };
export const createCommerceCheckoutHandler = Core.createCommerceCheckoutHandler<Deps, Intent, Provisioned, z.output<typeof requestSchema>, Snapshot, object, Awaited<ReturnType<typeof orchestrateCheckoutJourney>>, Response>({ responder, mintPaymentContinuationOnFreshAction: input => Core.mintPaymentContinuationOnFreshAction(input, ["embedded", "redirect"]), mintCheckoutRefusalContinuation: input => Core.mintCheckoutRefusalContinuation(input, ["embedded", "redirect"]), createCheckoutTimingLogger: () => Core.createCheckoutTimingLogger("test-request", "/checkout"), previewCheckoutDiagnosticsEnabled: () => false, admitCheckoutRequest: admission.admitCheckoutRequest, ...helpers, resolveSavedPaymentMethodForCheckout, readCheckoutCustomerDefaultsOrRespond: async () => ({ kind: "read", snapshot: null }),
  async resolveCheckoutQuoteOrContinuation(input) { const response = await saved.resolveSavedAcquisitionContinuation({ ...input, clientId: input.provisioned.clientId }); return response ? { kind: "resumed", response } : quoteGuard.resolveCheckoutQuoteGuard(input); },
  resolveResumeOpenOrderResponse: resume.resolveResumeOpenOrderResponse,
  orchestratePaidOrder: (input) => orchestrateCheckoutJourney(input, { idempotencyKey: input.intent.idempotencyKey, contactEmail: input.intent.contact.email, createQuoteRequest: () => buildQuoteRequest(input.intent), createRuntimeMetadata: () => runtimeMetadata(input.intent) }), respondToCheckoutFailure: failure.respondToCheckoutFailure,
});

export const { resolveCheckoutQuoteGuard, buildCheckoutPriceChangedResponse } = quoteGuard;
export const { rejectMissingPromotionExpectedQuote, respondToPromotionCodePriceChange } = promotion;
export const { resolveSavedAcquisitionContinuation } = saved;
export const { admitCheckoutRequest } = admission;
export const { respondToCheckoutFailure } = failure;
export const { buildStartedRuntimeResponse } = responseCore;

export const { persistCheckoutIdentityOrRespond, buildCheckoutSuccessResponse, respondToProvisionIdentityConflict } = helpers;
export const { resolveResumeOpenOrderResponse } = resume;
export const mapStartRuntimeFailure = mapFailure;
