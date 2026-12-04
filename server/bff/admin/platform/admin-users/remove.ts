import type { DirectOperatorActionOptions } from "../../../../runtime/auth/operatorActionsBinding.js";
import { createAdminUserRemoveHandler } from "@openlup/platform/identity";
import { createAdminAuthClient } from "../../../../_lib/admin-domain/auth.js";
import { createSupabaseAdminUserRemovePort } from "../../../../adapters/supabase/adminUserActionPort.js";
import { createAdminUserActionRoute } from "../_compose.js";
import { authorizePlatformAdmin, readSupabaseEnv } from "../shared.js";

export function createRemoveHandler(options: DirectOperatorActionOptions = {}) {
  return createAdminUserActionRoute({
    route: "/api/bff/admin/platform/admin-users/remove",
    options,
    readEnv: readSupabaseEnv,
    createAuthClient: createAdminAuthClient,
    authorizeAdmin: authorizePlatformAdmin,
    selectDirectPort: (binding) => binding.removePort,
    createSupabasePort: (accessToken) => createSupabaseAdminUserRemovePort({ accessToken }),
    createHandler: createAdminUserRemoveHandler,
  });
}

export default createRemoveHandler();
