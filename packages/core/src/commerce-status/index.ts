/** @beta */
export const PAYMENT_INTENT_STATUSES = [
  "created",
  "requires_action",
  "processing",
  "succeeded",
  "failed",
  "expired",
  "cancelled",
  "refunded",
  "partially_refunded",
  "disputed",
] as const;
/** @beta */
export type PaymentIntentStatus = (typeof PAYMENT_INTENT_STATUSES)[number];

/** @beta */
export const PAYMENT_ATTEMPT_STATUSES = [
  "created",
  "blocked_preflight",
  "sent_to_provider",
  "requires_action",
  "processing",
  "succeeded",
  "failed",
  "cancelled",
  "expired",
] as const;
/** @beta */
export type PaymentAttemptStatus = (typeof PAYMENT_ATTEMPT_STATUSES)[number];

/**
 * What a payer can be TOLD about a refused or impossible charge.
 *
 * Coarser than the payment failure classes on purpose: a payer acts on
 * remedies and there are fewer remedies than classes. Every class whose real
 * content is "we do not know why" collapses into `unknown`, which exists so a
 * caller can say nothing rather than guess — a surface rendering `unknown` must
 * render exactly what it rendered before consulting this vocabulary.
 *
 * `method_missing` is the one cause no class produces: it belongs to the
 * pre-renewal rails, which read a stored method that does not exist rather than a
 * refusal that happened. It lives here so both kinds of surface quote one
 * vocabulary instead of two.
 */
/** @beta */
export const PAYMENT_FAILURE_CUSTOMER_CAUSES = [
  /** Authentication is owed. The instrument may be fine, nobody was present. */
  "needs_confirmation",
  /** Stored consent cannot back an unattended charge, whatever the instrument. */
  "method_cannot_recur",
  /** The instrument is finished; another attempt on it cannot succeed. */
  "method_dead",
  /** Stored details rejected as wrong, not refused as unaffordable. */
  "method_data_invalid",
  /** No usable stored method. Pre-renewal state only, never a refusal. */
  "method_missing",
  /** Nothing may be claimed. Surfaces must add no sentence at all. */
  "unknown",
] as const;
/** @beta */
export type PaymentFailureCustomerCause = (typeof PAYMENT_FAILURE_CUSTOMER_CAUSES)[number];

/** @beta */
export const SUBSCRIPTION_STATUSES = ["active", "paused", "cancelled", "completed"] as const;
/** @beta */
export type SubscriptionStatus = (typeof SUBSCRIPTION_STATUSES)[number];

// Full set of `subscriptions.status` values persisted in the DB (see the
// `subscriptions.status` CHECK constraint). This is a SUPERSET of the
// engine-managed lifecycle states above: it also includes the activation-flow
// states (`pending_activation`, `activation_failed`) that the recurring engine
// never transitions between. Read/display contracts that echo a stored row MUST
// accept all of these. The engine transition logic stays scoped to
// SUBSCRIPTION_STATUSES.
/** @beta */
export const SUBSCRIPTION_RECORD_STATUSES = [
  "pending_activation",
  "active",
  "paused",
  "cancelled",
  "completed",
  "activation_failed",
] as const;
/** @beta */
export type SubscriptionRecordStatus = (typeof SUBSCRIPTION_RECORD_STATUSES)[number];

/** @beta */
export const SUBSCRIPTION_CYCLE_STATUSES = [
  "planned",
  "payment_pending",
  "paid",
  "payment_failed",
  "retry_scheduled",
  "skipped",
  "cancelled",
] as const;
/** @beta */
export type SubscriptionCycleStatus = (typeof SUBSCRIPTION_CYCLE_STATUSES)[number];

/** All customer steps, including exceptions and cancellations. */
export const CUSTOMER_FULFILLMENT_STEPS = ["paid", "accepted", "packing", "transit", "delivered", "exception", "cancelled"] as const;
export type CustomerFulfillmentStep = (typeof CUSTOMER_FULFILLMENT_STEPS)[number];
