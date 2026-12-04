import { createAdminCommerceFulfillmentTrackingEventHandler } from "../../../../domains/fulfillment/commerceFulfillmentHandlers.js";
import { composeAdminCommerceFulfillmentRoute } from "./_compose.js";

export default composeAdminCommerceFulfillmentRoute({
  route: "/api/bff/admin/fulfillment/commerce-orders/record-tracking-event",
  selectPort: (gateway) => gateway.mutationPort,
  createHandler: createAdminCommerceFulfillmentTrackingEventHandler,
});
