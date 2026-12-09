import { expect, it } from "vitest";
import { storefrontFixtureStates } from "../../../src/storefront/testing/index.js";

const ids = ["browse.default", "cart.with_selection",
  "cart.quote_selection", "cart.empty_selection", "cart.unsellable_line", "cart.mode_switch_conflict",
  "cart.stale_quote", "cart.quote_refused", "cart.disclosures_and_consent", "cart.sign_in_before_recurring_assent",
  "checkout.declined", "checkout.awaiting_authority", "checkout.pending_attempt",
  "checkout.paid_pending_activation", "checkout.expired", "checkout.recovery_link_expired", "checkout.consent_required", "checkout.price_changed",
  "checkout.tax_added", "checkout.declined_retry_same_attempt", "checkout.handoff_resumed",
  "checkout.payment_form_unavailable", "checkout.payment_form_loading", "checkout.payment_form_ready", "checkout.payment_form_failed",
  "account.signed_in", "account.renewal_upcoming", "account.renewal_refused", "account.repaired", "account.delivery_late"];
const frozen = (value: unknown): boolean => value === null || typeof value !== "object" || Object.isFrozen(value) && Object.values(value).every(frozen);

it("retains every permanent fixture state name, uniquely, with complete frozen obligations", () => {
  expect(storefrontFixtureStates.map(state => state.id)).toEqual(ids);
  expect(new Set(ids).size).toBe(ids.length);
  expect(frozen(storefrontFixtureStates)).toBe(true);
  expect(storefrontFixtureStates[0]!.surface).toBe("product");
});

it("uses the selection entry for a selected cart and declares only journeys that exist", () => {
  expect(storefrontFixtureStates.find(state => state.id === "cart.with_selection")?.reach).toBe("selection");
  for (const state of storefrontFixtureStates.filter(state => ["checkout.consent_required", "checkout.price_changed", "checkout.tax_added",
    "checkout.declined_retry_same_attempt", "checkout.handoff_resumed", "checkout.expired", "checkout.recovery_link_expired"].includes(state.id))) {
    expect(state.scenarios).toEqual([]);
  }
});
