import { vi } from "vitest";
import { z } from "zod";
import type * as Core from "@openlup/platform/commerce/server";
import type { FinalizedCheckoutOrder } from "@openlup/platform/commerce/contracts";
import type { CreateQuoteResponse, PricingPolicySnapshot, ResolvedAcquisitionTerms } from "@openlup/platform/pricing";
import type { CheckoutRuntimeRequest, CheckoutRuntimeExecutionInput, CheckoutRuntimeExecutionResult } from "../../src/commerce/server/checkoutRuntimeTypes.js";
import type { CheckoutPaymentExecution } from "../../src/commerce/server/commerceCheckoutProviderPayment.js";

export const CLIENT_ID = "11111111-1111-4111-8111-111111111111";
export const ADDRESS_ID = "33333333-3333-4333-8333-333333333333";
export const ORDER_ID = "44444444-4444-4444-8444-444444444444";
export const PAYMENT_INTENT_ID = "55555555-5555-4555-8555-555555555555";

export type Snapshot = CreateQuoteResponse & { quote: CreateQuoteResponse["quote"] & { context?: { mode: "one_time" | "subscription"; cadenceDays?: number | null; promoCodes: string[]; pricingPolicy?: PricingPolicySnapshot; acquisitionTerms?: ResolvedAcquisitionTerms; shippingTerms?: unknown; offerVersion?: string; offerEvidence?: Record<string, unknown>; starterPack?: Plan; tag?: string } } };
export type Plan = { schemaVersion: string; starterIntervalDays: number; basisTemplateVersion: number; delivery2: { discountBps: number; discountMinor: number; basisSubtotalMinor: number }; graduation: { cadenceDays: number; sizeConstraint?: Record<string, unknown>; lines: Array<{ sku: string; qty: number; sortOrder: number; isAddon: boolean; quoteLine: Record<string, unknown> }> } };
export type Draft = { contractVersion: string; orderDraft: { orderId: string; status: "draft"; paymentStatus: "not_started"; idempotencyKey: string; quoteSnapshot: Snapshot; replayed: boolean } };
export type SyntheticExecution = CheckoutPaymentExecution & { savedMethodId?: string; recurringModel?: "initial" | "subsequent"; transientCode?: string; channelId?: string };
export type Rail = "hidden_rehearsal" | "noop_payment" | "embedded" | "redirect";
export type RuntimeRequest = CheckoutRuntimeRequest & { paymentProvider: Rail; orderDraft: Draft["orderDraft"]; mode: "one_time" | "subscription_cycle"; clientId: string; shippingAddressId: string; paymentExecution?: SyntheticExecution };
export type Reservation = { reservationId: string; reservationIds: string[]; orderItemId: string; skuId: string; sku: string; status: "reserved"; replayed: boolean };
export type Readiness = { omsEligibility: { allowed: boolean; reason: string | null }; fulfillmentCreate: { allowed: boolean; reason: string | null; omsReason: string | null } };
export type RuntimeResponse = { contractVersion: string; runtime: { orderId: string; orderRef: string; mode: "one_time" | "subscription_cycle"; clientId: string; shippingAddressId: string; total: { amountMinor: number; currency: string }; finalizedReplayed: boolean; reservations: Reservation[]; payment: { paymentIntentId: string; paymentId: string; paymentAttemptId: string | null; status: string; attemptStatus: string | null; provider: RuntimeRequest["paymentProvider"]; continuationActionOrigin?: "fresh_execution" | null; providerClientSecret?: string | null; providerAttemptId?: string | null; providerRedirectUrl?: string | null; providerNextActionKind?: string | null }; readiness: Readiness; nextAction: { kind: string; provider: string } } };
export type ResultRequest = { idempotencyKey: string; orderId: string; paymentIntentId: string; resultStatus: string; occurredAt?: string };
export type Settlement = { contractVersion: string; paymentResult: { paymentIntentId: string; paymentId: string; paymentAttemptId: string; orderId: string; status: string; kind: string; replayed: boolean }; reservationRelease: { attempted: boolean; releasedCount: number }; readiness: Readiness | null };

export function quoteSnapshot(totalGross = { amountMinor: 1490, currency: "XTS" }): Snapshot {
  const net = { amountMinor: 1380, currency: totalGross.currency }, tax = { amountMinor: totalGross.amountMinor - 1380, currency: totalGross.currency };
  return { contractVersion: "commerce.v0", quote: { currency: totalGross.currency, taxIncluded: true, lines: [{ sku: "ITEM-A", productSlug: "item-a", quantity: 1, unitPriceGross: totalGross, lineSubtotalGross: totalGross, tax: { included: true, country: "AA", category: "standard", vatRateBps: 800, legalBasis: "synthetic", netAmount: net, vatAmount: tax, grossAmount: totalGross } }], discounts: [], subtotalGross: totalGross, discountTotalGross: { amountMinor: 0, currency: totalGross.currency }, totalGross, netTotal: net, taxTotal: tax } };
}
export function makeOrderPort() { return { finalizeOrderForCheckout: vi.fn<(_: RuntimeRequest) => Promise<FinalizedCheckoutOrder<string>>>().mockResolvedValue({ orderId: CLIENT_ID, orderRef: `order_${CLIENT_ID}`, mode: "one_time", clientId: ADDRESS_ID, shippingAddressId: ADDRESS_ID, subscriptionId: null, subscriptionCycleId: null, total: { amountMinor: 4990, currency: "XTS" }, items: [{ orderItemId: ORDER_ID, skuId: ADDRESS_ID, sku: "ITEM-A", quantity: 1 }], replayed: false }) }; }
export function makeInventoryPort() { return { reserveOrderItems: vi.fn().mockResolvedValue([{ reservationId: ADDRESS_ID, reservationIds: [ADDRESS_ID], orderItemId: ORDER_ID, skuId: ADDRESS_ID, sku: "ITEM-A", status: "reserved", replayed: false }]), releaseOrderReservations: vi.fn().mockResolvedValue({ releasedCount: 1 }) }; }
export function makePaymentPort() { return {
  createIntent: vi.fn().mockResolvedValue({ paymentIntentId: "88888888-8888-4888-8888-888888888888", paymentId: "99999999-9999-4999-8999-999999999999", status: "created", replayed: false }),
  recordAttempt: vi.fn().mockResolvedValue({ paymentAttemptId: PAYMENT_INTENT_ID, status: "processing", replayed: false }),
  applyResult: vi.fn().mockResolvedValue({ paymentIntentId: "88888888-8888-4888-8888-888888888888", paymentId: "99999999-9999-4999-8999-999999999999", paymentAttemptId: PAYMENT_INTENT_ID, orderId: CLIENT_ID, status: "succeeded", kind: "applied", replayed: false }),
}; }
export function makeReadinessPort() { return { evaluateOrderReadiness: vi.fn().mockResolvedValue({ omsEligibility: { allowed: false, reason: "order_not_paid" }, fulfillmentCreate: { allowed: false, reason: "order_not_paid", omsReason: "order_not_paid" } }) }; }
export function orderDraftSummary(): Draft["orderDraft"] { return { orderId: `order_${ORDER_ID}`, status: "draft", paymentStatus: "not_started", idempotencyKey: "draft-example-a", replayed: false, quoteSnapshot: quoteSnapshot() }; }
export type PaymentPort = ReturnType<typeof makePaymentPort>;
export type Execution = CheckoutRuntimeExecutionResult & { provider: Rail };
export type ExecutionPort = { execute(input: CheckoutRuntimeExecutionInput<null>): Promise<Execution> };
const defaultExecutionPort: ExecutionPort = { async execute() { return { provider: "hidden_rehearsal", providerAttemptId: null, providerSessionId: null, attemptStatus: "processing", nextActionKind: null, requestPayload: {}, responsePayload: {} }; } };

export function createCheckoutRuntimeFixtures(core: Pick<typeof Core, "createRuntimeStartResponse">) {
  const responseCore = core.createRuntimeStartResponse<FinalizedCheckoutOrder<string>, Reservation, PaymentPort, Execution, Readiness, RuntimeResponse>({ contractVersion: "commerce.v0", responseSchema: z.custom<RuntimeResponse>(), runtimeResponseExtension: () => ({}), async finalizeDeclinedAttempt(port, input) { const result = await port.applyResult({ ...input, resultStatus: "failed" }); return { paymentAttemptId: result.paymentAttemptId, status: "failed" }; } });
  const runtimeBindings: Parameters<typeof Core.createCommerceRuntimeService<RuntimeRequest, FinalizedCheckoutOrder<string>, Reservation, PaymentPort, Execution, null, ExecutionPort, object, Error, Readiness, RuntimeResponse, ResultRequest, Settlement, "embedded" | "redirect">>[0] = {
    defaultPaymentProvider: "hidden_rehearsal", defaultProviderFlow: "one_time_payment", preparedRecurringModel: request => request.paymentMethodRecurringModel,
    contractVersion: "commerce.v0", resultResponseSchema: z.custom<Settlement>(), defaultExecutionPort,
    executionSubject: () => ({}), paymentMetadataExtension: () => ({}),
    buildProviderAttemptIdentity: (input) => ({ providerIdempotencyKey: input.localExecutionIdempotencyKey, providerRequestFingerprint: `fingerprint:${input.paymentIntentId}` }), transientProviderInput: () => null,
    requiresPreparedProviderAttempt: (provider): provider is "embedded" | "redirect" => provider === "embedded" || provider === "redirect",
    preparedProviderAttemptPort: (port) => port,
    executePreparedProviderAttempt: vi.fn(async (input) => ({ execution: await input.executionPort.execute(input.executionInput), attempt: { paymentAttemptId: PAYMENT_INTENT_ID, status: "processing" } })),
    isPreDispatch: (error): error is Error => error instanceof Error && error.name === "SyntheticPreDispatchError",
    reopenExhaustedPreDispatchAttempt: async ({ error }) => { throw error; }, preserveProviderDispatchUncertainty: (operation) => operation(),
    recordPaymentAttempt: (port, input) => port.recordAttempt(input), buildStartedRuntimeResponse: responseCore.buildStartedRuntimeResponse,
  };
  return { responseCore, runtimeBindings };
}
