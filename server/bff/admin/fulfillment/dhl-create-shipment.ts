import { createRetiredDhlRoute } from "./shared.js";

export default createRetiredDhlRoute({
  route: "/api/bff/admin/fulfillment/dhl-create-shipment",
  reason: "direct_dhl_new_intake_retired",
  message: "New standalone DHL fulfillment is retired",
});
