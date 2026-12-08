import { expect, expectTypeOf, it, vi } from "vitest";
import * as contracts from "./contracts.js";
import * as intent from "./configuratorIntentContracts.js";
import * as checkout from "./checkoutContracts.js";
import * as persistence from "./configuratorIntentPersistenceContracts.js";
import * as resume from "./checkoutResumeContracts.js";
import { admitCheckoutRequest } from "../../../server/domains/commerce/commerceCheckoutHandlerAdmission.js";
import type { VercelResponse as HttpResponse } from "../../../server/_lib/types/vercel.js";

const hostCountry = checkout.invoiceBuyerSnapshotAddressSchema.shape.country.value;
const baseIntent = {
  version: intent.CONFIGURATOR_INTENT_VERSION,
  idempotencyKey: "example-intent-1",
  mode: "one_time",
  sizeConstraint: { kind: "unit_count", value: 14 },
  petProfile: { name: "Example", ageBand: "adult", breed: "mixed", weightKg: 10, activityLevel: "normal", bcs: "ideal" },
  contact: { firstName: "Buyer", lastName: "Example", email: "buyer@example.test", phone: "123456789" },
  address: { street: "Example 1", postalCode: "00000", city: "Example", country: hostCountry },
  selectedDelivery: { kind: "courier" },
  selectedFlavorSlugs: ["item-a"],
  selectedVariants: [{ variantId: "variant-a", sku: "ITEM-A", flavorSlug: "item-a", qty: 14 }],
  consents: { gdpr: true, terms: true },
  paymentMethodIntent: { method: "card" },
};

const invalidCases: Array<[string, { safeParse(value: unknown): { success: boolean; error?: { issues: Array<{ path: PropertyKey[] }> } } }, unknown, string[]]> = [
  ["cart empty", contracts.createCartRequestSchema, {}, ["lines"]],
  ["cart multiple errors", contracts.createCartRequestSchema, { lines: [{ sku: 0, quantity: 0 }], locale: "xx" }, ["lines", "locale"]],
  ["intent empty", intent.configuratorIntentSchema, {}, ["version", "idempotencyKey", "mode", "contact", "address"]],
  ["intent nested empty", intent.configuratorIntentSchema, { ...baseIntent, sizeConstraint: {}, petProfile: {}, contact: {}, address: {}, selectedDelivery: {}, selectedVariants: [{}], consents: {}, paymentMethodIntent: {} }, ["sizeConstraint", "contact", "address", "selectedVariants"]],
  ["intent invalid core and host fields", intent.configuratorIntentSchema, { ...baseIntent, cadencePolicyVersion: "unknown", idempotencyKey: "!", locale: "xx", mode: "unknown", cadenceDays: 0, promoCodes: [0], visitorId: 0, sizeConstraint: {}, contact: {}, selectedVariants: [{}] }, ["cadencePolicyVersion", "idempotencyKey", "mode", "cadenceDays"]],
  ["checkout empty", checkout.checkoutRequestSchema, {}, ["intent"]],
  ["checkout multiple errors", checkout.checkoutRequestSchema, { intent: {}, paymentProvider: "unknown", paymentAttemptSequence: -1, paymentExecution: {}, declaredBankId: "!", returnContext: "unknown", invoicePreference: { kind: "unknown" }, expectedQuote: {} }, ["intent", "paymentProvider", "paymentAttemptSequence", "invoicePreference"]],
  ["checkout quote multiple errors", checkout.checkoutRequestSchema, { intent: baseIntent, expectedQuote: { totalGross: {}, pricingPolicy: {}, promotionAcceptanceToken: 0 } }, ["expectedQuote"]],
  ["invoice address empty", checkout.invoiceBuyerSnapshotAddressSchema, {}, ["line1", "city", "postalCode", "country"]],
  ["invoice address multiple errors", checkout.invoiceBuyerSnapshotAddressSchema, { line1: 0, line2: 0, city: 0, postalCode: 0, country: "AA", source: 0 }, ["line1", "city", "postalCode", "country"]],
  ["persistence request empty", persistence.configuratorIntentPersistenceRequestSchema, {}, ["version", "idempotencyKey", "mode", "contact", "address"]],
  ["persistence response empty", persistence.configuratorIntentPersistenceResponseSchema, {}, ["contractVersion", "intentVersion", "idempotencyKey", "clientId"]],
  ["persistence response multiple errors", persistence.configuratorIntentPersistenceResponseSchema, { contractVersion: 0, intentVersion: 0, idempotencyKey: 0, clientId: 0, petId: 0, addressId: 0, clientMatchReason: 0, replayed: 0 }, ["contractVersion", "intentVersion", "idempotencyKey", "clientId"]],
  ["resume draft empty", resume.checkoutResumeDraftStateSchema, {}, ["version"]],
  ["resume completion multiple errors", resume.checkoutResumeDraftStateSchema, { version: resume.CHECKOUT_RESUME_CONTRACT_VERSION, completion: { petProfile: 0, productSelection: 0, cadence: 0, account: 0, shipping: 0, billing: 0, payment: 0, review: 0 } }, ["completion"]],
  ["resume request empty", resume.checkoutResumeUpsertRequestSchema, {}, ["lastSectionId", "draftState"]],
];

it.each(invalidCases)("rejects malformed commerce payload with expected issue paths: %s", (_name, schema, input, expectedTopLevelPaths) => {
  const result = schema.safeParse(input);
  expect(result.success).toBe(false);
  const paths = new Set((result.error?.issues ?? []).map((issue) => String(issue.path[0] ?? "")));
  for (const field of expectedTopLevelPaths) {
    expect(paths.has(field), `expected validation issue on "${field}", got [${[...paths].join(", ")}]`).toBe(true);
  }
});

it("accepts a valid baseline configurator intent", () => {
  expect(intent.configuratorIntentSchema.safeParse(baseIntent).success).toBe(true);
});

it("preserves string SKU inputs in the exported reference requests", () => {
  expectTypeOf<checkout.CheckoutRequest["intent"]["selectedVariants"][number]["sku"]>().toEqualTypeOf<string>();
  expectTypeOf<persistence.ConfiguratorIntentPersistenceRequest["selectedVariants"][number]["sku"]>().toEqualTypeOf<string>();
});

it("keeps approved offer-field bounds alongside simultaneous cadence refinements", () => {
  for (const minimumUnits of [undefined, 0, 1, 14, 99, 100, "invalid"]) {
    for (const offerVersion of [undefined, "offer-a.v2", "INVALID", "a".repeat(41)]) {
      const fields = {
        ...baseIntent,
        minimumUnits,
        offerVersion,
        selectedVariants: [{ ...baseIntent.selectedVariants[0], qty: 1 }],
      };
      const validAsk = minimumUnits === 1 && (offerVersion === undefined || offerVersion === "offer-a.v2");
      expect(intent.configuratorIntentSchema.safeParse(fields).success).toBe(validAsk);
      const result = intent.configuratorIntentSchema.safeParse({
        ...fields,
        mode: "subscription",
        cadencePolicyVersion: intent.CONFIGURATOR_FIXED_CADENCE_POLICY_VERSION,
        cadenceDays: 0,
      });
      expect(result.success).toBe(false);
      if (!result.success && minimumUnits !== "invalid") {
        expect(result.error.issues.filter((issue) => issue.path[0] === "cadenceDays").map((issue) => issue.message))
          .toEqual([
            "Too small: expected number to be >0",
            "subscription intent requires cadenceDays",
            "fixed-cadence configurator intents require a 14, 21 or 28 day cadence",
          ]);
      }
    }
  }
});

it.each([{}, { minimumUnits: 1 }, { minimumUnits: 1, offerVersion: "offer-a.v2" }])("rejects a one-unit checkout with unbound offer fields as BASE did: %j", async (offerFields) => {
  const oneUnitIntent = {
    ...baseIntent,
    ...offerFields,
    selectedVariants: [{ ...baseIntent.selectedVariants[0], qty: 1 }],
  };
  expect(intent.configuratorIntentSchema.safeParse(oneUnitIntent).success).toBe("minimumUnits" in offerFields);
  const status = vi.fn();
  const json = vi.fn();
  const res = { setHeader: vi.fn(), status, json } as unknown as HttpResponse;
  status.mockReturnValue(res);
  const checkRateLimit = vi.fn(async () => ({ allowed: true }));
  const result = await admitCheckoutRequest({
    req: { method: "POST", headers: {}, body: { intent: oneUnitIntent } },
    res,
    deps: { checkRateLimit, rateLimitMessage: () => "limited" },
    record: async (_stage, operation) => operation(),
  });
  expect(result).toEqual({ kind: "responded", outcome: "rejected" });
  expect(status).toHaveBeenCalledWith(400);
  expect(json).toHaveBeenCalledWith({
    ok: false,
    error: {
      code: "BAD_REQUEST",
      message: "Invalid checkout request",
      details: { formErrors: [], fieldErrors: { intent: ["selected variants require at least 14 total units"] } },
    },
  });
  expect(checkRateLimit).not.toHaveBeenCalled();
});

it.each([{ minimumUnits: 1 }, { offerVersion: "example.v1" }])("refuses even a full basket's offer ask without a server binding: %j", async (ask) => {
  const status = vi.fn();
  const json = vi.fn();
  const res = { setHeader: vi.fn(), status, json } as unknown as HttpResponse;
  status.mockReturnValue(res);
  const checkRateLimit = vi.fn(async () => ({ allowed: true }));
  const result = await admitCheckoutRequest({
    req: { method: "POST", headers: {}, body: { intent: { ...baseIntent, ...ask } } },
    res,
    deps: { checkRateLimit, rateLimitMessage: () => "limited" },
    record: async (_stage, operation) => operation(),
  });
  expect(result).toEqual({ kind: "responded", outcome: "rejected" });
  expect(status).toHaveBeenCalledWith(400);
  expect(json).toHaveBeenCalledWith({
    ok: false,
    error: {
      code: "BAD_REQUEST",
      message: "Invalid checkout request",
      details: { formErrors: [], fieldErrors: { intent: ["offer_version_unsupported"] } },
    },
  });
  expect(checkRateLimit).not.toHaveBeenCalled();
});

it("preserves the existing pricing option and quote-port types at the reference binding", () => {
  type Existing = import("@openlup/platform/pricing").CreateQuoteOptions;
  type Options = import("./ports.js").CreateQuoteOptions;
  type Port = import("./ports.js").CommerceQuotePort;
  expectTypeOf<Options>().toEqualTypeOf<Existing & { offerVersion?: string }>();
  expectTypeOf<Options["clientId"]>().toEqualTypeOf<string | null | undefined>();
  expectTypeOf<NonNullable<Options["pricingPolicy"]>>().toEqualTypeOf<import("@openlup/platform/pricing/contracts").PricingPolicySnapshot>();
  expectTypeOf<Parameters<Port["createQuote"]>[0]>().toEqualTypeOf<contracts.CreateQuoteRequest>();
  expectTypeOf<Awaited<ReturnType<Port["createQuote"]>>>().toEqualTypeOf<contracts.CreateQuoteResponse>();
});
