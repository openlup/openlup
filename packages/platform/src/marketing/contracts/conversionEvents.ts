/**
 * Vendor-neutral server-side conversion event contracts.
 * Browser-shareable types only; no Node built-ins or runtime validation imports.
 */

export type ConversionEventName =
  | "purchase"
  | "begin_checkout"
  | "add_to_cart"
  | "view_item"
  | "lead"
  | "subscribe"
  | "refund"
  | "custom";

export type ConversionEventActionSource =
  | "website"
  | "server"
  | "app"
  | "system_generated";

export interface ConversionConsentState {
  readonly marketingAnalytics: boolean;
  readonly adUserData?: boolean;
  readonly adPersonalization?: boolean;
}

export type ConversionConsentDecision =
  | {
      readonly allowed: true;
      readonly adUserData: boolean;
      readonly adPersonalization: boolean;
    }
  | {
      readonly allowed: false;
      readonly reason: "marketing_analytics_not_granted";
    };

export interface ConversionUserIdentifiers {
  readonly email?: string;
  readonly phone?: string;
  readonly firstName?: string;
  readonly lastName?: string;
  readonly postalCode?: string;
  readonly countryCode?: string;
  readonly externalId?: string;
  readonly clientIpAddress?: string;
  readonly clientUserAgent?: string;
}

/**
 * Deterministic SHA-256 hex digests for personal identifiers.
 * Raw email, phone, name, and postal code values are intentionally absent.
 */
export interface NormalizedHashedIdentifiers {
  readonly emailSha256?: string;
  readonly phoneSha256?: string;
  readonly firstNameSha256?: string;
  readonly lastNameSha256?: string;
  readonly postalCodeSha256?: string;
  readonly countryCode?: string;
  readonly externalId?: string;
  readonly clientIpAddress?: string;
  readonly clientUserAgent?: string;
}

export interface ConversionEventLineItem {
  readonly itemId: string;
  readonly itemName?: string;
  readonly itemVariant?: string;
  readonly quantity: number;
  readonly unitPriceMinor?: number;
}

export interface ConversionEventPayload {
  /** Correlates 1:1 with browser data-layer deduplication IDs. */
  readonly eventId: string;
  readonly eventName: ConversionEventName;
  readonly customEventName?: string;
  readonly eventTimeIso: string;
  readonly actionSource: ConversionEventActionSource;
  readonly currency?: string;
  readonly valueMinor?: number;
  readonly orderId?: string;
  readonly subscriptionId?: string;
  readonly items?: readonly ConversionEventLineItem[];
  readonly user?: ConversionUserIdentifiers;
  readonly consent: ConversionConsentState;
  readonly customData?: Readonly<Record<string, string | number | boolean>>;
}

export type ConversionEventRefusalReason =
  | "invalid_payload"
  | "unsupported_event"
  | "authentication_failed"
  | "rate_limited"
  | "provider_unavailable"
  | "timeout";

export type ConversionEventResult =
  | {
      readonly status: "sent";
      readonly eventId: string;
      readonly providerKind: string;
      readonly providerEventId?: string;
    }
  | {
      readonly status: "deduplicated";
      readonly eventId: string;
      readonly providerKind: string;
      readonly providerEventId?: string;
    }
  | {
      readonly status: "skipped_no_consent";
      readonly eventId: string;
      readonly providerKind: string;
      readonly reason: "marketing_analytics_not_granted";
    }
  | {
      readonly status: "refused";
      readonly eventId: string;
      readonly providerKind: string;
      readonly reason: ConversionEventRefusalReason;
      readonly retryable: boolean;
      readonly retryAfterSeconds?: number;
      readonly message?: string;
    };

export interface ConversionEventBatchResult {
  readonly providerKind: string;
  readonly results: readonly ConversionEventResult[];
  readonly sentCount: number;
  readonly deduplicatedCount: number;
  readonly skippedCount: number;
  readonly refusedCount: number;
}

export interface ConversionEventCapabilities {
  readonly providerKind: string;
  readonly supportedEvents: readonly ConversionEventName[];
  readonly supportsBatch: boolean;
  readonly maxBatchSize: number;
  readonly supportsDeduplication: boolean;
  readonly requiresHashedIdentifiers: boolean;
}

export type ConversionPayloadValidationResult =
  | { readonly valid: true }
  | { readonly valid: false; readonly reason: string };

export interface ConversionEventPort {
  readonly capabilities: ConversionEventCapabilities;
  sendEvent(payload: ConversionEventPayload): Promise<ConversionEventResult>;
  sendBatch?(payloads: readonly ConversionEventPayload[]): Promise<ConversionEventBatchResult>;
}
