import { createAdminCommerceFulfillmentOrdersListHandler } from "../../../domains/fulfillment/commerceFulfillmentHandlers.js";
import { composeAdminCommerceFulfillmentRoute } from "./commerce-orders/_compose.js";

export default composeAdminCommerceFulfillmentRoute({
  route: "/api/bff/admin/fulfillment/commerce-orders",
  selectPort: (gateway) => gateway.readPort,
  createHandler: createAdminCommerceFulfillmentOrdersListHandler,
});
