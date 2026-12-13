// settings-candidate: excluded (statutory US ROSCA/CA ARL fixed governance allowlist; not an operator-tunable runtime setting)
export const GOVERNED_US_CADENCE_DAYS = Object.freeze([28, 30, 56, 60] as const);

export const MAX_SUBSCRIPTION_DISCLOSURE_BYTES = 65_536;

export type GovernedPricingMode = "gross_fixed" | "net_fixed";

export type GovernedSubscriptionPolicyErrorCode =
  | "subscription_cadence_not_permitted"
  | "subscription_intro_or_trial_unsupported"
  | "subscription_disclosure_required"
  | "subscription_disclosure_too_large"
  | "subscription_disclosure_mismatch"
  | "subscription_active_reprice_forbidden";

export class GovernedSubscriptionPolicyError extends Error {
  readonly code: GovernedSubscriptionPolicyErrorCode;

  constructor(code: GovernedSubscriptionPolicyErrorCode, message?: string) {
    super(message ?? code);
    this.name = "GovernedSubscriptionPolicyError";
    this.code = code;
  }
}

export interface GovernedSubscriptionOfferInput {
  pricingMode: GovernedPricingMode;
  cadenceDays: number;
  hasTrial?: boolean;
  hasIntroOffer?: boolean;
  hasAcquisitionTerms?: boolean;
  delivery2DiscountBps?: number;
}

/**
 * Enforces governed US subscription offer invariants (O-19/D07):
 * - Allowed cadences strictly `{28, 30, 56, 60}` days.
 * - Rejects trial or introductory promotional price overrides on acquisition.
 */
export function assertGovernedSubscriptionOffer(input: GovernedSubscriptionOfferInput): void {
  if (input.pricingMode !== "net_fixed") return;
  if (!Number.isSafeInteger(input.cadenceDays)
    || !(GOVERNED_US_CADENCE_DAYS as readonly number[]).includes(input.cadenceDays)) {
    throw new GovernedSubscriptionPolicyError(
      "subscription_cadence_not_permitted",
      "Governed US subscriptions require a cadence of 28, 30, 56, or 60 days.",
    );
  }
  if (input.hasTrial === true
    || input.hasIntroOffer === true
    || input.hasAcquisitionTerms === true
    || (typeof input.delivery2DiscountBps === "number" && input.delivery2DiscountBps > 0)) {
    throw new GovernedSubscriptionPolicyError(
      "subscription_intro_or_trial_unsupported",
      "Trial and introductory promotional price overrides are not supported for governed US subscriptions.",
    );
  }
}

export interface ValidatedSubscriptionDisclosure {
  readonly disclosureVersion: string;
  readonly renderedDisclosure: string;
  readonly byteLength: number;
}

const utf8Encoder = new TextEncoder();

/**
 * Validates inline recurring-billing disclosure evidence before subscription checkout creation.
 * Enforces non-empty version (`1..128` chars) and rendered disclosure UTF-8 byte length `1..65536`.
 */
export function assertSubscriptionDisclosure(input: {
  disclosureVersion: unknown;
  renderedDisclosure: unknown;
  expectedVersion?: string | undefined;
  expectedDisclosure?: string | undefined;
  allowedDisclosures?: readonly string[] | undefined;
}): ValidatedSubscriptionDisclosure {
  if (typeof input.disclosureVersion !== "string") {
    throw new GovernedSubscriptionPolicyError("subscription_disclosure_required");
  }
  const disclosureVersion = input.disclosureVersion.trim();
  if (disclosureVersion.length < 1 || disclosureVersion.length > 128) {
    throw new GovernedSubscriptionPolicyError("subscription_disclosure_required");
  }
  if (typeof input.renderedDisclosure !== "string" || input.renderedDisclosure.trim().length === 0) {
    throw new GovernedSubscriptionPolicyError("subscription_disclosure_required");
  }
  const byteLength = utf8Encoder.encode(input.renderedDisclosure).byteLength;
  if (byteLength < 1) {
    throw new GovernedSubscriptionPolicyError("subscription_disclosure_required");
  }
  if (byteLength > MAX_SUBSCRIPTION_DISCLOSURE_BYTES) {
    throw new GovernedSubscriptionPolicyError("subscription_disclosure_too_large");
  }
  if (input.expectedVersion !== undefined && disclosureVersion !== input.expectedVersion) {
    throw new GovernedSubscriptionPolicyError("subscription_disclosure_mismatch");
  }
  if (input.expectedDisclosure !== undefined && input.renderedDisclosure !== input.expectedDisclosure) {
    throw new GovernedSubscriptionPolicyError("subscription_disclosure_mismatch");
  }
  if (input.allowedDisclosures !== undefined && !input.allowedDisclosures.includes(input.renderedDisclosure)) {
    throw new GovernedSubscriptionPolicyError("subscription_disclosure_mismatch");
  }
  return { disclosureVersion, renderedDisclosure: input.renderedDisclosure, byteLength };
}

/**
 * Rejects non-customer or unaccepted repricing of an active governed `net_fixed` subscription.
 * Catalogue repricing applies only to new orders and new subscriptions.
 */
export function assertActiveSubscriptionRepriceAllowed(input: {
  pricingMode?: GovernedPricingMode;
  actorKind: "customer" | "operator" | "system";
  hasFreshCustomerAcceptance?: boolean;
}): void {
  if (input.pricingMode !== "net_fixed") return;
  if (input.actorKind !== "customer" || input.hasFreshCustomerAcceptance !== true) {
    throw new GovernedSubscriptionPolicyError(
      "subscription_active_reprice_forbidden",
      "Active governed subscriptions cannot be repriced without a customer-initiated edit and fresh acceptance.",
    );
  }
}
