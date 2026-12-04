import { createRetiredDhlRoute } from "./shared.js";

export default createRetiredDhlRoute({
  route: "/api/bff/admin/fulfillment/dhl-cleanup",
  reason: "direct_dhl_remote_cleanup_retired",
  message: "Standalone DHL remote cleanup is retired",
});
