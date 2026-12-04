import { withObservedRoute } from "../../../_lib/observability/route.js";
import type { VercelRequest, VercelResponse } from "../../../_lib/types/vercel.js";
import { createAdminPipelineReadHandler } from "../../../domains/platform/adminPipelineHandlers.js";
import { createSupabaseAdminPipelinePort } from "../../../adapters/supabase/platform/adminPipelinePort.js";
import { withPlatformActorGateway } from "./_compose.js";
import { authorizePlatformAdmin, createPlatformActorDataGateway } from "./shared.js";

function handler(req: VercelRequest, res: VercelResponse): Promise<void> {
  return withPlatformActorGateway(req, res, createPlatformActorDataGateway, ({ client, accessToken }) =>
    createAdminPipelineReadHandler({
      pipelinePort: createSupabaseAdminPipelinePort(client as never),
      authorizeAdmin: () =>
        authorizePlatformAdmin(client as Parameters<typeof authorizePlatformAdmin>[0], accessToken),
    })(req, res),
  );
}

export default withObservedRoute({
  route: "/api/bff/admin/platform/pipeline",
  domain: "platform",
  surface: "admin",
  risk: "mutation",
}, handler);
