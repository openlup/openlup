import type { VercelRequest, VercelResponse } from "../../../_lib/types/vercel.js";
import { sendBffError } from "../../../_lib/bff/response.js";
import { readProcessEnvironment } from "../../../_lib/observability/runtimeProvenance.js";
import {
  resolveAdminInventoryRuntimeBinding,
  type AdminInventoryRuntimeBinding,
} from "../../../runtime/inventory/adminInventoryBinding.js";

export type InventoryEnv = Record<string, string | undefined>;
export type InventoryBindingResolver = (
  req: VercelRequest,
  env: InventoryEnv,
) => AdminInventoryRuntimeBinding | null;

/**
 * Composition root for admin-inventory BFF routes.
 *
 * Resolves the active bundle's `AdminInventoryRuntimeBinding`, emits
 * `UPSTREAM_UNAVAILABLE` when unconfigured, and invokes the route's handler.
 */
export function createAdminInventoryRouteHandler(
  buildHandler: (
    binding: AdminInventoryRuntimeBinding,
    env: InventoryEnv,
    res: VercelResponse,
  ) => ((req: VercelRequest, res: VercelResponse) => Promise<void>) | null,
  resolveBinding: InventoryBindingResolver = resolveAdminInventoryRuntimeBinding,
  env: InventoryEnv = readProcessEnvironment(),
) {
  return function handler(req: VercelRequest, res: VercelResponse): Promise<void> {
    const binding = resolveBinding(req, env);
    if (!binding) {
      sendBffError(res, "UPSTREAM_UNAVAILABLE", "Admin inventory is not configured");
      return Promise.resolve();
    }
    const routeHandler = buildHandler(binding, env, res);
    return routeHandler ? routeHandler(req, res) : Promise.resolve();
  };
}
