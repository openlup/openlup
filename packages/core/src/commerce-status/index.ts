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
