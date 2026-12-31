import { z } from "zod";
export const CHECKOUT_CONTRACT_VERSION = "commerce.checkout.v2";
export const uuidSchema = z.guid();
const datetimeSchema = z.string().datetime({ offset: true });

export const ASYNC_CHECKOUT_STATUSES = [
  "pending_provider_action",
  "requires_action",
  "processing",
  "paid",
  "failed",
  "expired",
] as const;
export type AsyncCheckoutStatus = (typeof ASYNC_CHECKOUT_STATUSES)[number];

export const asyncCheckoutStatusSchema = z.enum(ASYNC_CHECKOUT_STATUSES);
export const subscriptionActivationStatusSchema = z.enum(["not_applicable", "waiting_for_mandate", "active", "action_required"]);

/** Validate a status read without requiring quote or checkout command schemas. */
export function createPaymentStatusSchemas<Action extends z.ZodType, IntentStatus extends z.ZodType<string>,
  AttemptStatus extends z.ZodType<string>, Display extends z.ZodType>(input: {
  clientActionSchema: Action; paymentIntentStatusSchema: IntentStatus;
  paymentAttemptStatusSchema: AttemptStatus; failureDisplaySchema: Display;
}) {
  const checkoutClientActionSchema = input.clientActionSchema;
  const paymentFailureDisplayReasonSchema = input.failureDisplaySchema;
  const paymentStatusRequestSchema = z
    .object({
      orderId: uuidSchema,
      paymentIntentId: uuidSchema,
      clientId: uuidSchema,
    })
    .strict();

  const paymentStatusResponseSchema = z
    .object({
      contractVersion: z.literal(CHECKOUT_CONTRACT_VERSION),
      orderId: uuidSchema,
      paymentIntentId: uuidSchema,
      status: asyncCheckoutStatusSchema,
      orderStatus: z.string().trim().min(1),
      payment: z
        .object({
          intentStatus: input.paymentIntentStatusSchema,
          attemptStatus: input.paymentAttemptStatusSchema.nullable(),
          paymentAttemptId: uuidSchema.nullable(),
          provider: z.string().trim().min(1).nullable(),
          providerPaymentId: z.string().trim().min(1).nullable(),
          updatedAt: datetimeSchema,
        })
        .strict(),
      /**
       * Why the payment failed, as a stable code. Travels BESIDE `status`, never
       * inside it: collapsing a reason into the status enum is what left every
       * decline indistinguishable from every other in the first place.
       */
      failureReason: z.string().trim().min(1).max(240).nullable().default(null),
      failureDisplay: paymentFailureDisplayReasonSchema.nullable().optional(),
      subscriptionActivation: z.object({ status: subscriptionActivationStatusSchema, subscriptionId: uuidSchema.nullable() }).strict(),
      nextAction: checkoutClientActionSchema.nullable(),
    })
    .strict();

  return { paymentStatusRequestSchema, paymentStatusResponseSchema };
}
