import { storefrontRegistry } from "../storefront/registry/index.js";
import type { StorefrontFlowDescriptor } from "./storefrontContracts.js";

/** The installed purchase continuation operations and proof obligations. @experimental */
export const purchaseContinuationFlow: StorefrontFlowDescriptor = storefrontRegistry.flows.find(flow => flow.id === "purchase_continuation")!;
