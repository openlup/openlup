import { createAdminCommerceFulfillmentCancelOrderHandler } from "../../../../domains/fulfillment/commerceFulfillmentHandlers.js";
import { composeAdminCommerceFulfillmentRoute } from "./_compose.js";

export default composeAdminCommerceFulfillmentRoute({
  route: "/api/bff/admin/fulfillment/commerce-orders/cancel",
  selectPort: (gateway) => gateway.mutationPort,
  createHandler: createAdminCommerceFulfillmentCancelOrderHandler,
});
