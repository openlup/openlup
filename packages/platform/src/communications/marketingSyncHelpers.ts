import type {
  ConsentPushChannel,
  ConsentPushReceipt,
  ConsentPushRequest,
  SyncReceipt,
  SyncRequest,
} from "./contracts/marketingSync.js";

/**
 * Creates a branded opaque subject reference from a validated non-email identifier.
 * Rejects empty strings, control characters, and values containing `@` so raw email
 * addresses cannot be passed as opaque subject references.
 */
export function createOpaqueSubjectReference(reference: string): SyncRequest["subjectReference"] {
  if (typeof reference !== "string") {
    throw new RangeError("Opaque subject reference must be a non-empty string.");
  }
  const trimmed = reference.trim();
  if (trimmed.length === 0 || trimmed.length > 512) {
    throw new RangeError("Opaque subject reference must be between 1 and 512 characters.");
  }
  if (trimmed.includes("@")) {
    throw new RangeError("Opaque subject reference must not be an email address.");
  }
  if ([...trimmed].some((char) => char.charCodeAt(0) < 32)) {
    throw new RangeError("Opaque subject reference must not contain control characters.");
  }
  return trimmed as SyncRequest["subjectReference"];
}

/**
 * Constructs a frozen `SyncReceipt` for an admitted marketing-sync mutation.
 */
export function createSyncReceipt<O extends "profile.sync" | "erasure.request">(
  request: SyncRequest<O>,
): SyncReceipt<O> {
  return Object.freeze({
    operation: request.operation,
    request: structuredClone(request),
  }) as SyncReceipt<O>;
}

/**
 * Constructs a frozen `ConsentPushReceipt` for an admitted consent-push mutation.
 */
export function createConsentPushReceipt(request: ConsentPushRequest): ConsentPushReceipt {
  return Object.freeze({
    operation: "consent.push",
    request: structuredClone(request),
  }) as ConsentPushReceipt;
}

/**
 * Resolves the effective consent-push channel, defaulting to `"email"` when omitted
 * for backward compatibility with existing email-only callers.
 */
export function resolveConsentPushChannel(request: ConsentPushRequest): ConsentPushChannel {
  return request.payload.channel ?? "email";
}
