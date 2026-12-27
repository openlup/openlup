import { createServiceRoleClient } from "./auth.js";

/**
 * Constructs a deferred service-role client proxy that materializes only after
 * the provided authorization callback returns `true`. Any access prior to
 * authorization fails closed.
 */
export function createAuthorizedServiceRoleClient<TClient extends object>(
  authorize: () => Promise<boolean>,
  serviceEnv: { url: string; serviceRoleKey: string },
  errorMessage = "Fulfillment service client accessed before authorization",
): {
  authorize: () => Promise<boolean>;
  client: TClient;
} {
  let authorizedClient: TClient | null = null;
  const client = new Proxy({} as TClient, {
    get(_target, prop) {
      if (!authorizedClient) {
        throw new Error(errorMessage);
      }
      const value = Reflect.get(authorizedClient, prop, authorizedClient);
      return typeof value === "function" ? value.bind(authorizedClient) : value;
    },
  });
  return {
    async authorize() {
      const allowed = await authorize();
      if (!allowed) return false;
      authorizedClient ??= createServiceRoleClient(serviceEnv) as unknown as TClient;
      return true;
    },
    client,
  };
}
