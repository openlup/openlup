import type { storefrontAnchor } from "../index.js";
import { storefrontScenarios } from "./scenarios.js";

/**
 * One permanent fixture state name and the facts and actions any rendering must
 * expose. Routes, selections, copy and prices belong to the store. `anchor` is
 * the expected `data-openlup-state` value from `storefrontAnchor.state`. With
 * `null`, the host shows the surface without a state anchor for this fixture.
 * A later state anchor added to `storefrontAnchor.state` may replace `null` in
 * a superseding entry.
 * `scenarios` lists existing journeys associated with this state; visiting it
 * depends on store-owned arrangement. An empty list means no runner journey
 * yet. `reach` tells a host
 * whether to open a surface address, its selection entry, or drive a journey.
 * `clock` is fixed epoch milliseconds; `seed` is an opaque identifier prefix.
 * Names are never renamed: retain an incorrect row and set `supersededBy`.
 *
 * @experimental
 */
export type StorefrontFixtureState = {
  readonly id: `${string}.${string}`;
  readonly surface: "product" | "cart" | "checkout" | "account";
  readonly anchor: keyof typeof storefrontAnchor.state | null;
  readonly reach: "address" | "selection" | "driven";
  readonly clock: number;
  readonly seed: string;
  readonly scenarios: readonly string[];
  readonly obligations: readonly {
    readonly fact: string;
    /** Empty when the surface offers no anchored buyer action. */
    readonly offers: readonly (keyof typeof storefrontAnchor.action)[];
    readonly authority: "catalogue" | "buyer" | "quote" | "payment" | "activation" | "recovery" | "account";
  }[];
  readonly supersededBy?: `${string}.${string}`;
};

function freeze<T>(value: T): T {
  if (value !== null && typeof value === "object" && !Object.isFrozen(value)) {
    for (const member of Object.values(value)) freeze(member);
    Object.freeze(value);
  }
  return value;
}

const allScenarios = storefrontScenarios.map(({ id }) => id);
const entry = (id: StorefrontFixtureState["id"], surface: StorefrontFixtureState["surface"], anchor: StorefrontFixtureState["anchor"],
  reach: StorefrontFixtureState["reach"], scenarios: readonly string[],
  fact: string, offers: StorefrontFixtureState["obligations"][number]["offers"],
  authority: StorefrontFixtureState["obligations"][number]["authority"]): StorefrontFixtureState =>
  ({ id, surface, anchor, reach, clock: 1_800_000_000_000, seed: id.replace(".", "-"), scenarios,
    obligations: [{ fact, offers, authority }] });

/**
 * The frozen fixture state catalogue. Obligations are facts plus offered
 * actions, reusable by a screen or a structured response. A row declares a
 * fixture contract; it does not claim that a host or a live provider implements
 * it. Quote-session views are excluded.
 *
 * @experimental
 */
export const storefrontFixtureStates: readonly StorefrontFixtureState[] = freeze([
  entry("browse.default", "product", null, "address", [],
    "The store's catalogue shows its prices in each available purchase mode.", ["proceed_to_checkout"], "catalogue"),
  entry("cart.with_selection", "cart", null, "selection", allScenarios,
    "The cart contains the store's sellable selection in the selected purchase mode.", ["proceed_to_checkout"], "catalogue"),
  entry("checkout.declined", "checkout", "declined", "address", ["decline_retry"],
    "The sandbox payment authority declined the attempt without a capture. The retry can start a new attempt on the same order.", ["retry_payment"], "payment"),
  entry("checkout.awaiting_authority", "checkout", "awaiting_authority", "address", ["reload_pending_attempt"],
    "A payment may still settle; only a later authority reading can decide its outcome.", [], "payment"),
  entry("checkout.pending_attempt", "checkout", "awaiting_authority", "driven", ["reload_pending_attempt"],
    "The existing payment attempt remains pending across status reads and reloads.", [], "payment"),
  entry("checkout.paid_pending_activation", "checkout", "paid_pending_activation", "address", ["paid_pending_activation"],
    "Payment was captured once and activation is still pending; another payment must not be offered.", [], "activation"),
  entry("checkout.expired", "checkout", null, "address", [],
    "The checkout is closed with no payment that may still settle.", ["start_over"], "payment"),
  entry("checkout.recovery_link_expired", "checkout", null, "address", [],
    "The recovery link expired. The buyer signs in to view the order and its payment status.", [], "recovery"),
  entry("checkout.consent_required", "checkout", null, "address", [],
    "No order or payment has been created. The buyer must accept the terms and submit the order.", ["place_order"], "buyer"),
  entry("checkout.price_changed", "checkout", null, "address", [],
    "The quote changed. The buyer reviews the refreshed total, accepts the terms again and submits the order.", ["place_order"], "quote"),
  entry("checkout.tax_added", "checkout", null, "address", [],
    "The quote includes a labelled scripted tax line and the total requires review.", ["place_order"], "quote"),
  entry("checkout.declined_retry_same_attempt", "checkout", "declined", "address", [],
    "After a definitive card decline, retrying issues a fresh action on the same provider attempt. Replaying the retry returns the saved answer.", ["retry_payment"], "payment"),
  entry("checkout.handoff_resumed", "checkout", "awaiting_payment", "address", [],
    "The provider already issued an action; resuming it reuses that action and attempt.", ["continue_payment"], "payment"),
  entry("checkout.payment_form_unavailable", "checkout", "payment_form_unavailable", "address", [],
    "The payment form is unavailable for this handoff.", [], "payment"),
  entry("checkout.payment_form_loading", "checkout", "payment_form_loading", "address", [],
    "The payment form is loading.", [], "payment"),
  entry("checkout.payment_form_ready", "checkout", "payment_form_ready", "address", ["client_action_pending_reload_return"],
    "The buyer can submit payment through the form.", ["submit_payment"], "payment"),
  entry("checkout.payment_form_failed", "checkout", "payment_form_failed", "address", [],
    "The buyer can reload the payment form after a load failure.", ["reload_payment_form"], "payment"),
  entry("account.signed_in", "account", null, "address", [],
    "A signed-in buyer has one active subscription containing a product from the store's catalogue.", [], "account"),
]);
