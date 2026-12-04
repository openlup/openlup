import { withObservedRoute } from "../../../../_lib/observability/route.js";
import type { VercelRequest, VercelResponse } from "../../../../_lib/types/vercel.js";
import { createAdminUserRoleUpdateHandler } from "@openlup/platform/identity";
import { createSupabaseAdminSettingsPort } from "../../../../adapters/supabase/platform/adminSettingsPort.js";
import { withPlatformActorGateway } from "../_compose.js";
import { authorizePlatformAdmin, createPlatformActorDataGateway } from "../shared.js";

function handler(req: VercelRequest, res: VercelResponse): Promise<void> {
  return withPlatformActorGateway(req, res, createPlatformActorDataGateway, ({ client, accessToken, responseRequestId }) =>
    createAdminUserRoleUpdateHandler({
      responseRequestId,
      settingsPort: createSupabaseAdminSettingsPort(client as never),
      authorizeAdmin: () =>
        authorizePlatformAdmin(client as Parameters<typeof authorizePlatformAdmin>[0], accessToken),
    })(req, res),
  );
}

export default withObservedRoute({
  route: "/api/bff/admin/platform/admin-users/role",
  domain: "platform",
  surface: "admin",
  risk: "mutation",
}, handler);
