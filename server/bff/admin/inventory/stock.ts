import { withObservedRoute } from "../../../_lib/observability/route.js";
import { createAdminInventoryStockHandler } from "../../../domains/inventory/inventoryHandlers.js";
import { resolveAdminInventoryRuntimeBinding } from "../../../runtime/inventory/adminInventoryBinding.js";
import {
  createAdminInventoryRouteHandler,
  type InventoryBindingResolver,
  type InventoryEnv,
} from "./_compose.js";

export function createAdminInventoryStockRouteHandler(
  resolveBinding: InventoryBindingResolver = resolveAdminInventoryRuntimeBinding,
  env: InventoryEnv = process.env,
) {
  return createAdminInventoryRouteHandler(
    (binding) => createAdminInventoryStockHandler({
      inventoryPort: binding.readPort,
      authorizeAdmin: binding.authorizeAdmin,
    }),
    resolveBinding,
    env,
  );
}

export default withObservedRoute({
  route: "/api/bff/admin/inventory/stock",
  domain: "inventory",
  surface: "admin",
  risk: "mutation",
}, createAdminInventoryStockRouteHandler());
