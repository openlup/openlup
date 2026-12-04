import { inventoryAtpRequestSchema } from "../../../../src/domains/inventory/contracts.js";
import { withObservedRoute } from "../../../_lib/observability/route.js";
import { sendBffError } from "../../../_lib/bff/response.js";
import { createAdminInventoryAtpCheckHandler } from "../../../domains/inventory/inventoryHandlers.js";
import { resolveAdminInventoryRuntimeBinding } from "../../../runtime/inventory/adminInventoryBinding.js";
import {
  createAdminInventoryRouteHandler,
  type InventoryBindingResolver,
  type InventoryEnv,
} from "./_compose.js";

export function createAdminInventoryAtpCheckRouteHandler(
  resolveBinding: InventoryBindingResolver = resolveAdminInventoryRuntimeBinding,
  env: InventoryEnv = process.env,
) {
  return createAdminInventoryRouteHandler(
    (binding, activeEnv, res) => {
      const region = inventoryAtpRequestSchema.shape.region.safeParse(activeEnv.INVENTORY_REGION);
      if (!region.success) {
        sendBffError(res, "UPSTREAM_UNAVAILABLE", "Inventory region configuration is invalid");
        return null;
      }
      return createAdminInventoryAtpCheckHandler({
        inventoryPort: binding.readPort,
        configuredRegion: region.data,
        authorizeAdmin: binding.authorizeAdmin,
      });
    },
    resolveBinding,
    env,
  );
}

export default withObservedRoute({
  route: "/api/bff/admin/inventory/atp-check",
  domain: "inventory",
  surface: "admin",
  risk: "mutation",
}, createAdminInventoryAtpCheckRouteHandler());
