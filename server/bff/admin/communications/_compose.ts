import type { VercelRequest, VercelResponse } from "../../../_lib/types/vercel.js";
import { sendBffError } from "../../../_lib/bff/response.js";
import { readProcessEnvironment } from "../../../_lib/observability/runtimeProvenance.js";
import {
  authorizeAdminBooleanWithUser,
  createAdminAuthClient,
  readBearerToken,
  type SupabaseAuthClient,
} from "../../../_lib/admin-domain/auth.js";
import { resolveAdminAuthBinding } from "../../../runtime/auth/adminAuthBinding.js";
import { resolveCommunicationsControlPlaneBinding } from "../../../runtime/communications/controlPlaneBinding.js";
import type { CommunicationControlPlanePort } from "../../../../src/domains/communications/ports.js";

/**
 * Composition root for Supabase-backed admin-communications BFF routes.
 *
 * Reads the injected environment, emits `INTERNAL` when unconfigured, and
 * returns the bearer-scoped auth client, gateway, and admin authorizer.
 */
export function composeCommunicationsSupabaseRoute<
  Env extends { url: string; anonKey: string },
  Gateway,
>(
  req: VercelRequest,
  res: VercelResponse,
  options: {
    readEnv: () => Env | null;
    createGateway: (env: Env, client: SupabaseAuthClient) => Gateway;
  },
): {
  accessToken: string | null;
  authClient: SupabaseAuthClient;
  gateway: Gateway;
  authorizeAdmin: () => Promise<boolean>;
} | null {
  const env = options.readEnv();
  if (!env) {
    sendBffError(res, "INTERNAL", "Supabase environment is not configured");
    return null;
  }
  const accessToken = readBearerToken(req);
  const authClient = createAdminAuthClient(env, accessToken);
  return {
    accessToken,
    authClient,
    gateway: options.createGateway(env, authClient),
    authorizeAdmin: () => authorizeAdminBooleanWithUser(authClient, accessToken, { allowedRoles: ["admin"] }),
  };
}

/**
 * Authorizes an admin operator via `resolveAdminAuthBinding` and runs `work`
 * inside `resolveCommunicationsControlPlaneBinding`.
 */
export async function withCommunicationsControlPlane(
  req: VercelRequest,
  res: VercelResponse,
  unavailableMessage: string,
  work: (controlPlane: CommunicationControlPlanePort) => Promise<void>,
  env: Record<string, string | undefined> = readProcessEnvironment(),
): Promise<void> {
  const accessToken = readBearerToken(req);
  const auth = resolveAdminAuthBinding(env);
  if (!auth.binding) {
    sendBffError(res, "UPSTREAM_UNAVAILABLE", "Admin authorization failed");
    return;
  }
  try {
    await auth.binding.run(accessToken, async (port) => {
      const authorization = await port.authorize(accessToken, { allowedRoles: ["admin"] });
      if (authorization.ok === false) {
        sendBffError(res, authorization.code, authorization.message);
        return;
      }
      const resolved = resolveCommunicationsControlPlaneBinding(env, {
        operatorId: authorization.principalId,
      });
      if (!resolved.binding) {
        sendBffError(res, "UPSTREAM_UNAVAILABLE", "Communications control plane unavailable");
        return;
      }
      await resolved.binding.run(work);
    });
  } catch {
    sendBffError(res, "UPSTREAM_UNAVAILABLE", unavailableMessage);
  }
}
