import { describe, expect, it } from "vitest";
import * as lifecycle from "../../src/lifecycle/index.js";
import { storefrontCapabilities, type StorefrontCapability } from "../../src/lifecycle/index.js";

const unfrozen = (value: unknown, path: string): string[] => {
  if (value === null || typeof value !== "object") return [];
  const own = Object.isFrozen(value) ? [] : [path];
  return [...own, ...Object.entries(value).flatMap(([key, child]) => unfrozen(child, `${path}.${key}`))];
};

describe("storefrontCapabilities", () => {
  it("reports composed buyer fields, destination tax and stored consent while card entry still needs a provider element", () => {
    for (const id of ["address_region", "destination_tax_at_checkout", "recurring_consent_evidence"]) {
      expect(storefrontCapabilities.find(entry => entry.id === id), id).toMatchObject({ level: "supported", meanwhile: null });
    }
    expect(storefrontCapabilities.find(entry => entry.id === "embedded_card_element")).toMatchObject({
      level: "unsupported", meanwhile: expect.stringContaining("live provider qualification"),
    });
  });

  it("retains the published capability IDs in order", () => {
    expect(storefrontCapabilities.map(entry => entry.id)).toEqual([
      "mixed_purchase_modes_per_order", "post_purchase_add_on", "consent_and_disclosure_checked",
      "embedded_card_element", "storefront_payment_method_setup", "destination_tax_at_checkout",
      "address_region", "recurring_consent_evidence", "delegated_payment_credentials",
      "delegated_subscription_management", "agent_completable_states", "purchase_continuation",
    ]);
  });

  it("names the live qualification action for destination tax, consent evidence and card entry", () => {
    const qualified = storefrontCapabilities.filter(entry => entry.liveQualification);
    expect(qualified.map(entry => entry.id).sort()).toEqual(["destination_tax_at_checkout", "embedded_card_element", "recurring_consent_evidence"]);
    for (const { liveQualification } of qualified) {
      expect(liveQualification).toMatchObject({ closedBy: "provider_module", action: expect.stringContaining("live provider") });
    }
  });

  it("C2 is frozen at every depth, and a write throws", () => {
    expect(Array.isArray(storefrontCapabilities) && storefrontCapabilities.length > 0).toBe(true);
    expect(unfrozen(storefrontCapabilities, "storefrontCapabilities")).toEqual([]);
    expect(() => { (storefrontCapabilities as StorefrontCapability[]).push(storefrontCapabilities[0]!); }).toThrow(TypeError);
    expect(() => { (storefrontCapabilities[0] as { level: string }).level = "supported"; }).toThrow(TypeError);
    expect(() => { (storefrontCapabilities[0]!.appliesTo as { text: string }).text = "x"; }).toThrow(TypeError);
  });

  it("C3 words each condition as the stores it affects, and never says a store cannot sell", () => {
    for (const entry of storefrontCapabilities) {
        for (const text of [entry.statement, entry.meanwhile ?? "", entry.appliesTo.text]) expect(text.toLowerCase(), entry.id).not.toContain("cannot sell");
    }
  });

  it("C4 is a runtime key of the lifecycle entry", () => {
    expect(Object.keys(lifecycle)).toContain("storefrontCapabilities");
    expect(lifecycle.storefrontCapabilities).toBe(storefrontCapabilities);
  });
});
