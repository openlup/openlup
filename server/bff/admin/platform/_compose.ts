import type { PlatformAdminAuthorizationResult } from "../../../domains/platform/adminAuth.js";
import { readObservedResponseContext } from "../../../_lib/observability/requestContext.js";
import { readProcessEnvironment } from "../../../_lib/observability/runtimeProvenance.js";
import { withObservedRoute } from "../../../_lib/observability/route.js";
import type { VercelRequest, VercelResponse } from "../../../_lib/types/vercel.js";
import { sendBffError } from "../../../_lib/bff/response.js";
import {
  createDirectOperatorActionsBinding,
  type DirectOperatorActionOptions,
} from "../../../runtime/auth/operatorActionsBinding.js";
import { readBearerToken, type createPlatformActorDataGateway } from "./shared.js";

type DirectOperatorActionsBinding = ReturnType<typeof createDirectOperatorActionsBinding>;

export function observedResponseRequestId(res: VercelResponse): string | undefined {
  return readObservedResponseContext(res)?.requestId;
}

/**
 * Runs a platform admin BFF handler inside the bearer-scoped actor data gateway.
 */
export function withPlatformActorGateway(
  req: VercelRequest,
  res: VercelResponse,
  createGateway: typeof createPlatformActorDataGateway,
  run: (ctx: {
    client: unknown;
    accessToken: string | null;
    responseRequestId: typeof observedResponseRequestId;
  }) => Promise<void>,
): Promise<void> {
  const accessToken = readBearerToken(req);
  const gateway = createGateway(accessToken);
  if (!gateway) {
    sendBffError(res, "INTERNAL", "Supabase environment is not configured");
    return Promise.resolve();
  }
  return gateway.asActor({ role: "authenticated" }, (client) =>
    run({ client, accessToken, responseRequestId: observedResponseRequestId }),
  );
}

/**
 * Composition root for admin-user invite/remove BFF routes across both bundles.
 */
export function createAdminUserActionRoute<Port, AuthClient>(config: {
  route: string;
  options: DirectOperatorActionOptions;
  readEnv: () => { url: string; anonKey: string } | null;
  createAuthClient: (env: { url: string; anonKey: string }, accessToken: string | null) => AuthClient;
  authorizeAdmin: (client: AuthClient, accessToken: string | null) => Promise<PlatformAdminAuthorizationResult>;
  selectDirectPort: (binding: DirectOperatorActionsBinding) => Port;
  createSupabasePort: (accessToken: string | null) => Port;
  createHandler: (deps: {
    responseRequestId: (res: VercelResponse) => string | undefined;
    settingsPort: Port;
    authorizeAdmin: () => Promise<PlatformAdminAuthorizationResult>;
  }) => (req: VercelRequest, res: VercelResponse) => Promise<void>;
}) {
  return withObservedRoute(
    { route: config.route, domain: "platform", surface: "admin", risk: "mutation" },
    async function handler(req: VercelRequest, res: VercelResponse): Promise<void> {
      const routeEnv = readProcessEnvironment();
      if (routeEnv.PLATFORM_BUNDLE === "node-postgres") {
        let binding: DirectOperatorActionsBinding | undefined;
        try {
          binding = createDirectOperatorActionsBinding(routeEnv, readBearerToken(req), config.options);
          return await config.createHandler({
            responseRequestId: observedResponseRequestId,
            settingsPort: config.selectDirectPort(binding),
            authorizeAdmin: binding.authorizeAdmin,
          })(req, res);
        } catch {
          sendBffError(res, "UPSTREAM_UNAVAILABLE", "Operator action unavailable");
        } finally {
          await binding?.close();
        }
        return;
      }

      const env = config.readEnv();
      if (!env) {
        sendBffError(res, "INTERNAL", "Supabase environment is not configured");
        return;
      }

      const accessToken = readBearerToken(req);
      const client = config.createAuthClient(env, accessToken);
      return config.createHandler({
        responseRequestId: observedResponseRequestId,
        settingsPort: config.createSupabasePort(accessToken),
        authorizeAdmin: () => config.authorizeAdmin(client, accessToken),
      })(req, res);
    },
  );
}
