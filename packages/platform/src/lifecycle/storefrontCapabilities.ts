import { storefrontRegistry, type StorefrontCapability } from "../storefront/registry/index.js";

export type { StorefrontCapability } from "../storefront/registry/index.js";

/**
 * The capabilities a selling store may need, each with its level in this
 * installed version, who closes it and the stores it affects. Frozen at every
 * depth.
 *
 * @experimental
 */
export const storefrontCapabilities: readonly StorefrontCapability[] = storefrontRegistry.capabilities;
