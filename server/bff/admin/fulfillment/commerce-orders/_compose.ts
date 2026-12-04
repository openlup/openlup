import { withObservedRoute } from "../../../../_lib/observability/route.js";
import type { VercelRequest, VercelResponse } from "../../../../_lib/types/vercel.js";
import { sendBffError } from "../../../../_lib/bff/response.js";
import { createSupabaseAdminCommerceFulfillmentGateway } from "../../../../adapters/supabase/adminCommerceFulfillmentGateway.js";
import {
  authorizeCommerceFulfillmentAdminWithUser,
  createAdminAuthClient,
  readBearerToken,
  readSupabaseAdminCommerceFulfillmentEnv,
} from "./shared.js";

type AdminCommerceFulfillmentGateway = ReturnType<typeof createSupabaseAdminCommerceFulfillmentGateway>;
type AdminCommerceFulfillmentGatewayOptions = Parameters<typeof createSupabaseAdminCommerceFulfillmentGateway>[1];
type AdminAuthorizer = () => ReturnType<typeof authorizeCommerceFulfillmentAdminWithUser>;

export function composeAdminCommerceFulfillmentRoute<Port>(options: {
  route: string;
  featureFlags?: readonly string[];
  gatewayOptions?: () => AdminCommerceFulfillmentGatewayOptions;
  selectPort: (gateway: AdminCommerceFulfillmentGateway) => Port;
  createHandler: (deps: {
    fulfillmentPort: Port;
    authorizeAdmin: AdminAuthorizer;
  }) => (req: VercelRequest, res: VercelResponse) => Promise<void>;
}) {
  function handler(req: VercelRequest, res: VercelResponse): Promise<void> {
    const env = readSupabaseAdminCommerceFulfillmentEnv();
    if (!env) {
      sendBffError(res, "UPSTREAM_UNAVAILABLE", "Admin commerce fulfillment is not configured");
      return Promise.resolve();
    }

    const accessToken = readBearerToken(req);
    const authClient = createAdminAuthClient(env, accessToken);
    const gateway = createSupabaseAdminCommerceFulfillmentGateway(env, options.gatewayOptions?.());

    return options.createHandler({
      fulfillmentPort: options.selectPort(gateway),
      authorizeAdmin: () => authorizeCommerceFulfillmentAdminWithUser(authClient, accessToken),
    })(req, res);
  }

  return withObservedRoute({
    route: options.route,
    domain: "fulfillment",
    surface: "admin",
    risk: "mutation",
    ...(options.featureFlags ? { featureFlags: [...options.featureFlags] } : {}),
  }, handler);
}
