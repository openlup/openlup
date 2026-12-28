import { tpayPaymentProviderProfile } from "./providerProfile.js";
import { createHash, type X509Certificate } from "node:crypto";
import { classifyPaymentFailure, isPaymentRetryAdviceCode } from "@openlup/core/payment";
import type { PaymentAdapter, PaymentAttemptPort, PaymentExecutionEnvelope,
  PaymentReadbackDiagnostic, PaymentReadbackEnvelope, PaymentRefusalEnvelope, PaymentVerifyNormalizePort,
  PaymentRefundObservation, VerifiedMethodEvidence, VerifiedPaymentEvidence } from "../contracts/index.js";
import type { PaymentExecutionInput, PaymentExecutionResult } from "./donorContracts.js";
import { tpayPaymentCapabilities } from "./capabilities.js";
export { tpayPaymentCapabilities } from "./capabilities.js";
import { createTpayHttpClient } from "./tpayHttpClient.js";
import { createTpayPaymentExecutionAdapter } from "./tpayPaymentExecutionAdapter.js";
import { ProviderAttemptPreDispatchError } from "./preparedProviderAttempt.js";
import { createTpayPaymentReconciliationProvider } from "./tpayPaymentReconciliationProvider.js";
import { parseX509Certificate, verifyTpayJwsSignature, type TpayJwsCertificateResolver } from "./webhookJwsVerifier.js";
import { normalizeTpayWebhook, toNormalizedProviderTpayWebhook } from "./webhookNormalizer.js";

/** Standalone webhook verification config; requires no Tpay API execution credentials. */
export interface TpayWebhookVerifyPortConfig {
  /** Inline root certificate PEM, or a lazy loader invoked only after signature header presence checks. */
  rootCertificatePem?: string | (() => string | Promise<string>);
  /** HTTPS URL of the root certificate; fetched lazily with `redirect: "error"` when `rootCertificatePem` is omitted. */
  rootCertificateUrl?: string;
  /** HTTPS certificate directory ending in a slash; enforces origin/path canonicalization for `x5u` certificate fetches. */
  allowedCertificateUrlPrefix: string;
  /** Optional certificate fetcher; defaults to HTTPS `fetch(url, { redirect: "error" })`. */
  resolveCertificate?: TpayJwsCertificateResolver;
  /** Optional mode enforcement ("live" | "test"); when omitted, `test_mode` is not filtered. */
  mode?: "live" | "test";
  /** For staging with a production certificate chain. Requires mode test and an explicit signed test marker. */
  requireVerifiedTestMode?: boolean;
  /** Resolve the exact operation from signed data. Missing or conflicting truth refuses the notification. */
  resolveRefundTruth?: (input: {
    providerPaymentRef: string;
    originalPaymentMoney: PaymentRefundObservation["originalPaymentMoney"];
    notificationFingerprint: string;
  }) => Promise<(PaymentRefundObservation & { providerPaymentRef: string }) | null>;
  /** Optional merchant account ID (`id` payload field); when set, notifications for other merchants are refused. */
  expectedMerchantId?: string;
  /** Optional Tpay merchant notification security code; when set, transaction `md5sum` is verified via timing-safe comparison. */
  securityCode?: string;
  /** Prefix for BLIK alias correlation to payment intents; defaults to `"openlup_"`. */
  aliasPrefix?: string;
  /** Event identity dialect: `"qualified"` (default) appends outcome classes; `"legacy"` preserves bare transaction/alias IDs and chargeback refund events for existing ledgers. */
  eventIdentityDialect?: "qualified" | "legacy";
  /** Seven days by default: generous retry allowance assumed until provider schedule is established. */
  maxNotificationAgeSeconds?: number;
  /** Maximum future signed issue time relative to receipt; defaults to 300 seconds. */
  maxClockSkewSeconds?: number;
  /** Clock returning UTC seconds; defaults to `Date.now() / 1000`. */
  clock?: () => number;
}

/** Explicit host configuration. clock returns UTC seconds; imports perform no I/O. */
export interface TpayPaymentAdapterConfig {
  http: { baseUrl: string; clientId: string; clientSecret: string; fetchImpl: (url: string, init?: {
    method?: string; headers?: Record<string, string>; body?: string; signal?: AbortSignal;
  }) => Promise<{ ok: boolean; status: number; json(): Promise<unknown>; text(): Promise<string> }>; timeoutMs?: number };
  notification: {
    requireVerifiedTestMode?: boolean;
    resolveRefundTruth?: TpayWebhookVerifyPortConfig["resolveRefundTruth"];
    rootCertificatePem: string;
    /** HTTPS certificate directory ending in a slash; resolver must enforce redirect/egress policy. */
    allowedCertificateUrlPrefix: string;
    resolveCertificate: TpayJwsCertificateResolver;
    /** Seven days by default: generous retry allowance assumed until provider schedule is established. */
    maxNotificationAgeSeconds?: number;
    /** Maximum future signed issue time relative to receipt; defaults to 300 seconds. */
    maxClockSkewSeconds?: number;
    /** Optional merchant account ID (`id` payload field); when set, notifications for other merchants are refused. */
    expectedMerchantId?: string;
    /** Optional Tpay merchant notification security code; when set, transaction `md5sum` is verified via timing-safe comparison. */
    securityCode?: string;
  };
  urls: { notificationUrl: string; successUrl: string; errorUrl: string };
  modelOActivationEnabled: boolean;
  mode: "live" | "test";
  /** Opt-in: require explicit zero received-funds proof before classifying a failed readback as `"failed"`. */
  requireExplicitZeroPaidOnFailure?: boolean;
  /** Prefix for generated/parsed BLIK alias values; defaults to `"openlup_"`. */
  aliasPrefix?: string;
  clock?: () => number;
}


type Verification = Awaited<ReturnType<PaymentVerifyNormalizePort["verifyAndNormalize"]>>;
const refusal = (reason: Extract<Verification, { kind: "refusal" }>["reason"]): Verification => ({ kind: "refusal", reason });
const stripUndefined = (record: Record<string, unknown>): Record<string, unknown> =>
  Object.fromEntries(Object.entries(record).filter(([, value]) => value !== undefined));

const TPAY_CERTIFICATE_FETCH_TIMEOUT_MS = 10_000;
const MAX_TPAY_CERTIFICATE_BYTES = 64 * 1024;

async function fetchTpayCertificate(url: string): Promise<string> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), TPAY_CERTIFICATE_FETCH_TIMEOUT_MS);
  try {
    const response = await globalThis.fetch(url, { redirect: "error", signal: controller.signal });
    if (!response.ok) {
      await Promise.resolve(response.body?.cancel()).catch(() => {});
      throw new Error("tpay_certificate_fetch_failed");
    }
    return await readBoundedCertificateText(response, controller.signal, MAX_TPAY_CERTIFICATE_BYTES);
  } finally {
    clearTimeout(timeout);
  }
}

async function readBoundedCertificateText(
  response: Response,
  signal: AbortSignal,
  maxBytes: number,
): Promise<string> {
  if (signal.aborted) {
    await Promise.resolve(response.body?.cancel()).catch(() => {});
    throw new Error("tpay_certificate_fetch_timeout");
  }
  const contentLength = response.headers?.get?.("content-length") ?? null;
  if (contentLength !== null && /^\d+$/u.test(contentLength.trim())) {
    const declared = Number.parseInt(contentLength.trim(), 10);
    if (declared > maxBytes) {
      await Promise.resolve(response.body?.cancel()).catch(() => {});
      throw new Error("tpay_certificate_too_large");
    }
  }
  const stream = response.body;
  if (stream == null || typeof stream.getReader !== "function") {
    let onAbort: (() => void) | undefined;
    const aborted = new Promise<never>((_resolve, reject) => {
      onAbort = () => reject(new Error("tpay_certificate_fetch_timeout"));
      signal.addEventListener("abort", onAbort, { once: true });
    });
    aborted.catch(() => {});
    try {
      const text = await Promise.race([response.text(), aborted]);
      if (signal.aborted) throw new Error("tpay_certificate_fetch_timeout");
      if (Buffer.byteLength(text, "utf8") > maxBytes) {
        throw new Error("tpay_certificate_too_large");
      }
      return text;
    } finally {
      if (onAbort) signal.removeEventListener("abort", onAbort);
    }
  }
  const reader = stream.getReader();
  let onAbort: (() => void) | undefined;
  const aborted = new Promise<never>((_resolve, reject) => {
    onAbort = () => {
      void Promise.resolve(reader.cancel()).catch(() => {});
      reject(new Error("tpay_certificate_fetch_timeout"));
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
  aborted.catch(() => {});
  try {
    const chunks: Uint8Array[] = [];
    let totalBytes = 0;
    for (;;) {
      const chunk = await Promise.race([reader.read(), aborted]);
      if (signal.aborted) {
        await Promise.resolve(reader.cancel()).catch(() => {});
        throw new Error("tpay_certificate_fetch_timeout");
      }
      if (chunk.done) break;
      if (!chunk.value) continue;
      totalBytes += chunk.value.byteLength;
      if (totalBytes > maxBytes) {
        await Promise.resolve(reader.cancel()).catch(() => {});
        throw new Error("tpay_certificate_too_large");
      }
      chunks.push(chunk.value);
    }
    return Buffer.concat(chunks, totalBytes).toString("utf8");
  } finally {
    if (onAbort) signal.removeEventListener("abort", onAbort);
    try {
      reader.releaseLock();
    } catch {
      // stream already cancelled or locked
    }
  }
}

/** Standalone webhook verify/normalize boundary; requires no execution credentials and performs no I/O on construction. */
export function createTpayWebhookVerifyPort(config: TpayWebhookVerifyPortConfig): PaymentVerifyNormalizePort {
  if (!config || typeof config.allowedCertificateUrlPrefix !== "string") throw new Error("Required certificate configuration missing");
  const prefix = new URL(config.allowedCertificateUrlPrefix);
  if (prefix.protocol !== "https:" || prefix.username || prefix.password || prefix.search || prefix.hash
    || !config.allowedCertificateUrlPrefix.endsWith("/")) throw new Error("Invalid certificate URL prefix");
  if (config.resolveCertificate !== undefined && typeof config.resolveCertificate !== "function") {
    throw new Error("Required certificate configuration missing");
  }
  const resolveCertificate = config.resolveCertificate ?? fetchTpayCertificate;
  let staticRoot: { pem: string; cert: X509Certificate } | null = null;
  let loadRootPem: (() => Promise<string>) | null = null;
  if (typeof config.rootCertificatePem === "string" && config.rootCertificatePem.length > 0) {
    staticRoot = { pem: config.rootCertificatePem, cert: parseX509Certificate(config.rootCertificatePem) };
  } else if (typeof config.rootCertificatePem === "function") {
    const loader = config.rootCertificatePem;
    loadRootPem = async () => loader();
  } else if (typeof config.rootCertificateUrl === "string" && config.rootCertificateUrl.length > 0) {
    const rootUrl = new URL(config.rootCertificateUrl);
    if (rootUrl.protocol !== "https:" || rootUrl.username || rootUrl.password || rootUrl.search || rootUrl.hash) {
      throw new Error("Invalid certificate URL prefix");
    }
    const href = rootUrl.href;
    loadRootPem = () => resolveCertificate(href);
  } else {
    throw new Error("Required certificate configuration missing");
  }
  const maxAge = config.maxNotificationAgeSeconds ?? 7 * 24 * 60 * 60;
  const maxClockSkew = config.maxClockSkewSeconds ?? 300;
  const aliasPrefix = config.aliasPrefix ?? "openlup_";
  const dialect = config.eventIdentityDialect ?? "qualified";
  if (!Number.isFinite(maxAge) || maxAge < 0 || !Number.isFinite(maxClockSkew) || maxClockSkew < 0
    || (config.requireVerifiedTestMode && config.mode !== "test")
    || (config.resolveRefundTruth !== undefined && typeof config.resolveRefundTruth !== "function")
    || (config.mode !== undefined && !["test", "live"].includes(config.mode))
    || (dialect !== "qualified" && dialect !== "legacy")
    || (config.expectedMerchantId !== undefined
      && (typeof config.expectedMerchantId !== "string" || config.expectedMerchantId.trim().length === 0))
    || (config.securityCode !== undefined
      && (typeof config.securityCode !== "string" || config.securityCode.trim().length === 0))
    || typeof aliasPrefix !== "string" || aliasPrefix.trim().length === 0) {
    throw new Error("Invalid payment configuration");
  }
  const now = config.clock ?? (() => Date.now() / 1000);
  const supportedCurrencies = tpayPaymentCapabilities.supportedCurrencies;
  return {
    async verifyAndNormalize(input) {
      const header = Object.entries(input.headers).find(([key]) => key.toLowerCase() === "x-jws-signature")?.[1];
      if (typeof header !== "string" || !header) return refusal("signature");
      const rawBody = Buffer.from(input.rawBody).toString("utf8");
      if (!Buffer.from(rawBody).equals(Buffer.from(input.rawBody))) return refusal("malformed");
      try {
        const current = now() * 1000;
        const rootPem = staticRoot ? staticRoot.pem : await loadRootPem!();
        const rootCert = staticRoot ? staticRoot.cert : parseX509Certificate(rootPem);
        if (!validAt(rootCert, current)) return refusal("signature");
        const verified = await verifyTpayJwsSignature({
          rawBody,
          signatureHeader: header,
          rootCertificatePem: rootPem,
          allowedX5uPrefix: config.allowedCertificateUrlPrefix,
          resolveCertificate: async url => {
            const pem = await resolveCertificate(url);
            if (!validAt(parseX509Certificate(pem), current)) throw new Error("Certificate outside validity window");
            return pem;
          },
        });
        if (!verified) return refusal("signature");
      } catch { return refusal("signature"); }
      try {
        // Only a signed protected-header issued-at assertion supplies notification time.
        const protectedHeader = JSON.parse(Buffer.from(header.split(".")[0]!, "base64url").toString("utf8")) as { iat?: unknown };
        const asserted = protectedHeader.iat;
        if (asserted !== undefined && (typeof asserted !== "number" || !Number.isFinite(asserted)
          || !Number.isFinite(new Date(asserted * 1000).getTime()))) return refusal("malformed");
        const occurred = typeof asserted === "number" ? new Date(asserted * 1000).toISOString() : null;
        if (occurred !== null) {
          const received = Date.parse(input.receivedAt) / 1000;
          if (!Number.isFinite(received)) return refusal("malformed");
          if (received - (asserted as number) > maxAge || (asserted as number) - received > maxClockSkew) return refusal("stale");
        }
        return await mapVerifiedTpayEvent(rawBody, occurred, config.mode, supportedCurrencies, aliasPrefix, dialect, {
          requireVerifiedTestMode: config.requireVerifiedTestMode,
          resolveRefundTruth: config.resolveRefundTruth,
          expectedMerchantId: config.expectedMerchantId,
          securityCode: config.securityCode,
        });
      } catch (error) {
        if (error instanceof Error && (
          error.message === "tpay_webhook_merchant_mismatch"
          || error.message === "tpay_webhook_md5sum_mismatch"
        )) {
          return refusal("signature");
        }
        if (error instanceof Error && error.message === "tpay_webhook_ambiguous_transaction") {
          return Object.assign(refusal("malformed"), { code: error.message });
        }
        return refusal(error instanceof Error && error.message === "tpay_webhook_unsupported_status"
          ? "unsupported-event" : "malformed");
      }
    },
  };
}

/** Construction explicitly selects this adapter; the host owns account activation and I/O policy. */
export function createTpayPaymentAdapter(config: TpayPaymentAdapterConfig): PaymentAdapter {
  const capabilities = tpayPaymentCapabilities;
  const notification = config.notification;
  if (!notification?.rootCertificatePem || typeof notification.resolveCertificate !== "function") throw new Error("Required certificate configuration missing");
  const verifyPort = createTpayWebhookVerifyPort({
    rootCertificatePem: notification.rootCertificatePem,
    allowedCertificateUrlPrefix: notification.allowedCertificateUrlPrefix,
    resolveCertificate: notification.resolveCertificate,
    maxNotificationAgeSeconds: notification.maxNotificationAgeSeconds,
    maxClockSkewSeconds: notification.maxClockSkewSeconds,
    requireVerifiedTestMode: notification.requireVerifiedTestMode,
    resolveRefundTruth: notification.resolveRefundTruth,
    expectedMerchantId: notification.expectedMerchantId,
    securityCode: notification.securityCode,
    mode: config.mode,
    aliasPrefix: config.aliasPrefix,
    clock: config.clock,
  });
  if (!["test", "live"].includes(config.mode)
    || typeof config.http.fetchImpl !== "function" || !config.http.clientId || !config.http.clientSecret
    || typeof config.modelOActivationEnabled !== "boolean") throw new Error("Invalid payment configuration");
  for (const url of [config.http.baseUrl, ...Object.values(config.urls)]) {
    const parsed = new URL(url);
    if (parsed.protocol !== "https:" || parsed.username || parsed.password) throw new Error("Invalid payment URL");
  }
  const now = config.clock ?? (() => Date.now() / 1000);
  const client = createTpayHttpClient({ ...config.http, now: () => now() * 1000 });
  const execution = createTpayPaymentExecutionAdapter({ client, ...config.urls,
    modelOActivationEnabled: config.modelOActivationEnabled, aliasPrefix: config.aliasPrefix });
  const reconciliation = createTpayPaymentReconciliationProvider(client, {
    requireExplicitZeroPaidOnFailure: config.requireExplicitZeroPaidOnFailure,
  });
  const validateHostInput = (input: Parameters<PaymentAttemptPort["execute"]>[0]): void => {
    if (input.mode !== config.mode || !["initial", "recovery", "renewal-unattended"].includes(input.purpose)
      || !capabilities.supportedCurrencies.includes(input.money.currency)) throw new Error("Unsupported payment input");
  };
  const donorInput = (input: Parameters<PaymentAttemptPort["execute"]>[0]): PaymentExecutionInput => {
    if (!input.attemptRef || !input.intentRef || !input.fingerprint || !input.providerIdempotencyKey
      || !Number.isSafeInteger(input.money.amountMinor) || input.money.amountMinor <= 0
      || !input.payer?.email || (input.payer.name !== undefined && typeof input.payer.name !== "string")) {
      throw new Error("Invalid payment input");
    }
    const renewal = input.purpose === "renewal-unattended";
    const family = input.methodSelection?.family;
    if (renewal ? !input.storedMethod?.reference || input.storedMethod.mandate.recurringModel !== "O"
      || input.customerAuthorization !== undefined
      : family !== "bank-redirect" && family !== "one-time-code") throw new Error("Unsupported payment flow");
    if (!renewal && (family === "bank-redirect" ? !input.methodSelection?.channelRef || input.customerAuthorization !== undefined
      : !input.customerAuthorization)) throw new Error("Required payment context missing");
    return {
      idempotencyKey: input.attemptRef, providerIdempotencyKey: input.providerIdempotencyKey,
      providerRequestFingerprint: input.fingerprint, paymentIntentId: input.intentRef, orderRef: input.intentRef,
      amountMinor: input.money.amountMinor, currency: input.money.currency,
      mode: renewal ? "subscription_cycle" : "one_time",
      payer: { email: input.payer.email, name: input.payer.name?.trim() ? input.payer.name : "Customer" },
      ...(renewal ? { providerFlow: "recurring_charge", paymentMethodRef: input.storedMethod!.reference,
        paymentMethodAliasType: "PAYID", paymentMethodRecurringModel: "O" } : {
        transientProviderInput: family === "bank-redirect"
          ? { provider: tpayPaymentProviderProfile.provider, flow: "pbl_one_time", channelId: input.methodSelection!.channelRef }
          : { provider: tpayPaymentProviderProfile.provider, flow: "blik_one_time", blikToken: input.customerAuthorization },
      }),
    };
  };
  const validateInput = (input: Parameters<PaymentAttemptPort["execute"]>[0]): void => {
    validateHostInput(input);
    execution.validateInput?.(donorInput(input));
  };
  return {
    capabilities,
    attemptPort: {
      validateInput,
      async execute(input: Parameters<PaymentAttemptPort["execute"]>[0]): Promise<PaymentExecutionEnvelope> {
        validateHostInput(input);
        let prepared: PaymentExecutionInput;
        try { prepared = donorInput(input); execution.validateInput?.(prepared); }
        catch {
          const reason: PaymentRefusalEnvelope = { code: "fix_and_retry_customer_action", hints: ["dataInvalid"] };
          return { outcome: { kind: "decline", refusal: reason },
            dispatch: { kind: "notDispatched", evidence: { exact: true, phase: "before-dispatch", reason } }, diagnostics: {} };
        }
        let result: PaymentExecutionResult;
        try { result = await execution.execute(prepared); }
        catch (error) {
          if (!(error instanceof ProviderAttemptPreDispatchError)) throw error;
          // A proven document refusal needs corrected data; other trusted no-charge failures can retry.
          const hints: PaymentRefusalEnvelope["hints"] = error.phase === "response_decode"
            && error.code === tpayPaymentProviderProfile.trusted_refusal_code && error.dispatchState === "refused" ? ["dataInvalid"] : ["transient"];
          const reason: PaymentRefusalEnvelope = { code: classifyPaymentFailure({ neutralReasonHints: hints }).failureClass, hints };
          return { outcome: { kind: "decline", refusal: reason },
            dispatch: { kind: "notDispatched", evidence: { exact: true, phase: "before-dispatch", reason } }, diagnostics: {} };
        }
        // Only these neutral facts and redacted persistence summaries cross the boundary;
        // transient payer details, authorization codes and raw provider prose stay local.
        return {
          outcome: result.providerDecline ? { kind: "decline", refusal: neutralDecline(result.providerDecline) }
            : { kind: "attempt", status: result.attemptStatus },
          // API transaction ID is required for readback; notification titles remain distinct.
          dispatch: result.providerSessionId ? { kind: "dispatched", providerPaymentRef: result.providerSessionId } : { kind: "unknown" },
          ...(result.nextActionKind === "redirect" && result.redirectUrl
            ? { handoff: { kind: "redirect" as const, url: result.redirectUrl } } : {}),
          diagnostics: { webhookExpected: result.webhookExpected === true, recoveryRequired: result.recoveryRequired === true },
          persistence: {
            providerSessionId: result.providerSessionId ?? null,
            nextActionKind: result.nextActionKind ?? null,
            requestPayload: stripUndefined(result.requestPayload),
            responsePayload: stripUndefined(result.responsePayload),
            customerProviderRef: null,
            paymentMethodRef: result.paymentMethodRef ?? null,
            ...(result.providerDecline ? { declineReason: result.providerDecline.code } : {}),
          },
        };
      },
    },
    verifyPort,
    readbackPort: {
      async readPayment(input) {
        const base = { identity: input.identity, expectedMoney: input.expectedMoney, purpose: input.purpose };
        if (input.identity.provider !== tpayPaymentProviderProfile.provider || !input.identity.providerPaymentRef) return { ...base, kind: "unsupported" };
        try {
          const reading = await reconciliation.readRecoveryPayment({
            providerPaymentId: input.identity.providerPaymentRef, purpose: input.purpose, attempt: input.expectedMoney,
          });
          const observed = reading.status;
          if (!reading.identityMatches) return unknownReadback(base, input.includeDiagnostic && "identity_mismatch");
          if (!reading.configuredMoneyMatches) return unknownReadback(base, input.includeDiagnostic && "money_mismatch");
          if (reading.manualReviewRequired) return unknownReadback(base, input.includeDiagnostic && "capture_review");
          if (!Number.isSafeInteger(input.expectedMoney.amountMinor) || input.expectedMoney.amountMinor <= 0
            || observed.status === "unknown") return unknownReadback(base);
          // The shared reader quarantines paid refusals and reports configured money for unpaid ones.
          if ((observed.status === "succeeded" || observed.status === "failed")
            && (observed.amountMinor !== input.expectedMoney.amountMinor
            || observed.currency !== input.expectedMoney.currency.toUpperCase())) return unknownReadback(base, input.includeDiagnostic && "money_mismatch");
          const adviceCode = observed.rawPayload?.adviceCode;
          return { ...base, kind: observed.status,
            ...(observed.status === "failed" && typeof adviceCode === "string" && isPaymentRetryAdviceCode(adviceCode)
              ? { refusal: neutralDecline({ code: "provider_declined", mandateUnsupported: false, adviceCode }) } : {}),
            observedMoney: { amountMinor: input.expectedMoney.amountMinor,
            currency: input.expectedMoney.currency.toUpperCase() },
            providerOccurredAt: observed.occurredAt,
            ...(observed.capturedAmountBasis ? { capturedAmountBasis: observed.capturedAmountBasis } : {}) };
        } catch { return unknownReadback(base); }
      },
    },
  };
}

function neutralDecline(decline: NonNullable<PaymentExecutionResult["providerDecline"]>): PaymentRefusalEnvelope {
  const hints = [...(decline.neutralReasonHints ?? [])];
  if (decline.mandateUnsupported && !hints.includes("mandateUnsupported")) hints.push("mandateUnsupported");
  return { code: classifyPaymentFailure({ adviceCode: decline.adviceCode, neutralReasonHints: hints }).failureClass, hints,
    ...(decline.adviceCode && isPaymentRetryAdviceCode(decline.adviceCode) ? { adviceCode: decline.adviceCode } : {}) };
}

function validAt(certificate: X509Certificate, instant: number): boolean {
  return Number.isFinite(instant) && Date.parse(certificate.validFrom) <= instant && instant <= Date.parse(certificate.validTo);
}

function unknownReadback(base: Pick<PaymentReadbackEnvelope, "identity" | "expectedMoney" | "purpose">,
  diagnostic?: PaymentReadbackDiagnostic): PaymentReadbackEnvelope {
  return { ...base, kind: "unknown", reason: "indeterminate", ...(diagnostic ? { diagnostic } : {}) };
}

/** All donor outcomes outside the current neutral union are refused here. */
function mapTpayOutcome(event: string): VerifiedPaymentEvidence["outcome"] | null {
  switch (event) {
    case "payment.succeeded": return "succeeded";
    case "payment.failed": return "failed";
    case "payment.requires_action": return "pending";
    case "payment.refunded": return "refunded";
    default: return null;
  }
}
async function mapVerifiedTpayEvent(
  rawBody: string,
  occurred: string | null,
  mode: "live" | "test" | undefined,
  supportedCurrencies: readonly string[],
  aliasPrefix: string,
  dialect: "qualified" | "legacy",
  verificationOptions: Pick<TpayWebhookVerifyPortConfig,
    "expectedMerchantId" | "securityCode" | "requireVerifiedTestMode" | "resolveRefundTruth">,
): Promise<Verification> {
  const webhook = normalizeTpayWebhook(rawBody, {
    aliasPrefix,
    expectedMerchantId: verificationOptions?.expectedMerchantId,
    securityCode: verificationOptions?.securityCode,
  });
  const event = webhook.event;
  const payload = event.raw_payload;
  if (verificationOptions.requireVerifiedTestMode && payload.testMode !== "1") return refusal("unsupported-event");
  if (mode !== undefined && payload.testMode !== null && payload.testMode !== undefined
    && payload.testMode !== (mode === "test" ? "1" : "0")) return refusal("unsupported-event");
  const identity = { provider: tpayPaymentProviderProfile.provider, providerOccurredAt: occurred };
  let evidence: Omit<VerifiedPaymentEvidence, "fingerprint"> | Omit<VerifiedMethodEvidence, "fingerprint">;
  if (payload.eventKind === "blik_alias") {
    const kinds: Record<string, VerifiedMethodEvidence["outcome"]> = {
      method_registered: "registered", method_updated: "updated", method_revoked: "revoked", method_expired: "expired",
    };
    const outcome = kinds[webhook.methodLifecycleKind ?? ""];
    if (!outcome) return refusal("unsupported-event");
    const lifecycle = occurred !== null ? toNormalizedProviderTpayWebhook(webhook, occurred).methodLifecycle : null;
    const providerEventId = dialect === "legacy" ? event.provider_event_id : `${event.provider_event_id}:${outcome}`;
    evidence = { ...identity, kind: "method", outcome, providerEventId,
      methodRef: event.payment_provider_id, setupRef: null, intentRef: event.payment_intent_id ?? null,
      ...(lifecycle ? { methodLifecycle: lifecycle } : {}) };
  } else {
    const outcome = mapTpayOutcome(event.event_type);
    if (!outcome) return refusal("unsupported-event");
    const amount = event.amount_minor;
    const reportedCurrency = payload.currency;
    if (reportedCurrency == null && supportedCurrencies.length !== 1) return refusal("malformed");
    // Currency binds to the adapter's declared single supported currency because
    // attempts in any other currency are refused before dispatch; this is not a silent default.
    const currency = reportedCurrency ?? supportedCurrencies[0];
    const money = Number.isSafeInteger(amount) && amount! > 0 && typeof currency === "string" && /^[A-Za-z]{3}$/u.test(currency)
      ? { amountMinor: amount!, currency: currency.toUpperCase() } : null;
    const originalAmount = typeof payload.transactionAmount === "string"
      ? Math.round(Number(payload.transactionAmount.replace(",", ".")) * 100)
      : (dialect === "legacy" && payload.transactionAmount == null && money ? money.amountMinor : NaN);
    if (outcome === "refunded" && (!money || !Number.isSafeInteger(originalAmount) || originalAmount <= 0)) return refusal("malformed");
    let providerEventId = dialect === "legacy" ? event.provider_event_id : `${event.payment_provider_id}:${outcome}`;
    let refund: PaymentRefundObservation | undefined;
    if (outcome === "refunded" && money) {
      const originalPaymentMoney = { amountMinor: originalAmount, currency: money.currency };
      const resolve = verificationOptions.resolveRefundTruth;
      if (resolve) {
        if (typeof payload.transactionAmount !== "string" || !/^\d+(?:[.,]\d{1,2})?$/u.test(payload.transactionAmount)
          || money.amountMinor > originalAmount || !supportedCurrencies.includes(money.currency)) return refusal("malformed");
        const truth = await resolve({
          providerPaymentRef: event.payment_provider_id, originalPaymentMoney: { ...originalPaymentMoney },
          notificationFingerprint: createHash("sha256").update(rawBody).digest("hex"),
        });
        if (!truth || truth.providerPaymentRef !== event.payment_provider_id
          || truth.originalPaymentMoney?.amountMinor !== originalAmount || truth.originalPaymentMoney.currency !== money.currency
          || typeof truth.operationId !== "string" || !truth.operationId.trim() || truth.operationId !== truth.operationId.trim()) {
          return refusal("malformed");
        }
        const { operationId } = truth;
        if (truth.kind === "full-reversal" && (truth.reason === "refund" || truth.reason === "chargeback")) {
          refund = { kind: truth.kind, reason: truth.reason, operationId, originalPaymentMoney };
        } else if (truth.kind === "event-delta" || truth.kind === "cumulative-snapshot") {
          const value = truth.refundedMoney;
          if (!Number.isSafeInteger(value?.amountMinor) || value.amountMinor <= 0 || value.amountMinor > originalAmount
            || value.currency !== money.currency) return refusal("malformed");
          refund = { kind: truth.kind, operationId, originalPaymentMoney,
            refundedMoney: { amountMinor: value.amountMinor, currency: value.currency } };
        } else return refusal("malformed");
        providerEventId += ":" + encodeURIComponent(operationId);
      } else {
        refund = { kind: "full-reversal", reason: dialect === "legacy" ? "refund" : "chargeback",
          operationId: `${event.payment_provider_id}:chargeback`, originalPaymentMoney };
      }
    }
    evidence = { ...identity, kind: "money", providerEventId,
      providerPaymentRef: event.payment_provider_id, intentRef: event.payment_intent_id ?? null, attemptRef: null, outcome,
      money: verificationOptions.resolveRefundTruth && refund ? refund.originalPaymentMoney : money,
      ...(refund ? { refund } : {}),
    };
  }
  // The old receipt fell back to the requested amount. This alternate
  // identity is restricted to reading a completed historical receipt.
  const priorPaid = payload.paidAmount || payload.transactionAmount;
  const priorAmount = typeof priorPaid === "string" ? Math.round(Number(priorPaid.replace(",", ".")) * 100) : NaN;
  const priorCurrency = payload.currency ?? supportedCurrencies[0];
  const historicalCaptureFingerprint = evidence.kind === "money" && evidence.outcome === "succeeded"
    && Number.isSafeInteger(priorAmount) && priorAmount > 0 && priorAmount !== evidence.money?.amountMinor
    && typeof priorCurrency === "string" && /^[A-Za-z]{3}$/u.test(priorCurrency)
    ? createHash("sha256").update(JSON.stringify({ ...evidence,
      money: { amountMinor: priorAmount, currency: priorCurrency.toUpperCase() } })).digest("hex")
    : undefined;
  return { ...evidence, fingerprint: createHash("sha256").update(JSON.stringify(evidence)).digest("hex"),
    ...(historicalCaptureFingerprint ? { historicalCaptureFingerprint } : {}),
    ...(evidence.kind === "money" && evidence.outcome === "succeeded" && evidence.money
      ? { capturedAmountBasis: "provider_capture_v1" as const } : {}),
    providerAuditPayload: payload,
    responseBody: webhook.responseBody,
    contentType: "text/plain; charset=utf-8" };
}

/**
 * @experimental Reference-application support surface; may change.
 * @deprecated Scheduled for removal in 2.0.0; compose via `PaymentAdapter` / `PaymentProviderRegistry` from `@openlup/platform/payments/contracts` and `createPaymentProviderRegistry` from `@openlup/platform/payments`.
 * Reference consumer: `server/adapters/tpay/tpayAdapterFactory.ts`.
 */
export { createTpayPaymentExecutionAdapter } from "./tpayPaymentExecutionAdapter.js";

/**
 * @experimental Reference-application support surface; may change.
 * @deprecated Scheduled for removal in 2.0.0; compose via `PaymentAdapter` / `PaymentProviderRegistry` from `@openlup/platform/payments/contracts` and `createPaymentProviderRegistry` from `@openlup/platform/payments`.
 * Reference consumer: `server/runtime/paymentProviderReadbackRegistry.ts`.
 */
export { createTpayPaymentReconciliationProvider } from "./tpayPaymentReconciliationProvider.js";
export type { TpayPaymentReconciliationProviderOptions } from "./tpayPaymentReconciliationProvider.js";

/**
 * @experimental Reference-application support surface; may change.
 * @deprecated Scheduled for removal in 2.0.0; compose via `PaymentAdapter` / `PaymentProviderRegistry` from `@openlup/platform/payments/contracts` and `createPaymentProviderRegistry` from `@openlup/platform/payments`.
 * Reference consumer: `server/bff/commerce/tpay-channels.ts`.
 */
export { createTpayHttpClient } from "./tpayHttpClient.js";

/**
 * @experimental Reference-application support surface; may change.
 * @deprecated Scheduled for removal in 2.0.0; compose via `PaymentAdapter` / `PaymentProviderRegistry` from `@openlup/platform/payments/contracts` and `createPaymentProviderRegistry` from `@openlup/platform/payments`.
 * Reference consumer: `server/adapters/paymentRecoveryGuidance.ts`.
 */
export { normalizeTpayFailureEvidence } from "./tpayFailureEvidence.js";

/**
 * @experimental Reference-application support surface; may change.
 * @deprecated Scheduled for removal in 2.0.0; compose via `PaymentAdapter` / `PaymentProviderRegistry` from `@openlup/platform/payments/contracts` and `createPaymentProviderRegistry` from `@openlup/platform/payments`.
 * Reference consumer: `server/adapters/supabase/payment/tpaySubscriptionActivation.ts`.
 */
export { aliasValue } from "./tpayCreateTransactionInput.js";

/**
 * @experimental Reference-application support surface; may change.
 * @deprecated Scheduled for removal in 2.0.0; compose via `PaymentAdapter` / `PaymentProviderRegistry` from `@openlup/platform/payments/contracts` and `createPaymentProviderRegistry` from `@openlup/platform/payments`.
 * Reference consumer: `server/shared/preparedProviderAttempt.ts`.
 */
export { ProviderAttemptPreDispatchError } from "./preparedProviderAttempt.js";

export { reconcileTpayMandateDecline, type TpayCancelReceipts } from "./mandateDecline.js";
