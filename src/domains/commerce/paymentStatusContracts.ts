import { PAYMENT_ATTEMPT_STATUSES, PAYMENT_INTENT_STATUSES } from "@openlup/core/commerce-status";
import { createPaymentStatusSchemas } from "@openlup/platform/commerce/read-contracts";
import { z } from "../../lib/validation/zod.js";
import { BLIK_PROVIDER, EMBEDDED_CARD_LABEL, EMBEDDED_CARD_PROVIDER } from "../payment/pspIntegrationPlan.js";
import { paymentFailureDisplayReasonSchema } from "./paymentFailureDisplayContracts.js";

export const checkoutClientActionSchema = z
  .discriminatedUnion("kind", [
    z.object({ kind: z.literal("none") }).strict(),
    z.object({ kind: z.literal("redirect"), url: z.string().url() }).strict(),
    z
      .object({
        kind: z.literal("provider_embedded"),
        provider: z.enum([EMBEDDED_CARD_PROVIDER, BLIK_PROVIDER]),
        clientSecret: z.string().trim().min(1).optional(),
        sessionRef: z.string().trim().min(1).optional(),
      })
      .strict(),
    z.object({ kind: z.literal("blik_code_prompt"), provider: z.literal(BLIK_PROVIDER) }).strict(),
  ])
  // The card panel cannot mount without a client secret. The other
  // embedded flow may carry a session reference instead.
  .superRefine((action, ctx) => {
    if (action.kind === "provider_embedded" && action.provider === EMBEDDED_CARD_PROVIDER && !action.clientSecret) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `${EMBEDDED_CARD_LABEL} embedded checkout requires a clientSecret`,
        path: ["clientSecret"],
      });
    }
  });

export const { paymentStatusRequestSchema, paymentStatusResponseSchema } = createPaymentStatusSchemas({
  clientActionSchema: checkoutClientActionSchema, paymentIntentStatusSchema: z.enum(PAYMENT_INTENT_STATUSES),
  paymentAttemptStatusSchema: z.enum(PAYMENT_ATTEMPT_STATUSES), failureDisplaySchema: paymentFailureDisplayReasonSchema,
});

export type PaymentStatusRequest = z.infer<typeof paymentStatusRequestSchema>;
export type PaymentStatusResponse = z.infer<typeof paymentStatusResponseSchema>;
export type CheckoutClientAction = z.infer<typeof checkoutClientActionSchema>;
