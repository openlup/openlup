import { withObservedRoute } from "../../../_lib/observability/route.js";
import type { VercelRequest, VercelResponse } from "../../../_lib/types/vercel.js";
import { sendBffError, sendMethodNotAllowed } from "../../../_lib/bff/response.js";
import { createCommunicationsSendEmailHandler } from "../../../domains/communications/sendEmailHandler.js";
import {
  authorizeAdminBooleanWithUser,
  createAdminAuthClient,
  readBearerToken,
  readSupabaseAdminAuthEnv,
} from "../../../_lib/admin-domain/auth.js";
import { resolveBundleId } from "../../../domains/platform-runtime/platformKernel.js";
import { withCommunicationsControlPlane } from "./_compose.js";

async function handler(req: VercelRequest, res: VercelResponse): Promise<void> {
  if (req.method !== "POST") {
    sendMethodNotAllowed(res, ["POST"]);
    return;
  }
  if (resolveBundleId(process.env) === "node-postgres") {
    await withCommunicationsControlPlane(
      req,
      res,
      "Communications send-email request failed",
      (sendPort) => createCommunicationsSendEmailHandler({ sendPort, authorizeAdmin: async () => true })(req, res),
    );
    return;
  }
  const env = readSupabaseAdminAuthEnv();
  if (!env) {
    sendBffError(res, "INTERNAL", "Supabase environment is not configured");
    return;
  }

  const accessToken = readBearerToken(req);
  const client = createAdminAuthClient(env, accessToken);

  if (!(await authorizeAdminBooleanWithUser(client, accessToken, { allowedRoles: ["admin"] }))) {
    sendBffError(res, "UNAUTHORIZED", "Admin session required");
    return;
  }

  // The managed route was exclusively composed with the tester-template
  // binding. Reject after authorization and before that binding or any send
  // port can be constructed. The node-postgres communications route above is
  // intentionally untouched because it can serve neutral use cases.
  sendBffError(res, "NOT_FOUND", "Tester programme email is no longer available");
}

export default withObservedRoute({
  route: "/api/bff/admin/communications/send-email",
  domain: "communications",
  surface: "admin",
  risk: "provider",
}, handler);
