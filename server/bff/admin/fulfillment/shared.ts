import { sendBffError, sendMethodNotAllowed } from "../../../_lib/bff/response.js";
import { withObservedRoute } from "../../../_lib/observability/route.js";
import type { VercelRequest, VercelResponse } from "../../../_lib/types/vercel.js";
import {
  authorizeAdminBooleanWithUser,
  createAdminAuthClient,
  createServiceRoleClient,
  readBearerToken,
  readSupabaseAdminAuthEnv,
  readSupabaseAdminServiceEnv,
  type AdminRole,
  type SupabaseAuthClient,
} from "../../../_lib/admin-domain/auth.js";

export interface FulfillmentAdminAuthContext {
  client: SupabaseAuthClient;
  accessToken: string | null;
}

export function createFulfillmentAdminAuthContext(req: VercelRequest): FulfillmentAdminAuthContext | null {
  const env = readSupabaseAdminAuthEnv();
  if (!env) return null;

  const accessToken = readBearerToken(req);
  return {
    client: createAdminAuthClient(env, accessToken),
    accessToken,
  };
}

export function authorizeFulfillmentAdmin(
  client: SupabaseAuthClient,
  accessToken: string | null,
  allowedRoles: readonly AdminRole[],
): Promise<boolean> {
  return authorizeAdminBooleanWithUser(client, accessToken, { allowedRoles });
}

export interface FulfillmentAdminServiceContext {
  authorizeAdmin: () => Promise<boolean>;
  serviceClient: SupabaseAuthClient;
}

export function createAuthorizedFulfillmentServiceContext(
  req: VercelRequest,
  allowedRoles: readonly AdminRole[],
): FulfillmentAdminServiceContext | null {
  const auth = createFulfillmentAdminAuthContext(req);
  const serviceEnv = readSupabaseAdminServiceEnv();
  if (!auth || !serviceEnv) return null;
  let authorizedClient: SupabaseAuthClient | null = null;
  const serviceClient = new Proxy({} as SupabaseAuthClient, {
    get(_target, prop) {
      if (!authorizedClient) {
        throw new Error("Fulfillment service client accessed before authorization");
      }
      const value = Reflect.get(authorizedClient, prop, authorizedClient);
      return typeof value === "function" ? value.bind(authorizedClient) : value;
    },
  });
  return {
    async authorizeAdmin() {
      const allowed = await authorizeFulfillmentAdmin(auth.client, auth.accessToken, allowedRoles);
      if (!allowed) return false;
      authorizedClient ??= createServiceRoleClient(serviceEnv) as unknown as SupabaseAuthClient;
      return true;
    },
    serviceClient,
  };
}

export async function refuseRetiredDirectDhlAction(
  req: VercelRequest,
  res: VercelResponse,
  options: {
    allowedRoles: readonly AdminRole[];
    reason: string;
    message: string;
  },
): Promise<void> {
  if (req.method !== "POST") {
    sendMethodNotAllowed(res, ["POST"]);
    return;
  }
  const auth = createFulfillmentAdminAuthContext(req);
  if (!auth) {
    sendBffError(res, "INTERNAL", "Supabase environment is not configured");
    return;
  }
  try {
    const authorized = await authorizeFulfillmentAdmin(auth.client, auth.accessToken, options.allowedRoles);
    if (!authorized) {
      sendBffError(res, "UNAUTHORIZED", "Unauthorized");
      return;
    }
  } catch {
    sendBffError(res, "UPSTREAM_UNAVAILABLE", "Admin authorization unavailable");
    return;
  }
  sendBffError(res, "NOT_FOUND", options.message, {
    details: { reason: options.reason },
  });
}

export function createRetiredDhlRoute(options: {
  route: string;
  reason: string;
  message: string;
  allowedRoles?: readonly AdminRole[];
}): (req: VercelRequest, res: VercelResponse) => Promise<void> {
  const allowedRoles = options.allowedRoles ?? ["admin", "distributor"];
  return withObservedRoute(
    {
      route: options.route,
      domain: "fulfillment",
      surface: "admin",
      risk: "provider",
    },
    (req, res) =>
      refuseRetiredDirectDhlAction(req, res, {
        allowedRoles,
        reason: options.reason,
        message: options.message,
      }),
  );
}
