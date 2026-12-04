import { requestBff, withBearerAuth, type BffRequestOptions } from "@/lib/bff/client";
import {
  adminCommunicationPermissionsReadResponseSchema,
  updateAdminCommunicationPermissionResponseSchema,
  type AdminCommunicationPermissionsReadResponse,
  type UpdateAdminCommunicationPermissionRequest,
  type UpdateAdminCommunicationPermissionResponse,
} from "./contracts";

const PATH = "/api/bff/admin/communications/permissions";

export function getAdminCommunicationPermissions(
  accessToken: string,
  email: string,
  options: BffRequestOptions = {},
): Promise<AdminCommunicationPermissionsReadResponse> {
  return requestBff(
    `${PATH}?${new URLSearchParams({ email }).toString()}`,
    adminCommunicationPermissionsReadResponseSchema,
    {
      ...withBearerAuth(accessToken, options),
      method: "GET",
    },
  );
}

export function updateAdminCommunicationPermission(
  accessToken: string,
  request: UpdateAdminCommunicationPermissionRequest,
  options: BffRequestOptions = {},
): Promise<UpdateAdminCommunicationPermissionResponse> {
  return requestBff(PATH, updateAdminCommunicationPermissionResponseSchema, {
    ...withBearerAuth(accessToken, options),
    method: "PATCH",
    body: request,
  });
}
