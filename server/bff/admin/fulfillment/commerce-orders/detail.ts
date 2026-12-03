import { createAdminCommerceFulfillmentOrderDetailHandler } from "../../../../domains/fulfillment/commerceFulfillmentHandlers.js";
import { composeAdminCommerceFulfillmentRoute } from "./_compose.js";

export default composeAdminCommerceFulfillmentRoute({
  route: "/api/bff/admin/fulfillment/commerce-orders/detail",
  selectPort: (gateway) => gateway.readPort,
  createHandler: createAdminCommerceFulfillmentOrderDetailHandler,
});
