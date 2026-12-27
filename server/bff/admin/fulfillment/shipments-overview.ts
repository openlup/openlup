import { withObservedRoute } from "../../../_lib/observability/route.js";
import type { VercelRequest, VercelResponse } from "../../../_lib/types/vercel.js";
import { sendBffError } from "../../../_lib/bff/response.js";
import { createFulfillmentShipmentsOverviewHandler } from "../../../domains/fulfillment/shipmentsOverviewHandler.js";
import {
  createSupabaseShipmentsOverviewPort,
  type ShipmentsOverviewSupabaseClient,
} from "../../../adapters/supabase/shipmentsOverviewPort.js";
import { createAuthorizedFulfillmentServiceContext } from "./shared.js";

async function handler(req: VercelRequest, res: VercelResponse): Promise<void> {
  const ctx = createAuthorizedFulfillmentServiceContext(req, ["admin", "distributor"]);
  if (!ctx) {
    sendBffError(res, "INTERNAL", "Supabase environment is not configured");
    return;
  }

  return createFulfillmentShipmentsOverviewHandler({
    overviewPort: createSupabaseShipmentsOverviewPort(
      ctx.serviceClient as unknown as ShipmentsOverviewSupabaseClient,
    ),
    authorizeAdmin: ctx.authorizeAdmin,
  })(req, res);
}

export default withObservedRoute({
  route: "/api/bff/admin/fulfillment/shipments-overview",
  domain: "fulfillment",
  surface: "admin",
  risk: "mutation",
}, handler);
