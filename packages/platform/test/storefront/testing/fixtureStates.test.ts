import { expect, it } from "vitest";
import { storefrontAnchor } from "../../../src/storefront/index.js";
import { storefrontFixtureStates, storefrontScenarios, type StorefrontFixtureState } from "../../../src/storefront/testing/index.js";

const ids = ["browse.default", "cart.with_selection", "checkout.declined", "checkout.awaiting_authority", "checkout.pending_attempt",
  "checkout.paid_pending_activation", "checkout.expired", "checkout.recovery_link_expired", "checkout.consent_required", "checkout.price_changed",
  "checkout.tax_added", "checkout.declined_retry_same_attempt", "checkout.handoff_resumed",
  "checkout.payment_form_unavailable", "checkout.payment_form_loading", "checkout.payment_form_ready", "checkout.payment_form_failed", "account.signed_in"];
const frozen = (value: unknown): boolean => value === null || typeof value !== "object" || Object.isFrozen(value) && Object.values(value).every(frozen);

function complete(state: StorefrontFixtureState) {
  expect(state.id).toMatch(/^[a-z][a-z0-9_]*\.[a-z][a-z0-9_]*$/u);
  expect(["product", "cart", "checkout", "account"]).toContain(state.surface);
  if (state.anchor !== null) expect(Object.hasOwn(storefrontAnchor.state, state.anchor), state.anchor).toBe(true);
  expect(["address", "selection", "driven"]).toContain(state.reach);
  expect(Number.isSafeInteger(state.clock) && state.clock >= 0).toBe(true);
  expect(state.seed).toMatch(/^[a-z0-9][a-z0-9_-]{0,63}$/u);
  expect(state.obligations.length).toBeGreaterThan(0);
  for (const obligation of state.obligations) {
    expect(obligation.fact).toMatch(/^[A-Z].+\.$/u);
    expect(Array.isArray(obligation.offers)).toBe(true);
    for (const offer of obligation.offers) expect(Object.hasOwn(storefrontAnchor.action, offer), offer).toBe(true);
    expect(["catalogue", "buyer", "quote", "payment", "activation", "recovery", "account"]).toContain(obligation.authority);
  }
  for (const id of state.scenarios) expect(storefrontScenarios.some(scenario => scenario.id === id)).toBe(true);
  if (state.supersededBy) expect(ids).toContain(state.supersededBy);
}

it("retains every permanent fixture state name, uniquely, with complete frozen obligations", () => {
  expect(storefrontFixtureStates.map(state => state.id)).toEqual(ids);
  expect(new Set(ids).size).toBe(ids.length);
  expect(frozen(storefrontFixtureStates)).toBe(true);
  for (const state of storefrontFixtureStates) complete(state);
});

it("rejects a catalogue entry with missing obligations", () => {
  expect(() => complete({ ...storefrontFixtureStates[0]!, obligations: [] })).toThrow();
});

it("rejects invented state anchors and offered actions", () => {
  const state = storefrontFixtureStates[0]!;
  const anchor = "invented_state" as StorefrontFixtureState["anchor"];
  const offer = "invented_action" as StorefrontFixtureState["obligations"][number]["offers"][number];
  expect(() => complete({ ...state, anchor })).toThrow("invented_state");
  expect(() => complete({ ...state, obligations: [{ ...state.obligations[0]!, offers: [offer] }] })).toThrow("invented_action");
});

it("uses the selection entry for a selected cart and declares only journeys that exist", () => {
  expect(storefrontFixtureStates.find(state => state.id === "cart.with_selection")?.reach).toBe("selection");
  for (const state of storefrontFixtureStates.filter(state => ["checkout.consent_required", "checkout.price_changed", "checkout.tax_added",
    "checkout.declined_retry_same_attempt", "checkout.handoff_resumed", "checkout.expired", "checkout.recovery_link_expired"].includes(state.id))) {
    expect(state.scenarios).toEqual([]);
  }
});
