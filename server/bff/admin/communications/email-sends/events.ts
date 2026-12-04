import { withObservedRoute } from "../../../../_lib/observability/route.js";
import type { VercelRequest, VercelResponse } from "../../../../_lib/types/vercel.js";
import { createCommunicationsAdminEmailSendEventsHandler } from "../../../../domains/communications/adminEmailSendsHandler.js";
import { createSupabaseAdminCommunicationsGateway } from "../../../../adapters/supabase/communicationsGateway.js";
import { readSupabaseAdminServiceEnv } from "../../../../_lib/admin-domain/auth.js";
import { composeCommunicationsSupabaseRoute } from "../_compose.js";

async function handler(req: VercelRequest, res: VercelResponse): Promise<void> {
  const ctx = composeCommunicationsSupabaseRoute(req, res, {
    readEnv: readSupabaseAdminServiceEnv,
    createGateway: (env) => createSupabaseAdminCommunicationsGateway(env),
  });
  if (!ctx) return;

  return createCommunicationsAdminEmailSendEventsHandler({
    readPort: ctx.gateway.emailSendsReadPort(),
    authorizeAdmin: ctx.authorizeAdmin,
  })(req, res);
}

export default withObservedRoute({
  route: "/api/bff/admin/communications/email-sends/events",
  domain: "communications",
  surface: "admin",
  risk: "mutation",
}, handler);
