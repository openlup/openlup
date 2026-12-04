import type { VercelRequest, VercelResponse } from "../../../_lib/types/vercel.js";
import { sendBffError } from "../../../_lib/bff/response.js";
import {
  accountingMutationsEnabled,
  authorizeAccountingAdminWithUser,
  createAdminAuthClient,
  readBearerToken,
  readSupabaseAdminAccountingEnv,
} from "./shared.js";

type AccountingEnv = NonNullable<ReturnType<typeof readSupabaseAdminAccountingEnv>>;

/**
 * Composition root for admin-accounting BFF routes.
 *
 * Reads the admin accounting environment, enforces the optional mutation flag,
 * and constructs the bearer-scoped auth client alongside the injected gateway.
 */
export function composeAdminAccounting<Gateway>(
  req: VercelRequest,
  res: VercelResponse,
  createGateway: (env: AccountingEnv) => Gateway,
  options: { requireMutations?: boolean } = {},
): {
  gateway: Gateway;
  authorizeAdmin: () => ReturnType<typeof authorizeAccountingAdminWithUser>;
  mutationsEnabled: typeof accountingMutationsEnabled;
} | null {
  const env = readSupabaseAdminAccountingEnv();
  if (!env) {
    sendBffError(
      res,
      "UPSTREAM_UNAVAILABLE",
      options.requireMutations ? "Accounting environment is not configured" : "Admin accounting is not configured",
    );
    return null;
  }
  if (options.requireMutations && !accountingMutationsEnabled()) {
    sendBffError(res, "FORBIDDEN", "Accounting mutations are not enabled");
    return null;
  }
  const accessToken = readBearerToken(req);
  const authClient = createAdminAuthClient(env, accessToken);
  return {
    gateway: createGateway(env),
    authorizeAdmin: () => authorizeAccountingAdminWithUser(authClient, accessToken),
    mutationsEnabled: accountingMutationsEnabled,
  };
}
