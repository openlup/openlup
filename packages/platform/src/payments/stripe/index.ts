import { evidenceRecord } from "./paymentFailureEvidence.js";
import { stripeFailureEvidence, uncollectedInvalidRequest } from "./stripeFailureEvidence.js";
import { stripePaymentProviderProfile } from "./providerProfile.js";
import { createHash } from "node:crypto";
import { classifyPaymentFailure, isPaymentRetryAdviceCode, type PaymentMethodLifecycleEvent } from "@openlup/core/payment";
import type {
  PaymentAdapter, PaymentAdapterCapabilities, PaymentAttemptPort, PaymentMethodHandoff, PaymentReadbackEnvelope,
  PaymentReadbackDiagnostic, PaymentReadbackPort, PaymentRefusalEnvelope, PaymentVerifyNormalizePort, TransientSecret,
  VerifiedMethodEvidence, VerifiedPaymentEvidence,
} from "../contracts/index.js";
import { brandTransientSecret } from "../transientSecret.js";
import { createStripeSandboxPaymentExecutionAdapter, type StripeIntentLike, type StripeSandboxClient } from "./stripeSandboxPaymentExecutionAdapter.js";
import { createStripePaymentReconciliationProvider, readStripeIntentStatus, type StripePaymentIntentReader } from "./stripePaymentReconciliationProvider.js";
import { noIssuerWasAsked } from "./stripeIntentConfirmationEvidence.js";
import { normalizeStripeWebhookEvent } from "./stripeWebhookNormalizer.js";
import { parseStripeSignatureHeader, verifyStripeSignature } from "./webhookSignature.js";
import { stripeRefusalSignals } from "./declineFailureHints.js";
import type { PaymentExecutionResult } from "./donorContracts.js";

/** Standalone webhook verification config; requires no Stripe API execution client. */
export interface StripeWebhookVerifyPortConfig {
  webhookSigningSecrets: readonly string[];
  /** Optional mode enforcement; when set, events with a disagreeing `livemode` are refused as `unsupported-event`. */
  mode?: "live" | "test";
  toleranceSeconds?: number;
  clock?: () => number;
  /** Report a verified uncollected invalid request as failed without retry advice. */
  acceptUncollectedInvalidRequest?: boolean;
  ownAccountRef?: string;
}

/** The refund fields that this adapter reads. */
export interface StripeRefundLike {
  id: string;
  status: string | null;
  amount: number;
  currency: string;
  metadata?: Record<string, string> | null;
}

/** Optional refund calls of the host's client. The adapter offers store refunds only when both are present. */
export interface StripeRefundClient {
  createRefund(input: { paymentIntent: string; amount: number; metadata: Record<string, string> },
    options: { idempotencyKey: string }): Promise<StripeRefundLike>;
  /** The newest refunds of one PaymentIntent. `complete` is false when the provider has more of them. */
  listRefunds(paymentIntentId: string): Promise<{ refunds: readonly StripeRefundLike[]; complete: boolean }>;
}

/** Optional read of one payment with the facts that prove which order it belongs to and when it was charged. */
export interface StripeRecoveryClient {
  /** A recovery read calls this in place of `retrievePaymentIntent`. Both facts must come from the provider's record:
   * `localIntentId` is `metadata.paymentIntentId` of the payment, `chargedAt` is `created` of its latest charge, in seconds. */
  retrievePaymentIntentForRecovery(paymentIntentId: string): Promise<{ intent: StripeIntentLike; localIntentId: string | null; chargedAt: number | null;
    /** Project only these facts from this PaymentIntent and its expanded failed card charge.
     * Omit on incomplete or contradictory evidence. Never fill gaps from the original request. */
    renewal?: {
      livemode: boolean; source: string; providerFlow: string; mode: string; orderRef: string; providerRequestFingerprint: string;
      amountCapturable: number; errorCharge: string | null; errorMethod: string | null;
      charge: { id: string; intent: string; customer: string; method: string; methodType: string; status: string; amount: number; currency: string;
        livemode: boolean; paid: boolean; captured: boolean; refunded: boolean; amountCaptured: number; amountRefunded: number };
    };
  }>;
}

/** Optional list of a customer's payments. With it, a renewal whose payment reference was lost ends without a person. */
export interface StripePaymentListClient {
  /** Every PaymentIntent of one customer, from the list by `customer`, never from search. `localIntentId` is `metadata.paymentIntentId`
   * of each payment. `complete` is false when the provider has more payments than this answer. */
  listCustomerPaymentIntents(customer: string): Promise<{ payments: readonly { id: string; localIntentId: string | null }[]; complete: boolean }>;
}

/** Host-owned client, credentials, SDK construction and mode policy. clock returns UTC seconds. */
export interface StripePaymentAdapterConfig {
  client: Omit<StripeSandboxClient, "createSetupIntent"> & Partial<Pick<StripeSandboxClient, "createSetupIntent">> & StripePaymentIntentReader
    & Partial<StripeRefundClient> & Partial<StripeRecoveryClient> & Partial<StripePaymentListClient>;
  webhookSigningSecrets: readonly string[];
  mode: "live" | "test";
  supportedCurrencies: readonly string[];
  toleranceSeconds?: number;
  clock?: () => number;
  /** Report a verified uncollected invalid request as failed without retry advice. */
  acceptUncollectedInvalidRequest?: boolean;
}

/** Observed protocol capabilities; account activation remains host-owned. */
export const stripePaymentCapabilities: Readonly<PaymentAdapterCapabilities> = Object.freeze<PaymentAdapterCapabilities>({
  providerKind: stripePaymentProviderProfile.provider,
  captureFlows: Object.freeze([Object.freeze({ kind: "card_payment", handoff: "client-confirmed", methodFamilies: Object.freeze(["card", "wallet"] as const) })]),
  requiresStoredMandateEvidence: false,
  assessMandate: () => ({ chargeable: true }),
  unattendedChargeFlow: "off_session_payment",
  payerContext: Object.freeze({ requiresPayerBlock: false, customerRefFallsBackToContactEmail: false }),
  methodHealth: Object.freeze({ requiresCustomerRef: true, requiredMethodKind: null, requiresPayerContact: false }),
  terminalOutcomeReporting: Object.freeze({ kind: "status_field", silenceBecomesSuspectAfterMinutes: 360 }),
  mandateUpsertIsSubscriptionScoped: false,
  /** declared by the host through the adapter config */
  supportedCurrencies: Object.freeze([]),
  unattended: "supported", readback: "supported", close: "unsupported", exactAbsence: "unsupported",
  refundObservation: "supported", refundCreate: "unsupported", authorizationCaptureSplit: "unsupported",
});

/**
 * Content-Security-Policy directive additions required to mount Stripe Payment Element
 * in a browser checkout without loosening framing or form targets.
 * @experimental
 */
export const stripePaymentElementCsp: Readonly<{
  scriptSrc: readonly string[];
  frameSrc: readonly string[];
  connectSrc: readonly string[];
  imgSrc: readonly string[];
}> = Object.freeze({
  scriptSrc: Object.freeze(["https://js.stripe.com"]),
  frameSrc: Object.freeze(["https://js.stripe.com", "https://hooks.stripe.com"]),
  connectSrc: Object.freeze(["https://api.stripe.com", "https://r.stripe.com", "https://m.stripe.network"]),
  imgSrc: Object.freeze(["https://*.stripe.com"]),
});

type VerificationResult = Awaited<ReturnType<PaymentVerifyNormalizePort["verifyAndNormalize"]>>;
const refusal = (reason: Extract<VerificationResult, { kind: "refusal" }>["reason"]): VerificationResult => ({ kind: "refusal", reason });

/** Standalone webhook verify/normalize boundary; requires no execution credentials and performs no I/O. */
export function createStripeWebhookVerifyPort(config: StripeWebhookVerifyPortConfig): PaymentVerifyNormalizePort {
  if (config.mode !== undefined && config.mode !== "live" && config.mode !== "test") throw new Error("Invalid payment mode");
  const tolerance = config.toleranceSeconds ?? 300;
  if (!Number.isFinite(tolerance) || tolerance < 0) throw new Error("Invalid signature tolerance");
  const secrets = [...config.webhookSigningSecrets];
  const now = config.clock ?? (() => Math.floor(Date.now() / 1000));
  return {
    async verifyAndNormalize(input) {
      const header = Object.entries(input.headers).find(([key]) => key.toLowerCase() === "stripe-signature")?.[1];
      if (typeof header !== "string") return refusal("signature");
      const parsed = parseStripeSignatureHeader(header);
      const current = now();
      if (!parsed || !Number.isFinite(current)) return refusal("signature");
      // The preserved verifier supplies HMAC and comparison; this layer owns configurable freshness.
      if (Math.abs(current - parsed.timestampSec) > tolerance) return refusal("stale");
      const rawBody = Buffer.from(input.rawBody).toString("utf8");
      if (!Buffer.from(rawBody).equals(Buffer.from(input.rawBody))) return refusal("malformed");
      if (!verifyStripeSignature({ rawBody, signatureHeader: header, endpointSecret: secrets, now: () => parsed.timestampSec })) return refusal("signature");
      try {
        const raw: unknown = JSON.parse(rawBody);
        if (!raw || typeof raw !== "object" || Array.isArray(raw)) return refusal("malformed");
        const event = raw as Record<string, unknown>;
        if (config.mode !== undefined && typeof event.livemode === "boolean" && event.livemode !== (config.mode === "live")) return refusal("unsupported-event");
        return mapVerifiedStripeEvent(event, config.ownAccountRef, config.acceptUncollectedInvalidRequest);
      } catch { return refusal("malformed"); }
    },
  };
}

/** Explicit construction is the only activation point; importing performs no I/O. */
export function createStripePaymentAdapter(config: StripePaymentAdapterConfig): PaymentAdapter {
  if (config.mode !== "live" && config.mode !== "test") throw new Error("Invalid payment mode");
  const declaredCurrencies = config.supportedCurrencies;
  if (!Array.isArray(declaredCurrencies) || declaredCurrencies.length === 0
    || ![...declaredCurrencies].every(currency => typeof currency === "string" && currency.length === 3 && /^[A-Z]{3}$/u.test(currency))) {
    throw new Error("Invalid supported currencies");
  }
  const supportedCurrencies = Object.freeze([...declaredCurrencies]);
  const ownAccountRef = config.client.ownAccountRef;
  const verifyPort = createStripeWebhookVerifyPort({
    webhookSigningSecrets: config.webhookSigningSecrets,
    mode: config.mode,
    toleranceSeconds: config.toleranceSeconds,
    clock: config.clock,
    acceptUncollectedInvalidRequest: config.acceptUncollectedInvalidRequest,
    ownAccountRef,
  });
  const client = {
    createPaymentIntent: config.client.createPaymentIntent.bind(config.client),
    createSetupIntent: inputSetup,
    ensureCustomer: config.client.ensureCustomer?.bind(config.client),
  };
  const legacyExecution = createStripeSandboxPaymentExecutionAdapter({ client });
  const scopedExecution = createStripeSandboxPaymentExecutionAdapter({ client: {
    ...client,
    async createPaymentIntent(input, options) {
      const { amount, currency } = input;
      const intent = await client.createPaymentIntent(input, options);
      // Dispatch may have succeeded. Leave the attempt prepared without exposing a handoff.
      if (intent.amount !== amount || intent.currency?.toLowerCase() !== currency) {
        throw new Error("PaymentIntent money mismatch");
      }
      return intent;
    },
  } });
  function inputSetup(...args: Parameters<StripeSandboxClient["createSetupIntent"]>) {
    if (!config.client.createSetupIntent) throw new Error("Method setup unsupported by injected client");
    return config.client.createSetupIntent(...args);
  }
  const reader = createStripePaymentReconciliationProvider(config.client);
  const validateInput: PaymentAttemptPort["validateInput"] = input => {
    if (input.mode !== config.mode || !["initial", "recovery", "renewal-unattended"].includes(input.purpose)
      || !input.attemptRef || !input.intentRef || !input.fingerprint || !input.providerIdempotencyKey
      || !Number.isSafeInteger(input.money.amountMinor) || input.money.amountMinor <= 0
      || !supportedCurrencies.includes(input.money.currency)
      || (input.orderMode !== undefined && !["one_time", "subscription_cycle"].includes(input.orderMode))
      || (input.purpose === "renewal-unattended" && input.orderMode === "one_time")
      || input.customerAuthorization !== undefined
      || (input.purpose === "renewal-unattended" && !input.storedMethod?.reference)) {
      throw new Error("Unsupported payment input");
    }
  };
  type ReadPayment = PaymentReadbackPort["readPayment"];
  /** `closed`: cancelled with an explicit zero collected. */
  const observe = async (input: Parameters<ReadPayment>[0]): Promise<{ answer: PaymentReadbackEnvelope; canceled?: boolean; closed?: boolean }> => {
    const base = { identity: input.identity, expectedMoney: input.expectedMoney, purpose: input.purpose };
    if (input.identity.provider !== stripePaymentProviderProfile.provider || !input.identity.providerPaymentRef) return { answer: { ...base, kind: "unsupported" } };
    try {
      // Bind the response to the requested remote object before translating status.
      const recovered = input.purpose === "recovery"
        ? await config.client.retrievePaymentIntentForRecovery?.(input.identity.providerPaymentRef) : undefined;
      const intent = recovered?.intent ?? await config.client.retrievePaymentIntent(input.identity.providerPaymentRef);
      // Two renewals can have the same price. A payment that names another local intent is never this one.
      if (intent.id !== input.identity.providerPaymentRef || (recovered?.localIntentId && recovered.localIntentId !== input.identity.intentRef)) {
        return { answer: unknownReadback(base, input.includeDiagnostic && "identity_mismatch") };
      }
      if (intent.amount !== input.expectedMoney.amountMinor || intent.currency?.toUpperCase() !== input.expectedMoney.currency.toUpperCase()) {
        return { answer: unknownReadback(base, input.includeDiagnostic && "money_mismatch") };
      }
      const rawStatus = readStripeIntentStatus(intent, input.identity.providerPaymentRef, input.purpose, config.acceptUncollectedInvalidRequest);
      if (rawStatus.status === "unknown") return { answer: unknownReadback(base) };
      const activeClientAction = input.purpose === "active_checkout"
        && !(config.acceptUncollectedInvalidRequest === true && intent.last_payment_error?.type === "invalid_request_error")
        && (noIssuerWasAsked(intent) || declinedAwaitingAnotherMethod(intent)
          || intent.status === "requires_action" || intent.status === "requires_confirmation");
      const status = activeClientAction && (intent.status === "requires_action" || intent.status === "requires_confirmation")
        ? { ...rawStatus, status: "pending" as const }
        : rawStatus;
      const clientSecret = typeof intent.client_secret === "string" && intent.client_secret.trim().length > 0
        ? intent.client_secret
        : null;
      const handoff: PaymentMethodHandoff | undefined = activeClientAction && clientSecret
        ? { kind: "client-confirmed" as const, payload: brandTransientSecret(clientSecret) }
        : undefined;
      const canceled = intent.status === "canceled", facts = { canceled, closed: canceled && intent.amount_received === 0 };
      let answer = readback(base, status, ownAccountRef, handoff, input.includeDiagnostic);
      if (answer.kind === "failed" && !canceled) {
        const evidence = intent.diagnosticFailureEvidence ?? stripeFailureEvidence(intent, { source: "readback" });
        if (evidence?.disposition === "unreadable") return { answer: unknownReadback(base) };
        if (evidence?.refusalVerified) answer = { ...answer, refusal: neutralDecline({
          code: evidence.code ?? "provider_declined", mandateUnsupported: false,
          ...stripeRefusalSignals(evidence.code, evidence.declineCode, intent.status, evidence.adviceCode),
        }) };
      }
      if (!recovered || !("observedMoney" in answer)) return { answer, ...facts };
      const { localIntentId, chargedAt } = recovered;
      // Only a paid read gets a time. With one, a renewal run would record a refusal that it cannot classify.
      const paidAt = answer.kind === "succeeded" && Number.isSafeInteger(chargedAt) && chargedAt! > 0 ? new Date(chargedAt! * 1000).toISOString() : null;
      // A cancelled payment keeps the decline that came before, so it did not end unfinished.
      const declined = canceled || intent.status === "requires_payment_method" ? intent.last_payment_error : null;
      return { ...facts, answer: { ...answer, providerOccurredAt: answer.providerOccurredAt ?? paidAt,
        ...(localIntentId ? { intentRef: localIntentId } : {}),
        ...(answer.kind === "succeeded" || canceled || declined ? {} : { unfinished: true as const }) } };
    } catch { return { answer: unknownReadback(base) }; }
  };
  const read: ReadPayment = async input => (await observe(input)).answer;
  const refunds = createStripeRefunds(config.client);
  const closeDeclinedRenewal = renewalClosure(config, ownAccountRef);
  const listPayments = config.client.listCustomerPaymentIntents?.bind(config.client);
  return {
    ...(ownAccountRef ? { accountScope: Object.freeze({ accountRef: ownAccountRef, mode: config.mode }) } : {}),
    capabilities: { ...stripePaymentCapabilities, supportedCurrencies, close: config.client.cancelPaymentIntent ? "supported" : "unsupported",
      refundCreate: refunds ? "supported" : "unsupported" },
    ...refunds,
    attemptPort: {
      validateInput,
      async execute(input) {
        validateInput(input);
        const execution = input.paymentScope === undefined ? legacyExecution : scopedExecution;
        const result = await execution.execute({
          idempotencyKey: input.attemptRef, providerIdempotencyKey: input.providerIdempotencyKey,
          providerRequestFingerprint: input.fingerprint, paymentIntentId: input.intentRef,
          amountMinor: input.money.amountMinor, currency: input.money.currency,
          mode: input.purpose === "renewal-unattended" ? "subscription_cycle" : input.orderMode ?? "one_time",
          orderRef: input.orderRef ?? input.intentRef,
          clientId: input.clientId, customerRef: input.customerRef, saveForFutureUse: input.saveForFutureUse,
          providerFlow: input.purpose === "renewal-unattended" ? "off_session_payment" : "one_time_payment",
          paymentMethodRef: input.storedMethod?.reference,
        });
        return {
          outcome: result.providerDecline
            ? { kind: "decline", refusal: neutralDecline(result.providerDecline) }
            : { kind: "attempt", status: result.attemptStatus },
          // A synchronous issuer decline is not proof of a pre-dispatch refusal.
          dispatch: result.providerAttemptId ? { kind: "dispatched", providerPaymentRef: result.providerAttemptId } : { kind: "unknown" },
          ...(result.clientSecret ? { handoff: { kind: "client-confirmed", payload: result.clientSecret as TransientSecret } as const } : {}),
          diagnostics: { webhookExpected: result.webhookExpected === true, recoveryRequired: result.recoveryRequired === true },
          persistence: { providerSessionId: result.providerSessionId, nextActionKind: result.nextActionKind,
            requestPayload: result.requestPayload, responsePayload: result.responsePayload,
            customerProviderRef: result.customerProviderRef, paymentMethodRef: result.paymentMethodRef,
            ...(result.providerDecline ? { declineReason: result.providerDecline.code } : {}) },
        };
      },
    },
    methodPort: {
      async setupMethod(input) {
        if (!config.client.createSetupIntent) return { kind: "unsupported" };
        const setup = await config.client.createSetupIntent({ customer: input.customer, metadata: input.metadata, usage: "off_session" }, { idempotencyKey: input.idempotencyKey });
        if (!setup.client_secret) throw new Error("Method setup handoff unavailable");
        return { kind: "ready", setupRef: setup.id, handoff: { kind: "client-confirmed", payload: setup.client_secret as TransientSecret }, replayed: false };
      },
    },
    verifyPort,
    readbackPort: {
      readPayment: read,
      ...(closeDeclinedRenewal ? { closeDeclinedRenewal } : {}),
      ...(reader.closePayment ? { close: async (input: Parameters<ReadPayment>[0]): Promise<PaymentReadbackEnvelope> => {
        // A declined payment also reads as failed, but it still takes another card. Only a cancelled one is closed.
        const settled = ({ answer, closed }: Awaited<ReturnType<typeof observe>>) => answer.kind !== "failed" || closed ? answer
          : unknownReadback({ identity: input.identity, expectedMoney: input.expectedMoney, purpose: input.purpose });
        // Check configured money and object identity before a destructive provider operation.
        const before = await observe(input);
        if (before.canceled || (before.answer.kind !== "pending" && before.answer.kind !== "failed")) return settled(before);
        // The reply of the cancellation can be lost, so the second read decides.
        await reader.closePayment!({ providerPaymentId: input.identity.providerPaymentRef! }).catch(() => undefined);
        return settled(await observe(input));
      } } : {}),
      ...(listPayments ? { async findPayments({ intentRef, customerRef }: { intentRef: string; customerRef: string }) {
        const { payments, complete } = await listPayments(customerRef);
        return { complete, providerPaymentRefs: payments.filter(payment => payment.localIntentId === intentRef).map(payment => payment.id) };
      } } : {}),
    },
  };
}

const refundRequestKey = "openlup_refund_request";
// The provider answers these before it moves money. Every other error leaves the outcome unknown.
const refundRefusals: ReadonlySet<unknown> = new Set(["charge_already_refunded", "charge_disputed", "refund_disputed_payment",
  "amount_too_large"]);

function createStripeRefunds(client: Partial<StripeRefundClient>): Required<Pick<PaymentAdapter, "createRefund" | "findRefund">> | null {
  if (!client.createRefund || !client.listRefunds) return null;
  const createRefund = client.createRefund.bind(client), listRefunds = client.listRefunds.bind(client);
  const facts = (refund: StripeRefundLike) => ({ providerRefundRef: refund.id,
    money: { amountMinor: refund.amount, currency: refund.currency.toUpperCase() } });
  const refused = { kind: "refused", refusal: { code: "hard_do_not_retry", hints: [] } } as const;
  return {
    async createRefund({ providerPaymentRef, providerIdempotencyKey, money }) {
      if (!providerPaymentRef.trim() || !providerIdempotencyKey.trim() || !Number.isSafeInteger(money.amountMinor) || money.amountMinor <= 0) {
        throw new Error("Unsupported refund input");
      }
      let refund: StripeRefundLike;
      try {
        refund = await createRefund({ paymentIntent: providerPaymentRef, amount: money.amountMinor,
          metadata: { [refundRequestKey]: providerIdempotencyKey } }, { idempotencyKey: providerIdempotencyKey });
      } catch (error) {
        if (error instanceof Error && "code" in error && refundRefusals.has(error.code)) {
          return error.code === "charge_already_refunded" ? { ...refused, alreadyRefunded: true } : refused;
        }
        throw error;
      }
      if (refund.status === "failed" || refund.status === "canceled") return refused;
      return { kind: "accepted", status: refund.status === "succeeded" ? "succeeded" : "pending", ...facts(refund) };
    },
    async findRefund({ providerPaymentRef, providerIdempotencyKey }) {
      const { refunds, complete } = await listRefunds(providerPaymentRef);
      const refund = refunds.find(item => item.metadata?.[refundRequestKey] === providerIdempotencyKey);
      if (!refund) return { kind: complete ? "absent" : "unknown" };
      return { kind: "found", status: refund.status === "succeeded" ? "succeeded"
        : refund.status === "failed" || refund.status === "canceled" ? "failed" : "pending", ...facts(refund) };
    },
  };
}

function neutralDecline(decline: NonNullable<PaymentExecutionResult["providerDecline"]>): PaymentRefusalEnvelope {
  const hints = decline.neutralReasonHints ?? [];
  const classified = classifyPaymentFailure({ adviceCode: decline.adviceCode, neutralReasonHints: hints });
  return { code: classified.failureClass, hints,
    ...(decline.adviceCode && isPaymentRetryAdviceCode(decline.adviceCode) ? { adviceCode: decline.adviceCode } : {}) };
}

type CloseRenewal = NonNullable<PaymentReadbackPort["closeDeclinedRenewal"]>;

/** Only an issuer refusal is eligible. A pending authorization must survive. */
function renewalClosure(config: StripePaymentAdapterConfig, account: string | undefined): CloseRenewal | undefined {
  const recover = config.client.retrievePaymentIntentForRecovery?.bind(config.client);
  const cancel = config.client.cancelPaymentIntent?.bind(config.client);
  if (!recover || !cancel || config.mode !== "test" || !config.supportedCurrencies.includes("USD")
    || typeof account !== "string" || !account.trim()) return undefined;
  return async ({ identity: { provider, intentRef, providerPaymentRef: remote, attemptRef },
    expectedMoney: { amountMinor, currency }, accountRef, orderRef, fingerprint, customerRef, methodRef, failureClass, stillAuthorized }) => {
    if (provider !== stripePaymentProviderProfile.provider || account !== accountRef || typeof remote !== "string" || !remote.trim()
      || ![intentRef, attemptRef, orderRef, fingerprint, customerRef, methodRef].every(value => typeof value === "string" && value.trim())
      || currency !== "USD" || !Number.isSafeInteger(amountMinor) || amountMinor <= 0
      || (failureClass !== "soft_retryable" && failureClass !== "soft_retry_delayed")) return "unknown";

    // A canceled response may have lost the decline fields during mapping.
    // Accept a cleared error only. A retained error needs reconciliation.
    const clear = (intent: StripeIntentLike) => intent.last_payment_error == null && intent.diagnosticFailureEvidence === undefined;
    const matches = (facts: Record<string, unknown>, localId: unknown) =>
      localId === intentRef && facts.orderRef === orderRef && facts.providerRequestFingerprint === fingerprint
      && facts.source === "openlup.payment-control" && facts.mode === "subscription_cycle"
      && facts.providerFlow === "off_session_payment";
    // Older clients return only the flat intent. Never discard contrary
    // identity evidence when a client supplies the provider metadata.
    const consistent = (intent: StripeIntentLike) => {
      if (!("metadata" in intent)) return true;
      const metadata = evidenceRecord(intent.metadata);
      return matches(metadata, metadata.paymentIntentId);
    };
    const inspect = async (id: string) => {
      const { intent, localIntentId, renewal } = await recover(id);
      const charge = renewal?.charge;
      if (!renewal || !charge || intent.id !== id || !consistent(intent)
        || renewal.livemode !== false || !matches(renewal, localIntentId)
        || intent.amount !== amountMinor || intent.currency !== "usd" || intent.customer !== customerRef
        || intent.amount_received !== 0 || renewal.amountCapturable !== 0 || intent.next_action !== null
        || (intent.payment_method !== null && intent.payment_method !== methodRef)
        || !charge.id?.trim() || intent.latest_charge !== charge.id || charge.intent !== id
        || charge.methodType !== "card" || charge.customer !== customerRef || charge.method !== methodRef || charge.currency !== "usd" || charge.amount !== amountMinor
        || charge.status !== "failed" || charge.paid !== false || charge.captured !== false || charge.refunded !== false
        || charge.amountCaptured !== 0 || charge.amountRefunded !== 0 || charge.livemode !== false) return;
      const canceled = intent.status === "canceled";
      if (!canceled && intent.status !== "requires_payment_method") return;
      if (canceled && (!clear(intent) || renewal.errorCharge !== null || renewal.errorMethod !== null)) return;
      if (!canceled) {
        const error = intent.last_payment_error;
        if (error?.type !== "card_error" || renewal.errorCharge !== charge.id || renewal.errorMethod !== methodRef) return;
        const evidence = stripeFailureEvidence(intent, { source: "readback", knownCardOnlyRequest: true });
        const retained = intent.diagnosticFailureEvidence;
        if (!evidence || evidence.disposition !== "present" || !evidence.refusalVerified
          || (retained !== undefined && (retained.disposition !== "present" || !retained.refusalVerified
            || retained.code !== evidence.code || retained.declineCode !== evidence.declineCode
            || retained.adviceCode !== evidence.adviceCode || retained.providerChargeId !== charge.id
            || retained.providerPaymentId !== id || (retained.method != null && retained.method.kind !== "card")
            || (retained.operation != null && retained.operation !== "stored_method_payment")))
          || neutralDecline({ code: evidence.code ?? "provider_declined", mandateUnsupported: false,
            ...stripeRefusalSignals(error.code, error.decline_code, intent.status, error.advice_code) }).code !== failureClass) return;
      }
      return { canceled, charge: charge.id };
    };
    try {
      const before = await inspect(remote);
      if (!before) return "unknown";
      if (before.canceled) return "closed_zero";
      if (await stillAuthorized() !== true) return "unknown";
      // The reply can be lost. Only a fresh read can prove closure.
      const lost = Symbol();
      const reply = await cancel(remote).catch<typeof lost>(() => lost);
      const after = await inspect(remote);
      if (reply !== lost && (!reply || !consistent(reply) || !clear(reply) || reply.id !== remote || reply.status !== "canceled" || reply.amount_received !== 0
        || reply.amount !== amountMinor || reply.currency !== "usd" || reply.customer !== customerRef
        || reply.next_action !== null || reply.latest_charge !== before.charge || (reply.payment_method !== null && reply.payment_method !== methodRef))) return "unknown";
      return after?.canceled && after.charge === before.charge ? "closed_zero" : "unknown";
    } catch { return "unknown"; }
  };
}

function unknownReadback(base: Pick<PaymentReadbackEnvelope, "identity" | "expectedMoney" | "purpose">,
  diagnostic?: PaymentReadbackDiagnostic): PaymentReadbackEnvelope {
  return { ...base, kind: "unknown", reason: "indeterminate", ...(diagnostic ? { diagnostic } : {}) };
}

function readback(base: Pick<PaymentReadbackEnvelope, "identity" | "expectedMoney" | "purpose">,
  status: Awaited<ReturnType<ReturnType<typeof createStripePaymentReconciliationProvider>["readPayment"]>>,
  ownAccountRef?: string,
  handoff?: PaymentMethodHandoff,
  includeDiagnostic?: true): PaymentReadbackEnvelope {
  if (status.status === "unknown" || status.amountMinor === null || !Number.isSafeInteger(status.amountMinor) || !status.currency
    || (status.status === "succeeded" && status.capturedAmountBasis !== "provider_capture_v1")) {
    return unknownReadback(base, includeDiagnostic && status.status === "succeeded" ? "capture_review" : undefined);
  }
  return { ...base, kind: status.status, observedMoney: { amountMinor: status.amountMinor, currency: status.currency },
    providerOccurredAt: status.occurredAt,
    ...(status.capturedAmountBasis ? { capturedAmountBasis: status.capturedAmountBasis } : {}),
    ...(status.status === "succeeded" && typeof ownAccountRef === "string" && ownAccountRef.trim() ? { providerAccountRef: ownAccountRef } : {}),
    ...((status.status === "pending" || status.status === "failed") && handoff ? { handoff } : {}) };
}

/**
 * An intent the issuer declined that still takes another payment method. The provider returns a
 * declined intent to `requires_payment_method`, keeps the refusal in `last_payment_error`, and has
 * received nothing. The buyer still in that checkout may pay it with another method, so the
 * `active_checkout` readback reports the decline and also hands the same intent back; it never opens
 * a second one. A cancelled, processing, capturable or paid intent is never in this state.
 */
function declinedAwaitingAnotherMethod(intent: StripeIntentLike): boolean {
  return intent.status === "requires_payment_method" && Boolean(intent.last_payment_error) && !intent.amount_received;
}

/** Preserve donor money classifications in the neutral evidence union. */
function mapStripeOutcome(eventType: string): VerifiedPaymentEvidence["outcome"] | null {
  switch (eventType) {
    case "payment.succeeded": return "succeeded";
    case "payment.failed": return "failed";
    case "payment.refunded": return "refunded";
    case "payment.requires_action": return "pending";
    case "payment.disputed": return "disputed";
    default: return null;
  }
}

function mapVerifiedStripeEvent(raw: Record<string, unknown>, ownAccountRef?: string, acceptUncollectedInvalidRequest?: boolean): VerificationResult {
  let normalized: ReturnType<typeof normalizeStripeWebhookEvent>;
  try { normalized = normalizeStripeWebhookEvent(raw, ownAccountRef); }
  catch (error) {
    return refusal(error instanceof Error && error.message.startsWith("Unsupported Stripe webhook event:") ? "unsupported-event" : "malformed");
  }
  const object = (raw.data as { object: Record<string, unknown> }).object;
  const occurred = typeof raw.created === "number" && Number.isFinite(raw.created)
    ? normalized.occurredAt : typeof raw.created === "string" && Number.isFinite(Date.parse(raw.created)) ? normalized.occurredAt : null;
  const metadata = object.metadata && typeof object.metadata === "object" ? object.metadata as Record<string, unknown> : {};
  const intentRef = typeof metadata.paymentIntentId === "string" ? metadata.paymentIntentId : null;
  const identity = { provider: stripePaymentProviderProfile.provider, providerEventId: normalized.providerEventId,
    providerOccurredAt: occurred };
  let result: Omit<VerifiedMethodEvidence, "fingerprint"> | Omit<VerifiedPaymentEvidence, "fingerprint">;
  if (normalized.methodLifecycle || normalized.eventType.startsWith("setup.")) {
    const lifecycle: PaymentMethodLifecycleEvent | null | undefined = normalized.methodLifecycle;
    const method = lifecycle?.providerMethodRef ?? (typeof object.payment_method === "string" ? object.payment_method
      : object.payment_method && typeof object.payment_method === "object" ? (object.payment_method as { id?: unknown }).id : null);
    if (typeof method !== "string" || !method) return refusal("unsupported-event");
    const outcomes: Record<string, VerifiedMethodEvidence["outcome"]> = {
      method_registered: "registered", method_updated: "updated", method_revoked: "revoked", method_expired: "expired", method_suspended: "suspended",
      "setup.succeeded": "registered", "setup.failed": "failed", "setup.requires_action": "requires-action",
    };
    const outcome = outcomes[lifecycle?.kind ?? normalized.eventType];
    if (!outcome) return refusal("unsupported-event");
    result = { ...identity, kind: "method", outcome, methodRef: method,
      ...(normalized.reusableMethod ? { reusableMethod: registrationFacts(normalized.reusableMethod) } : {}),
      setupRef: typeof raw.type === "string" && raw.type.startsWith("setup_intent.") ? normalized.providerPaymentId : null, intentRef,
      // Missing provider time must not turn the donor's epoch fallback into a lifecycle fact.
      ...(lifecycle && occurred !== null ? { methodLifecycle: lifecycle } : {}) };
  } else {
    const outcome = mapStripeOutcome(normalized.eventType);
    if (!outcome) return refusal("unsupported-event");
    const money = Number.isSafeInteger(normalized.amountMinor) && normalized.amountMinor! > 0 && normalized.currency
      ? { amountMinor: normalized.amountMinor!, currency: normalized.currency } : null;
    const snapshot = normalized.rawPayload.stripeRefundSnapshot as { chargeId: string; amountRefundedMinor: number } | undefined;
    if (outcome === "refunded" && (!snapshot || !money)) return refusal("malformed");
    // Cancellation retains an earlier decline but supplies no new refusal.
    const invalidRequest = acceptUncollectedInvalidRequest === true && raw.type === "payment_intent.payment_failed"
      && uncollectedInvalidRequest(object);
    if (invalidRequest) {
      normalized.rawPayload.failureEvidence = stripeFailureEvidence(object, { source: "webhook" });
    }
    const failure = !invalidRequest && outcome === "failed" && raw.type !== "payment_intent.canceled" && object.last_payment_error
      ? stripeFailureEvidence(object, { source: "webhook", confirmedFailureEvent: true }) : null;
    if (failure?.disposition === "unreadable") return refusal("malformed");
    result = { ...identity, ...(normalized.reusableMethod ? { reusableMethod: registrationFacts(normalized.reusableMethod) } : {}), kind: "money", providerPaymentRef: normalized.providerPaymentId, intentRef, attemptRef: null, outcome, money,
      ...(snapshot && money ? { refund: { kind: "cumulative-snapshot" as const, operationId: snapshot.chargeId,
        originalPaymentMoney: money, refundedMoney: { amountMinor: snapshot.amountRefundedMinor, currency: money.currency } } } : {}),
      ...(failure ? { refusal: neutralDecline({ code: "provider_declined", mandateUnsupported: false,
        ...stripeRefusalSignals(failure.code, failure.declineCode, object.status, failure.adviceCode) }) } : {}),
    };
  }
  // The old Stripe receipt preferred the requested amount. This alternate
  // identity is restricted to reading a completed historical receipt.
  const priorAmount = typeof object.amount === "number" ? object.amount : object.amount_received;
  const historicalCaptureFingerprint = result.kind === "money" && result.outcome === "succeeded"
    && typeof priorAmount === "number" && Number.isSafeInteger(priorAmount) && priorAmount > 0
    && priorAmount !== result.money?.amountMinor && normalized.currency
    ? createHash("sha256").update(JSON.stringify({ ...result,
      money: { amountMinor: priorAmount, currency: normalized.currency } })).digest("hex")
    : undefined;
  // The donor normalizer constructs this filtered carrier outside event identity.
  const fingerprint = createHash("sha256").update(JSON.stringify(result)).digest("hex");
  const providerChargeId = readStripeObjectRef(object.latest_charge);
  const expandedMethod = object.payment_method && typeof object.payment_method === "object"
    ? (object.payment_method as { type?: unknown }).type : undefined;
  const cardOnly = Array.isArray(object.payment_method_types) && object.payment_method_types.length === 1
    && object.payment_method_types[0] === "card" && (expandedMethod === undefined || expandedMethod === "card");
  const providerAuditPayload = raw.type === "payment_intent.succeeded" && occurred !== null
    ? { ...normalized.rawPayload, ...(cardOnly ? { cardOnly } : {}), ...(providerChargeId?.trim() ? { providerChargeId } : {}),
      captureTimeBasis: typeof raw.created === "number" && Number.isSafeInteger(raw.created)
      ? "signed_event_v1" : "invalid_event_time" }
    : normalized.rawPayload;
  if (result.kind === "method") {
    const providerCustomerRef = readStripeObjectRef(object.customer) ?? normalized.reusableMethod?.providerCustomerRef ?? undefined;
    return { ...result, fingerprint, ...(providerCustomerRef ? { providerCustomerRef } : {}), providerAuditPayload };
  }
  return { ...result, fingerprint,
    ...(historicalCaptureFingerprint ? { historicalCaptureFingerprint } : {}),
    ...(result.outcome === "succeeded" && result.money ? { capturedAmountBasis: "provider_capture_v1" as const } : {}),
    providerAuditPayload };
}

function readStripeObjectRef(value: unknown): string | undefined {
  if (typeof value === "string" && value.length > 0) return value;
  if (value && typeof value === "object" && !Array.isArray(value)) {
    const id = (value as { id?: unknown }).id;
    if (typeof id === "string" && id.length > 0) return id;
  }
  return undefined;
}

/**
 * @experimental Reference-application support surface; may change.
 * @deprecated Scheduled for removal in 2.0.0; compose via `PaymentAdapter` / `PaymentProviderRegistry` from `@openlup/platform/payments/contracts` and `createPaymentProviderRegistry` from `@openlup/platform/payments`.
 * Reference consumer: `server/adapters/stripe/stripeAdapterFactory.ts`.
 */
export { createStripeSandboxPaymentExecutionAdapter } from "./stripeSandboxPaymentExecutionAdapter.js";

/**
 * @experimental Reference-application support surface; may change.
 * @deprecated Scheduled for removal in 2.0.0; compose via `PaymentAdapter` / `PaymentProviderRegistry` from `@openlup/platform/payments/contracts` and `createPaymentProviderRegistry` from `@openlup/platform/payments`.
 * Reference consumer: `server/runtime/paymentProviderReadbackRegistry.ts`.
 */
export { createStripePaymentReconciliationProvider, type StripePaymentReconciliationProviderOptions } from "./stripePaymentReconciliationProvider.js";

/**
 * @experimental Reference-application support surface; may change.
 * @deprecated Scheduled for removal in 2.0.0; compose via `PaymentAdapter` / `PaymentProviderRegistry` from `@openlup/platform/payments/contracts` and `createPaymentProviderRegistry` from `@openlup/platform/payments`.
 * Reference consumer: `server/infra/stripe/stripeApiClient.ts`.
 */
export { mapStripeIntent } from "./intentMapper.js";

/**
 * @experimental Reference-application support surface; may change.
 * @deprecated Scheduled for removal in 2.0.0; compose via `PaymentAdapter` / `PaymentProviderRegistry` from `@openlup/platform/payments/contracts` and `createPaymentProviderRegistry` from `@openlup/platform/payments`.
 * Reference consumer: `server/infra/stripe/stripeApiClient.ts`.
 */
export { mapSetupIntent } from "./intentMapper.js";

/**
 * @experimental Reference-application support surface; may change.
 * @deprecated Scheduled for removal in 2.0.0; compose via `PaymentAdapter` / `PaymentProviderRegistry` from `@openlup/platform/payments/contracts` and `createPaymentProviderRegistry` from `@openlup/platform/payments`.
 * Reference consumer: `server/adapters/paymentRecoveryGuidance.ts`.
 */
export { normalizeStripeFailureEvidence } from "./stripeFailureEvidence.js";

function registrationFacts(method: NonNullable<ReturnType<typeof normalizeStripeWebhookEvent>["reusableMethod"]>) {
  return { providerCustomerRef: method.providerCustomerRef, providerMethodRef: method.providerMethodRef,
    providerMandateRef: method.providerMandateRef, methodKind: method.methodKind, status: method.status, consentSnapshot: method.consentSnapshot };
}
