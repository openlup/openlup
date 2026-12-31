import { platformCurrencySchema } from "../../lib/currency/platformCurrency.js";
import { z } from "../../lib/validation/zod.js";
import { slugSchema } from "../catalog/contracts.js";
import { SUBSCRIPTION_RECORD_STATUSES } from "@openlup/core/commerce-status";
import {
  canonicalActivityLevelSchema,
  canonicalBodyConditionSchema,
  canonicalPetAgeSchema,
  canonicalPetWeightKgSchema,
  normalizedDogBreedSchema,
  normalizedOptionalNameSchema,
  normalizedPetNameSchema,
  normalizedPolishPhoneSchema,
  optionalNullableField,
} from "./customerSelfServiceWriteSchemas.js";
import {
  customerAddressSchema,
  customerOrdererProfileSchema,
  customerPaymentPreferenceSchema,
} from "./contracts.js";
export {
  customerAddressUpsertRequestSchema,
  type CustomerAddressUpsertRequest,
} from "./customerAddressSelfServiceContracts.js";

import {
  customerAccountProfileSchema, customerAccountPetSchema, customerAccountEventSchema,
  uuidSchema, datetimeSchema, idempotencyKeySchema, nullableTextSchema,
} from "./accountSubscriptionContracts.js";
export {
  customerAccountProfileSchema, customerAccountPetSchema, customerAccountEventSchema,
  customerAccountRequestSchema, customerSubscriptionActionSchema,
  customerSubscriptionActionNameSchema, customerSubscriptionActionResponseSchema,
  type CustomerSubscriptionActionRequest, type CustomerSubscriptionActionName,
  type CustomerSubscriptionActionResponse, type CustomerSubscriptionActionResult,
} from "./accountSubscriptionContracts.js";

export const CUSTOMER_ACCOUNT_CONTRACT_VERSION = "customer.account.v1" as const;
export const CUSTOMER_SELF_SERVICE_CONTRACT_VERSION = "customer.self_service.v1" as const;

export const customerAccountSubscriptionLineSchema = z
  .object({
    lineId: uuidSchema,
    variantId: uuidSchema,
    qty: z.number().int().positive(),
    sortOrder: z.number().int(),
    isAddon: z.boolean(),
  })
  .strict();

export const customerAccountSubscriptionSchema = z
  .object({
    subscriptionId: uuidSchema,
    petId: uuidSchema.nullable(),
    status: z.enum(SUBSCRIPTION_RECORD_STATUSES),
    cadenceDays: z.number().int().positive(),
    nextCycleAt: datetimeSchema.nullable(),
    editCutoffAt: datetimeSchema.nullable(),
    paymentMethodKind: z.string().max(80).nullable(),
    templateVersion: z.number().int().positive(),
    sizeConstraint: z.record(z.string(), z.unknown()).nullable(),
    lines: z.array(customerAccountSubscriptionLineSchema),
  })
  .strict();

export const customerAccountOrderSchema = z
  .object({
    orderId: uuidSchema,
    orderRef: z.string().regex(/^order_[a-z0-9-]+$/),
    status: z.string().min(1),
    total: z.object({
      amountMinor: z.number().int().nonnegative(),
      currency: platformCurrencySchema,
    }),
    createdAt: datetimeSchema,
  })
  .strict();

export const customerAccountResponseSchema = z
  .object({
    contractVersion: z.literal(CUSTOMER_ACCOUNT_CONTRACT_VERSION),
    profile: customerAccountProfileSchema,
    pets: z.array(customerAccountPetSchema),
    subscriptions: z.array(customerAccountSubscriptionSchema),
    addresses: z.array(customerAddressSchema),
    ordererProfiles: z.array(customerOrdererProfileSchema),
    paymentPreferences: z.array(customerPaymentPreferenceSchema),
    recentOrders: z.array(customerAccountOrderSchema),
    events: z.array(customerAccountEventSchema),
  })
  .strict();

export const customerProfileUpdateRequestSchema = z
  .object({
    idempotencyKey: idempotencyKeySchema,
    firstName: optionalNullableField(normalizedOptionalNameSchema),
    lastName: optionalNullableField(normalizedOptionalNameSchema),
    phone: optionalNullableField(normalizedPolishPhoneSchema),
  })
  .strict();

export const customerProfileUpdateResponseSchema = z
  .object({
    contractVersion: z.literal(CUSTOMER_SELF_SERVICE_CONTRACT_VERSION),
    profile: customerAccountProfileSchema,
  })
  .strict();

export const customerPetCreateRequestSchema = z
  .object({
    idempotencyKey: idempotencyKeySchema,
    petType: z.literal("dog"),
    name: normalizedPetNameSchema,
    breed: optionalNullableField(normalizedDogBreedSchema),
    ageLabel: z.union([canonicalPetAgeSchema, z.null()]).optional(),
    weightKg: canonicalPetWeightKgSchema,
    activityLevel: z.union([canonicalActivityLevelSchema, z.null()]).optional(),
    bodyCondition: z.union([canonicalBodyConditionSchema, z.null()]).optional(),
    allergies: z.array(slugSchema).max(20).optional(),
    photoUrl: z.string().url().nullable().optional(),
  })
  .strict();

export const customerPetUpdateRequestSchema = customerPetCreateRequestSchema
  .omit({ petType: true, name: true })
  .extend({
    petId: uuidSchema,
    name: z.string().trim().min(1).max(120).optional(),
  })
  .strict();

export const customerPetDeleteRequestSchema = z
  .object({
    idempotencyKey: idempotencyKeySchema,
    petId: uuidSchema,
    reason: nullableTextSchema.optional(),
  })
  .strict();

export const customerPetsResponseSchema = z
  .object({
    contractVersion: z.literal(CUSTOMER_SELF_SERVICE_CONTRACT_VERSION),
    pets: z.array(customerAccountPetSchema),
  })
  .strict();

export const customerPetMutationResponseSchema = z
  .object({
    contractVersion: z.literal(CUSTOMER_SELF_SERVICE_CONTRACT_VERSION),
    pet: customerAccountPetSchema,
  })
  .strict();

export const customerAddressDeleteRequestSchema = z
  .object({
    idempotencyKey: idempotencyKeySchema,
    addressId: uuidSchema,
  })
  .strict();

export type CustomerAccountResponse = z.infer<typeof customerAccountResponseSchema>;
export type CustomerProfileUpdateRequest = z.infer<typeof customerProfileUpdateRequestSchema>;
export type CustomerProfileUpdateResponse = z.infer<typeof customerProfileUpdateResponseSchema>;
export type CustomerPetCreateRequest = z.infer<typeof customerPetCreateRequestSchema>;
export type CustomerPetUpdateRequest = z.infer<typeof customerPetUpdateRequestSchema>;
export type CustomerPetDeleteRequest = z.infer<typeof customerPetDeleteRequestSchema>;
export type CustomerPetsResponse = z.infer<typeof customerPetsResponseSchema>;
export type CustomerPetMutationResponse = z.infer<typeof customerPetMutationResponseSchema>;
export type CustomerAddressDeleteRequest = z.infer<typeof customerAddressDeleteRequestSchema>;
