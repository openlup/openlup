async function lookupAuthUserByEmailRpc(rawClient: unknown, email: string): Promise<{ handled: true; user: { id: string; email?: string } | null } | { handled: false }> {
  const rpc = (rawClient as { rpc?: (fn: string, args: Record<string, unknown>) => PromiseLike<{ data: unknown; error: unknown }> }).rpc;
  if (typeof rpc !== "function") return { handled: false };
  const { data, error } = await rpc.call(rawClient, "identity_find_auth_user_by_email", { p_email: email });
  if (error) {
    const e = error as { code?: unknown; message?: unknown };
    if (e.code === "PGRST202" || e.code === "42883" || /could not find the function|does not exist/i.test(String(e.message ?? ""))) return { handled: false };
    throw error;
  }
  if (!data) return { handled: true, user: null };
  if (typeof data === "string") return { handled: true, user: { id: data, email } };
  const row = (Array.isArray(data) ? data[0] : data) as { id?: unknown; email?: unknown } | undefined;
  return { handled: true, user: row && typeof row.id === "string" ? { id: row.id, email: typeof row.email === "string" ? row.email : email } : null };
}
import type { EmailTrustPolicy } from "./emailTrustPolicy.js";
import type { ManagedIdentityClient, ManagedIdentityRow, ManagedIdentityUser } from "./managedClient.js";
import type { ClientAuthLinkStore } from "./ports.js";
export function createSupabaseClientAuthLinkStore(rawClient: unknown, emailTrustPolicy: EmailTrustPolicy): ClientAuthLinkStore {
  const client = rawClient as ManagedIdentityClient;
  return {
    emailTrustPolicy,
    async findClientByEmail(email) {
      const rows = await findManagedContactsByEmail(client, email, true);
      const row = rows[0];
      if (!row) return null;
      return { id: row.id, authUserId: row.auth_user_id ?? null };
    },

    async findAuthUserIdByEmail(email) {
      const normalizedEmail = email.trim().toLowerCase();
      const viaRpc = await lookupAuthUserByEmailRpc(client, normalizedEmail);
      if (viaRpc.handled) return viaRpc.user?.id ?? null;
      const perPage = 1000;
      const maxUsers = 5000;
      let page = 1;
      let scanned = 0;

      while (scanned < maxUsers) {
        const { data, error } = await client.auth.admin.listUsers({ page, perPage });
        if (error) throw error;
        const users: ManagedIdentityUser[] = data.users;
        const match = users.find(
          (u) => (u.email ?? "").trim().toLowerCase() === normalizedEmail,
        );
        if (match) return match.id;
        scanned += users.length;
        const nextPage = "nextPage" in data ? data.nextPage : null;
        if (!nextPage) return null;
        page = nextPage;
      }

      throw new Error("auth_user_lookup_cap_exceeded");
    },

    async findAuthUserEmailById(authUserId) {
      const { data, error } = await client.auth.admin.getUserById(authUserId);
      if (error) throw error;
      return data.user?.email ?? null;
    },

    async createAuthUser(email) {
      const { data, error } = await client.auth.admin.createUser({
        email,
        email_confirm: false,
      });
      if (error && isAlreadyRegistered(error)) return null;
      if (error) throw error;
      if (!data.user) throw new Error("createUser returned no user");
      return data.user.id;
    },

    async findAdminIdentity(authUserId) {
      const { data, error } = await client
        .from("admin_users")
        .select("id, is_machine_actor")
        .eq("id", authUserId)
        .maybeSingle();
      if (error) throw error;
      if (!data) return null;
      return { isMachineActor: data.is_machine_actor !== false };
    },

    async setClientAuthUserId(clientId, authUserId) {
      const { data, error } = await client
        .from("clients")
        .update({ auth_user_id: authUserId })
        .eq("id", clientId)
        .is("auth_user_id", null)
        .select("auth_user_id")
        .maybeSingle();
      if (error) throw error;
      if (data?.auth_user_id === authUserId) {
        return { ok: true, alreadyLinked: false };
      }

      const { data: current, error: currentError } = await client
        .from("clients")
        .select("auth_user_id")
        .eq("id", clientId)
        .maybeSingle();
      if (currentError) throw currentError;
      if (current?.auth_user_id === authUserId) {
        return { ok: true, alreadyLinked: true };
      }
      return {
        ok: false,
        code: "CLIENT_AUTH_LINK_CONFLICT",
        existingAuthUserId: current?.auth_user_id ?? null,
      };
    },
  };
}


function isAlreadyRegistered(error: unknown): boolean {
  const failure = (error ?? {}) as { code?: unknown; status?: unknown; message?: unknown };
  if (failure.code === "email_exists" || failure.code === "user_already_exists") return true;
  return failure.status === 422 && typeof failure.message === "string"
    && /already (been )?registered/i.test(failure.message);
}

async function findManagedContactsByEmail(
  client: ManagedIdentityClient,
  email: string,
  oldestFirst: boolean,
): Promise<ManagedIdentityRow[]> {
  const normalized = email.trim().toLowerCase();
  // Escaping bounds the database prefilter; Unicode regex folding can still
  // widen it, so only exact normalized addresses may cross this boundary.
  let query = client.from("clients")
    .select("id, email, auth_user_id")
    .filter("email", "imatch", `^${normalized.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&")}$`);
  if (oldestFirst) query = query.order("created_at", { ascending: true });
  const { data, error } = await query.limit(10);
  if (error) throw error;
  return (data ?? []).filter((row) => row.email?.trim().toLowerCase() === normalized);
}
