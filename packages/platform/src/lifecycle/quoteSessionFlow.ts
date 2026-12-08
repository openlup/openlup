import { storefrontRegistry } from "../storefront/registry/index.js";
import type { StorefrontFlowDescriptor } from "./storefrontContracts.js";

/** The installed quote and selection review operations and proof obligations. @experimental */
export const quoteSessionFlow: StorefrontFlowDescriptor = storefrontRegistry.flows.find(flow => flow.id === "quote_session")!;
