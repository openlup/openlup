import { withObservedRoute } from "../../../_lib/observability/route.js";
import { createAdminInventoryStockAdjustmentHandler } from "../../../domains/inventory/inventoryHandlers.js";
import { resolveAdminInventoryRuntimeBinding } from "../../../runtime/inventory/adminInventoryBinding.js";
import {
  createAdminInventoryRouteHandler,
  type InventoryBindingResolver,
  type InventoryEnv,
} from "./_compose.js";

export function createAdminInventoryStockAdjustmentRouteHandler(
  resolveBinding: InventoryBindingResolver = resolveAdminInventoryRuntimeBinding,
  env: InventoryEnv = process.env,
) {
  return createAdminInventoryRouteHandler(
    (binding) => createAdminInventoryStockAdjustmentHandler({
      inventoryPort: binding.mutationPort,
      authorizeAdmin: binding.authorizeAdmin,
      mutationsEnabled: binding.mutationsEnabled,
    }),
    resolveBinding,
    env,
  );
}

export default withObservedRoute({
  route: "/api/bff/admin/inventory/stock-adjustment",
  domain: "inventory",
  surface: "admin",
  risk: "mutation",
}, createAdminInventoryStockAdjustmentRouteHandler());
