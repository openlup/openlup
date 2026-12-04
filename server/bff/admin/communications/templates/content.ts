import { withObservedRoute } from "../../../../_lib/observability/route.js";
import type { VercelRequest, VercelResponse } from "../../../../_lib/types/vercel.js";
import { createCommunicationsAdminTemplateContentHandler } from "../../../../domains/communications/adminTemplatesHandler.js";
import { createSupabaseCommunicationsActorGateway } from "../../../../adapters/supabase/communicationsGateway.js";
import { readSupabaseAdminAuthEnv } from "../../../../_lib/admin-domain/auth.js";
import { composeCommunicationsSupabaseRoute } from "../_compose.js";

async function handler(req: VercelRequest, res: VercelResponse): Promise<void> {
  const ctx = composeCommunicationsSupabaseRoute(req, res, {
    readEnv: readSupabaseAdminAuthEnv,
    createGateway: (_env, client) => createSupabaseCommunicationsActorGateway(client),
  });
  if (!ctx) return;
  const templatesPort = ctx.gateway.templatesPort();

  return createCommunicationsAdminTemplateContentHandler({
    readPort: templatesPort,
    writePort: templatesPort,
    authorizeAdmin: ctx.authorizeAdmin,
  })(req, res);
}

export default withObservedRoute({
  route: "/api/bff/admin/communications/templates/content",
  domain: "communications",
  surface: "admin",
  risk: "mutation",
}, handler);
