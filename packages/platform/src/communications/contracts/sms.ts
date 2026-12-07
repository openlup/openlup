/**
 * Provider-neutral SMS transport contract and pure pre-dispatch guards.
 *
 * Designed for browser- and server-shareable contract usage without any
 * provider SDK, HTTP client, or environment dependency.
 */

export type SmsPurpose = "otp" | "dunning" | "transactional" | "marketing";

export interface SmsSendRequest {
  readonly idempotencyKey: string;
  readonly toE164: string;
  readonly fromOrMessagingServiceId?: string;
  readonly body: string;
  readonly purpose: SmsPurpose;
  readonly consentVerified?: boolean;
  readonly metadata?: Readonly<Record<string, string>>;
}

export type SmsSendRefusalReason =
  | "invalid_recipient"
  | "missing_consent"
  | "rate_limited"
  | "provider_rejected"
  | "configuration_error";

export type SmsSendResult =
  | {
      readonly ok: true;
      readonly providerMessageId: string;
      readonly status: "queued" | "sent";
    }
  | {
      readonly ok: false;
      readonly reason: SmsSendRefusalReason;
      readonly retryable: boolean;
      readonly message: string;
    };

export interface SmsTransportCapabilities {
  readonly transactional: boolean;
  readonly marketing: boolean;
  readonly otp: boolean;
  readonly dunning: boolean;
  readonly messagingServiceId: boolean;
  readonly idempotencyKey: boolean;
}

export interface SmsTransport {
  readonly providerKind: string;
  readonly capabilities: SmsTransportCapabilities;
  send(request: SmsSendRequest): Promise<SmsSendResult>;
}

const E164_PHONE_PATTERN = /^\+[1-9]\d{6,14}$/;

/**
 * Validates that a phone number conforms to strict E.164 format
 * (`+` followed by country code `[1-9]` and 6 to 14 additional digits, 7-15 digits total).
 */
export function isValidE164Phone(value: unknown): value is string {
  return typeof value === "string" && E164_PHONE_PATTERN.test(value);
}

/**
 * Pure pre-dispatch guard for SMS send requests.
 * Refuses invalid E.164 recipients and unverified marketing SMS at zero I/O.
 */
export function guardSmsSendRequest(
  request: SmsSendRequest,
): Extract<SmsSendResult, { ok: false }> | null {
  if (!isValidE164Phone(request.toE164)) {
    return {
      ok: false,
      reason: "invalid_recipient",
      retryable: false,
      message: "Recipient phone number must be a valid E.164 number.",
    };
  }
  if (request.purpose === "marketing" && request.consentVerified !== true) {
    return {
      ok: false,
      reason: "missing_consent",
      retryable: false,
      message: "Marketing SMS requires verified opt-in consent before dispatch.",
    };
  }
  return null;
}

/**
 * Wraps an `SmsTransport` so invalid E.164 numbers and unverified marketing SMS
 * are refused at zero I/O before invoking the underlying provider transport.
 */
export function withSmsSendGuards(transport: SmsTransport): SmsTransport {
  return {
    providerKind: transport.providerKind,
    capabilities: transport.capabilities,
    async send(request: SmsSendRequest): Promise<SmsSendResult> {
      const refusal = guardSmsSendRequest(request);
      if (refusal !== null) {
        return refusal;
      }
      return transport.send(request);
    },
  };
}
