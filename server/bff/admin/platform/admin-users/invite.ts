import type { DirectOperatorActionOptions } from "../../../../runtime/auth/operatorActionsBinding.js";
import { createAdminUserInviteHandler } from "@openlup/platform/identity";
import { createAdminAuthClient } from "../../../../_lib/admin-domain/auth.js";
import { createSupabaseAdminUserInvitePort } from "../../../../adapters/supabase/adminUserActionPort.js";
import { createAdminUserActionRoute } from "../_compose.js";
import { authorizePlatformAdmin, readSupabaseEnv } from "../shared.js";

export function createInviteHandler(options: DirectOperatorActionOptions = {}) {
  return createAdminUserActionRoute({
    route: "/api/bff/admin/platform/admin-users/invite",
    options,
    readEnv: readSupabaseEnv,
    createAuthClient: createAdminAuthClient,
    authorizeAdmin: authorizePlatformAdmin,
    selectDirectPort: (binding) => binding.invitePort,
    createSupabasePort: (accessToken) => createSupabaseAdminUserInvitePort({ accessToken }),
    createHandler: createAdminUserInviteHandler,
  });
}

export default createInviteHandler();
