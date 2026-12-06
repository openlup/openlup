import { storefrontRegistry, type StorefrontFlowDescriptor } from "../storefront/registry/index.js";

/** The installed purchase continuation operations and proof obligations. @experimental */
export const purchaseContinuationFlow: StorefrontFlowDescriptor = storefrontRegistry.flows.find(flow => flow.id === "purchase_continuation")!;
