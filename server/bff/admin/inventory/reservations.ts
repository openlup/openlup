import { withObservedRoute } from "../../../_lib/observability/route.js";
import { createAdminInventoryReservationsHandler } from "../../../domains/inventory/inventoryHandlers.js";
import { resolveAdminInventoryRuntimeBinding } from "../../../runtime/inventory/adminInventoryBinding.js";
import {
  createAdminInventoryRouteHandler,
  type InventoryBindingResolver,
  type InventoryEnv,
} from "./_compose.js";

export function createAdminInventoryReservationsRouteHandler(
  resolveBinding: InventoryBindingResolver = resolveAdminInventoryRuntimeBinding,
  env: InventoryEnv = process.env,
) {
  return createAdminInventoryRouteHandler(
    (binding) => createAdminInventoryReservationsHandler({
      inventoryPort: binding.readPort,
      authorizeAdmin: binding.authorizeAdmin,
    }),
    resolveBinding,
    env,
  );
}

export default withObservedRoute({
  route: "/api/bff/admin/inventory/reservations",
  domain: "inventory",
  surface: "admin",
  risk: "mutation",
}, createAdminInventoryReservationsRouteHandler());
