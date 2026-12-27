import { withObservedRoute } from "../../../_lib/observability/route.js";
import type { VercelRequest, VercelResponse } from "../../../_lib/types/vercel.js";
import { sendBffError } from "../../../_lib/bff/response.js";
import {
  createFulfillmentDhlClearShipmentStateHandler,
} from "../../../domains/fulfillment/dhlShipmentHandler.js";
import { createDhlClearShipmentStatePort } from "../../../adapters/dhl/cleanupAdapter.js";
import { createAuthorizedFulfillmentServiceContext } from "./shared.js";

async function handler(req: VercelRequest, res: VercelResponse): Promise<void> {
  const ctx = createAuthorizedFulfillmentServiceContext(req, ["admin", "distributor"]);
  if (!ctx) {
    sendBffError(res, "INTERNAL", "Supabase environment is not configured");
    return;
  }

  return createFulfillmentDhlClearShipmentStateHandler({
    shipmentPort: createDhlClearShipmentStatePort(ctx.serviceClient),
    authorizeAdmin: ctx.authorizeAdmin,
  })(req, res);
}

export default withObservedRoute({
  route: "/api/bff/admin/fulfillment/dhl-clear-shipment-state",
  domain: "fulfillment",
  surface: "admin",
  risk: "provider",
}, handler);
