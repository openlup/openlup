import { withObservedRoute } from "../../../_lib/observability/route.js";
import type { VercelRequest, VercelResponse } from "../../../_lib/types/vercel.js";
import { createAdminPlatformMeHandler } from "@openlup/platform/identity";
import {
  authenticateSupabasePlatformUser,
  createSupabaseAdminPlatformPort,
} from "../../../adapters/supabase/platform/adminPlatformPort.js";
import { withPlatformActorGateway } from "./_compose.js";
import { createPlatformActorDataGateway } from "./shared.js";

function handler(req: VercelRequest, res: VercelResponse): Promise<void> {
  return withPlatformActorGateway(req, res, createPlatformActorDataGateway, ({ client, accessToken, responseRequestId }) =>
    createAdminPlatformMeHandler({
      responseRequestId,
      platformPort: createSupabaseAdminPlatformPort(client as never),
      authenticateUser: () => authenticateSupabasePlatformUser(client as never, accessToken),
    })(req, res),
  );
}

export default withObservedRoute({
  route: "/api/bff/admin/platform/me",
  domain: "platform",
  surface: "admin",
  risk: "mutation",
}, handler);
