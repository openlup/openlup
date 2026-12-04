import { withObservedRoute } from "../../../_lib/observability/route.js";
import { createAdminInventorySubscriptionForecastHandler } from "../../../domains/inventory/inventoryHandlers.js";
import { resolveAdminInventoryRuntimeBinding } from "../../../runtime/inventory/adminInventoryBinding.js";
import {
  createAdminInventoryRouteHandler,
  type InventoryBindingResolver,
  type InventoryEnv,
} from "./_compose.js";

export function createAdminInventorySubscriptionForecastRouteHandler(
  resolveBinding: InventoryBindingResolver = resolveAdminInventoryRuntimeBinding,
  env: InventoryEnv = process.env,
) {
  return createAdminInventoryRouteHandler(
    (binding) => createAdminInventorySubscriptionForecastHandler({
      inventoryPort: binding.readPort,
      authorizeAdmin: binding.authorizeAdmin,
    }),
    resolveBinding,
    env,
  );
}

export default withObservedRoute({
  route: "/api/bff/admin/inventory/subscription-forecast",
  domain: "inventory",
  surface: "admin",
  risk: "read",
}, createAdminInventorySubscriptionForecastRouteHandler());
