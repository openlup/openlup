import { requestBff, withBearerAuth, type BffRequestOptions } from "@/lib/bff/client";
import {
  adminPlatformMeResponseSchema,
  type AdminPlatformMeResponse,
} from "./adminIdentityResponses";

const PATH = "/api/bff/admin/platform/me";

export function getAdminPlatformMe(
  accessToken: string,
  options: BffRequestOptions = {},
): Promise<AdminPlatformMeResponse> {
  return requestBff(PATH, adminPlatformMeResponseSchema, {
    ...withBearerAuth(accessToken, options),
    method: "GET",
  });
}
