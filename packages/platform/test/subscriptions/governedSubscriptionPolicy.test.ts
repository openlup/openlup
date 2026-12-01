import { describe, expect, it } from "vitest";
import {
  GOVERNED_US_CADENCE_DAYS,
  MAX_SUBSCRIPTION_DISCLOSURE_BYTES,
  GovernedSubscriptionPolicyError,
  assertGovernedSubscriptionOffer,
  assertSubscriptionDisclosure,
  assertActiveSubscriptionRepriceAllowed,
} from "../../src/subscriptions/governedSubscriptionPolicy.js";
import { nativeRenewalTermsSchema } from "../../src/subscriptions/nativeRenewalTerms.js";

describe("governedSubscriptionPolicy (O-19/D07)", () => {
  it("admits strictly {28, 30, 56, 60} day cadences for net_fixed subscriptions", () => {
    expect([...GOVERNED_US_CADENCE_DAYS]).toEqual([28, 30, 56, 60]);
    for (const cadenceDays of GOVERNED_US_CADENCE_DAYS) {
      expect(() => assertGovernedSubscriptionOffer({ pricingMode: "net_fixed", cadenceDays })).not.toThrow();
    }
  });

  it("refuses non-permitted cadences on net_fixed subscriptions", () => {
    for (const cadenceDays of [0, 7, 14, 21, 45, 90, 365, -30, 30.5]) {
      expect(() => assertGovernedSubscriptionOffer({ pricingMode: "net_fixed", cadenceDays }))
        .toThrowError(GovernedSubscriptionPolicyError);
      try {
        assertGovernedSubscriptionOffer({ pricingMode: "net_fixed", cadenceDays });
      } catch (error) {
        expect((error as GovernedSubscriptionPolicyError).code).toBe("subscription_cadence_not_permitted");
      }
    }
  });

  it("refuses trial, introductory, or acquisition promotional overrides on net_fixed subscriptions", () => {
    const rejected = [
      { pricingMode: "net_fixed" as const, cadenceDays: 30, hasTrial: true },
      { pricingMode: "net_fixed" as const, cadenceDays: 30, hasIntroOffer: true },
      { pricingMode: "net_fixed" as const, cadenceDays: 30, hasAcquisitionTerms: true },
      { pricingMode: "net_fixed" as const, cadenceDays: 30, delivery2DiscountBps: 1200 },
    ];
    for (const input of rejected) {
      expect(() => assertGovernedSubscriptionOffer(input)).toThrowError(GovernedSubscriptionPolicyError);
      try {
        assertGovernedSubscriptionOffer(input);
      } catch (error) {
        expect((error as GovernedSubscriptionPolicyError).code).toBe("subscription_intro_or_trial_unsupported");
      }
    }
  });

  it("does not restrict gross_fixed legacy cadences or acquisition terms", () => {
    expect(() => assertGovernedSubscriptionOffer({
      pricingMode: "gross_fixed",
      cadenceDays: 14,
      hasAcquisitionTerms: true,
      delivery2DiscountBps: 1200,
    })).not.toThrow();
  });

  it("enforces disclosure version and UTF-8 byte length 1..65536", () => {
    const valid = assertSubscriptionDisclosure({
      disclosureVersion: "rosca-arl-v1:2026-01",
      renderedDisclosure: "Renews every 30 days until canceled online.",
    });
    expect(valid.disclosureVersion).toBe("rosca-arl-v1:2026-01");
    expect(valid.byteLength).toBe(43);

    const exactBoundary = "a".repeat(MAX_SUBSCRIPTION_DISCLOSURE_BYTES);
    expect(assertSubscriptionDisclosure({
      disclosureVersion: "v1",
      renderedDisclosure: exactBoundary,
    }).byteLength).toBe(65_536);

    const tooLargeAscii = "a".repeat(MAX_SUBSCRIPTION_DISCLOSURE_BYTES + 1);
    expect(() => assertSubscriptionDisclosure({
      disclosureVersion: "v1",
      renderedDisclosure: tooLargeAscii,
    })).toThrowError(/subscription_disclosure_too_large/);

    // Multibyte UTF-8: 21,846 x 3-byte char = 65,538 bytes > 65,536 even though string.length < 65,536
    const tooLargeUtf8 = "\u20ac".repeat(21_846);
    expect(tooLargeUtf8.length).toBeLessThan(MAX_SUBSCRIPTION_DISCLOSURE_BYTES);
    expect(() => assertSubscriptionDisclosure({
      disclosureVersion: "v1",
      renderedDisclosure: tooLargeUtf8,
    })).toThrowError(/subscription_disclosure_too_large/);

    for (const bad of [
      { disclosureVersion: "", renderedDisclosure: "Valid text" },
      { disclosureVersion: "v1", renderedDisclosure: "" },
      { disclosureVersion: "v1", renderedDisclosure: "   \n\t  " },
      { disclosureVersion: "v".repeat(129), renderedDisclosure: "Valid text" },
      { disclosureVersion: null, renderedDisclosure: "Valid text" },
      { disclosureVersion: "v1", renderedDisclosure: null },
    ]) {
      expect(() => assertSubscriptionDisclosure(bad)).toThrowError(/subscription_disclosure_required/);
    }
  });

  it("refuses active net_fixed subscription repricing unless customer-initiated with fresh acceptance", () => {
    for (const input of [
      { pricingMode: "net_fixed" as const, actorKind: "operator" as const, hasFreshCustomerAcceptance: true },
      { pricingMode: "net_fixed" as const, actorKind: "system" as const, hasFreshCustomerAcceptance: false },
      { pricingMode: "net_fixed" as const, actorKind: "customer" as const, hasFreshCustomerAcceptance: false },
    ]) {
      expect(() => assertActiveSubscriptionRepriceAllowed(input)).toThrowError(GovernedSubscriptionPolicyError);
      try {
        assertActiveSubscriptionRepriceAllowed(input);
      } catch (error) {
        expect((error as GovernedSubscriptionPolicyError).code).toBe("subscription_active_reprice_forbidden");
      }
    }
    expect(() => assertActiveSubscriptionRepriceAllowed({
      pricingMode: "net_fixed",
      actorKind: "customer",
      hasFreshCustomerAcceptance: true,
    })).not.toThrow();
  });

  it("admits pricingMode in nativeRenewalTermsSchema", () => {
    expect(nativeRenewalTermsSchema.parse({ version: "native.renewal-terms.v1", pricingMode: "net_fixed" }).pricingMode).toBe("net_fixed");
    expect(nativeRenewalTermsSchema.parse({ version: "native.renewal-terms.v1", pricingMode: "gross_fixed" }).pricingMode).toBe("gross_fixed");
    expect(() => nativeRenewalTermsSchema.parse({ version: "native.renewal-terms.v1", pricingMode: "invalid" })).toThrow();
  });
});
