import { storefrontRegistry, type StorefrontFixtureState } from "../../storefront-registry/index.js";

export type { StorefrontFixtureState } from "../../storefront-registry/index.js";

/**
 * The frozen fixture state catalogue. Obligations are facts plus offered
 * actions, reusable by a screen or a structured response. A row declares a
 * fixture contract; it does not claim that a host or a live provider implements
 * it. Quote-session views are excluded.
 *
 * @experimental
 */
export const storefrontFixtureStates: readonly StorefrontFixtureState[] = storefrontRegistry.fixtureStates;
