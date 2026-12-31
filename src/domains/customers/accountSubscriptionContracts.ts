import { z } from "../../lib/validation/zod.js";
import { customerLifecycleStageSchema } from "./contracts.js";
import { subscriptionSelfServiceActionSchema } from "../subscription/selfServiceContracts.js";

export const uuidSchema = z.guid();
export const datetimeSchema = z.string().datetime({ offset: true });
export const idempotencyKeySchema = z.string().trim().min(8).max(180);
export const nullableTextSchema = z.string().trim().min(1).max(240).nullable();

export const customerAccountProfileSchema = z
  .object({
    clientId: uuidSchema,
    email: z.string().email(),
    firstName: z.string().max(120).nullable(),
    lastName: z.string().max(120).nullable(),
    phone: z.string().max(64).nullable(),
    lifecycleStage: customerLifecycleStageSchema,
  })
  .strict();

export const customerAccountPetSchema = z
  .object({
    petId: uuidSchema,
    petType: z.enum(["dog", "cat", "other"]),
    name: z.string().max(120).nullable(),
    breed: z.string().max(160).nullable(),
    ageLabel: z.string().max(80).nullable(),
    weightKg: z.number().positive().nullable(),
    activityLevel: z.string().max(80).nullable(),
    bodyCondition: z.string().max(80).nullable(),
    allergies: z.array(z.string().trim().min(1).max(120)),
    photoUrl: z.string().url().nullable(),
    removedAt: datetimeSchema.nullable(),
    createdAt: datetimeSchema,
    updatedAt: datetimeSchema,
  })
  .strict();

export const customerAccountEventSchema = z
  .object({
    eventId: uuidSchema,
    eventType: z.string().min(1).max(120),
    entityType: z.string().min(1).max(80),
    entityId: uuidSchema.nullable(),
    occurredAt: datetimeSchema,
  })
  .strict();

export const customerAccountRequestSchema = z.object({}).strict();

const legacyCustomerSubscriptionActionSchema = z.discriminatedUnion("action", [
  z.object({
    action: z.enum(["pause", "resume", "cancel"]),
    idempotencyKey: idempotencyKeySchema,
    subscriptionId: uuidSchema,
    reason: nullableTextSchema.optional(),
  }),
  z.object({
    action: z.literal("swap_recipe"),
    idempotencyKey: idempotencyKeySchema,
    subscriptionId: uuidSchema,
    fromVariantId: uuidSchema,
    toVariantId: uuidSchema,
    acceptedQuoteHash: z.string().trim().regex(/^[a-f0-9]{64}$/).optional(),
  }),
  z.object({
    action: z.literal("update_cadence"),
    idempotencyKey: idempotencyKeySchema,
    subscriptionId: uuidSchema,
    cadenceDays: z.number().int().positive().max(90),
  }),
  z.object({
    action: z.literal("update_package"),
    idempotencyKey: idempotencyKeySchema,
    subscriptionId: uuidSchema,
    sizeConstraint: z.record(z.string(), z.unknown()),
  }),
  z.object({
    action: z.literal("add_addon"),
    idempotencyKey: idempotencyKeySchema,
    subscriptionId: uuidSchema,
    variantId: uuidSchema,
    qty: z.number().int().positive().max(99),
    acceptedQuoteHash: z.string().trim().regex(/^[a-f0-9]{64}$/).optional(),
  }),
  z.object({
    action: z.literal("remove_addon"),
    idempotencyKey: idempotencyKeySchema,
    subscriptionId: uuidSchema,
    variantId: uuidSchema,
    acceptedQuoteHash: z.string().trim().regex(/^[a-f0-9]{64}$/).optional(),
  }),
  // Coupled plan length: drives cadence + feeding_days; server recomputes the
  // can count (kcal × days) and re-splits across the current recipes.
  z.object({
    action: z.literal("update_plan_length"),
    idempotencyKey: idempotencyKeySchema,
    subscriptionId: uuidSchema,
    planDays: z.number().int().positive().max(90),
  }),
  // Full desired recipe composition (not a delta) at a FIXED total; the server
  // validates the sum against the current recipe total, reprices, rewrites lines.
  z.object({
    action: z.literal("update_recipe_mix"),
    idempotencyKey: idempotencyKeySchema,
    subscriptionId: uuidSchema,
    recipes: z
      .array(z.object({ variantId: uuidSchema, qty: z.number().int().positive().max(48) }))
      .min(1)
      .max(6),
  }),
]);

export const customerSubscriptionActionSchema = z.union([
  subscriptionSelfServiceActionSchema,
  legacyCustomerSubscriptionActionSchema,
]);

export {
  customerSubscriptionActionNameSchema,
  customerSubscriptionActionResponseSchema,
  type CustomerSubscriptionActionName,
  type CustomerSubscriptionActionResponse,
  type CustomerSubscriptionActionResult,
} from "./subscriptionActionResponseContracts.js";

export type CustomerSubscriptionActionRequest = z.infer<typeof customerSubscriptionActionSchema>;
