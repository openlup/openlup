import { storefrontRegistry } from "../storefront/registry/index.js";
import type { StorefrontCapability } from "./storefrontContracts.js";

export type { StorefrontCapability } from "./storefrontContracts.js";

/**
 * The capabilities a selling store may need, each with its level in this
 * installed version, who closes it and the stores it affects. Frozen at every
 * depth.
 *
 * @experimental
 */
export const storefrontCapabilities: readonly StorefrontCapability[] = storefrontRegistry.capabilities;
