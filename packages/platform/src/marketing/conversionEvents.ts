import { z } from "./validation.js";
import type {
  ConversionConsentDecision,
  ConversionConsentState,
  ConversionEventActionSource,
  ConversionEventBatchResult,
  ConversionEventCapabilities,
  ConversionEventName,
  ConversionEventPayload,
  ConversionEventRefusalReason,
  ConversionEventResult,
  ConversionPayloadValidationResult,
} from "./contracts/conversionEvents.js";

export const CONVERSION_EVENT_CONTRACT_VERSION = "1.0" as const;

export const CONVERSION_EVENT_NAMES: readonly ConversionEventName[] = [
  "purchase",
  "begin_checkout",
  "add_to_cart",
  "view_item",
  "lead",
  "subscribe",
  "refund",
  "custom",
] as const;

const CONVERSION_ACTION_SOURCES: readonly ConversionEventActionSource[] = [
  "website",
  "server",
  "app",
  "system_generated",
] as const;

const CONVERSION_REFUSAL_REASONS: readonly ConversionEventRefusalReason[] = [
  "invalid_payload",
  "unsupported_event",
  "authentication_failed",
  "rate_limited",
  "provider_unavailable",
  "timeout",
] as const;

const ISO_DATETIME_WITH_OFFSET = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;
const ISO_CURRENCY_CODE = /^[A-Z]{3}$/;

export function evaluateConversionConsent(
  consent: ConversionConsentState | null | undefined,
): ConversionConsentDecision {
  if (!consent || consent.marketingAnalytics !== true) {
    return { allowed: false, reason: "marketing_analytics_not_granted" };
  }
  return {
    allowed: true,
    adUserData: consent.adUserData === true,
    adPersonalization: consent.adPersonalization === true,
  };
}

export function assertConversionConsent(
  consent: ConversionConsentState | null | undefined,
): void {
  const decision = evaluateConversionConsent(consent);
  if (!decision.allowed) {
    throw new Error(
      "CONVERSION_CONSENT_DENIED: marketingAnalytics consent must be explicitly granted before dispatching conversion events.",
    );
  }
}

export function validateConversionEventPayload(
  payload: ConversionEventPayload | null | undefined,
): ConversionPayloadValidationResult {
  if (!payload || typeof payload !== "object") {
    return { valid: false, reason: "payload must be an object" };
  }
  if (typeof payload.eventId !== "string" || payload.eventId.trim().length === 0) {
    return { valid: false, reason: "eventId must be a non-empty string" };
  }
  if (!CONVERSION_EVENT_NAMES.includes(payload.eventName)) {
    return { valid: false, reason: "eventName is not a supported conversion event name" };
  }
  if (
    payload.eventName === "custom" &&
    payload.customEventName !== undefined &&
    (typeof payload.customEventName !== "string" || payload.customEventName.trim().length === 0)
  ) {
    return { valid: false, reason: "customEventName must be a non-empty string when provided" };
  }
  if (
    typeof payload.eventTimeIso !== "string" ||
    !ISO_DATETIME_WITH_OFFSET.test(payload.eventTimeIso) ||
    !Number.isFinite(Date.parse(payload.eventTimeIso))
  ) {
    return { valid: false, reason: "eventTimeIso must be a valid ISO-8601 timestamp with timezone offset" };
  }
  if (!CONVERSION_ACTION_SOURCES.includes(payload.actionSource)) {
    return { valid: false, reason: "actionSource is not supported" };
  }
  if (payload.valueMinor !== undefined) {
    if (typeof payload.valueMinor !== "number" || !Number.isSafeInteger(payload.valueMinor) || payload.valueMinor < 0) {
      return { valid: false, reason: "valueMinor must be a non-negative safe integer" };
    }
  }
  if (payload.currency !== undefined) {
    if (typeof payload.currency !== "string" || !ISO_CURRENCY_CODE.test(payload.currency)) {
      return { valid: false, reason: "currency must be a 3-letter uppercase ISO-4217 code" };
    }
  }
  if (payload.items !== undefined) {
    if (!Array.isArray(payload.items)) {
      return { valid: false, reason: "items must be an array" };
    }
    for (const item of payload.items) {
      if (!item || typeof item !== "object") {
        return { valid: false, reason: "every line item must be an object" };
      }
      if (typeof item.itemId !== "string" || item.itemId.trim().length === 0) {
        return { valid: false, reason: "line item itemId must be a non-empty string" };
      }
      if (typeof item.quantity !== "number" || !Number.isSafeInteger(item.quantity) || item.quantity <= 0) {
        return { valid: false, reason: "line item quantity must be a positive safe integer" };
      }
      if (
        item.unitPriceMinor !== undefined &&
        (typeof item.unitPriceMinor !== "number" || !Number.isSafeInteger(item.unitPriceMinor) || item.unitPriceMinor < 0)
      ) {
        return { valid: false, reason: "line item unitPriceMinor must be a non-negative safe integer" };
      }
    }
  }
  if (!payload.consent || typeof payload.consent !== "object" || typeof payload.consent.marketingAnalytics !== "boolean") {
    return { valid: false, reason: "consent.marketingAnalytics must be a boolean" };
  }
  return { valid: true };
}

export function summarizeConversionEventBatch(
  providerKind: string,
  results: readonly ConversionEventResult[],
): ConversionEventBatchResult {
  let sentCount = 0;
  let deduplicatedCount = 0;
  let skippedCount = 0;
  let refusedCount = 0;
  for (const item of results) {
    if (item.status === "sent") sentCount += 1;
    else if (item.status === "deduplicated") deduplicatedCount += 1;
    else if (item.status === "skipped_no_consent") skippedCount += 1;
    else if (item.status === "refused") refusedCount += 1;
  }
  return {
    providerKind,
    results,
    sentCount,
    deduplicatedCount,
    skippedCount,
    refusedCount,
  };
}

export const conversionEventCapabilitiesSchema = z.strictObject({
  providerKind: z.string().trim().min(1),
  supportedEvents: z.array(z.enum(CONVERSION_EVENT_NAMES as [ConversionEventName, ...ConversionEventName[]])).min(1),
  supportsBatch: z.boolean(),
  maxBatchSize: z.number().int().positive(),
  supportsDeduplication: z.boolean(),
  requiresHashedIdentifiers: z.boolean(),
});

export const conversionEventResultSchema = z.discriminatedUnion("status", [
  z.strictObject({
    status: z.literal("sent"),
    eventId: z.string().min(1),
    providerKind: z.string().trim().min(1),
    providerEventId: z.string().min(1).optional(),
  }),
  z.strictObject({
    status: z.literal("deduplicated"),
    eventId: z.string().min(1),
    providerKind: z.string().trim().min(1),
    providerEventId: z.string().min(1).optional(),
  }),
  z.strictObject({
    status: z.literal("skipped_no_consent"),
    eventId: z.string(),
    providerKind: z.string().trim().min(1),
    reason: z.literal("marketing_analytics_not_granted"),
  }),
  z.strictObject({
    status: z.literal("refused"),
    eventId: z.string(),
    providerKind: z.string().trim().min(1),
    reason: z.enum(CONVERSION_REFUSAL_REASONS as [ConversionEventRefusalReason, ...ConversionEventRefusalReason[]]),
    retryable: z.boolean(),
    retryAfterSeconds: z.number().int().positive().max(86_400).optional(),
    message: z.string().optional(),
  }),
]);

export const conversionEventBatchResultSchema = z.strictObject({
  providerKind: z.string().trim().min(1),
  results: z.array(conversionEventResultSchema),
  sentCount: z.number().int().nonnegative(),
  deduplicatedCount: z.number().int().nonnegative(),
  skippedCount: z.number().int().nonnegative(),
  refusedCount: z.number().int().nonnegative(),
});

export function projectConversionEventStaticCapabilities(
  caps: ConversionEventCapabilities,
): ConversionEventCapabilities {
  return {
    providerKind: caps.providerKind,
    supportedEvents: [...new Set(caps.supportedEvents)].sort(),
    supportsBatch: caps.supportsBatch,
    maxBatchSize: caps.maxBatchSize,
    supportsDeduplication: caps.supportsDeduplication,
    requiresHashedIdentifiers: caps.requiresHashedIdentifiers,
  };
}
