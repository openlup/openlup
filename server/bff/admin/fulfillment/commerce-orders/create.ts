import { createAdminCommerceFulfillmentCreateOrderHandler } from "../../../../domains/fulfillment/commerceFulfillmentHandlers.js";
import { composeAdminCommerceFulfillmentRoute } from "./_compose.js";

export default composeAdminCommerceFulfillmentRoute({
  route: "/api/bff/admin/fulfillment/commerce-orders/create",
  selectPort: (gateway) => gateway.mutationPort,
  createHandler: createAdminCommerceFulfillmentCreateOrderHandler,
});
