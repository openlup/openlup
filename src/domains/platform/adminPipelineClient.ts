import { createOperationsClients } from "@openlup/platform/operations";
import { requestBff, withBearerAuth, type BffRequestOptions } from "@/lib/bff/client";
import {
  adminPipelineDhlTrackingRefreshResponseSchema,
  type AdminPipelineDhlTrackingRefreshResponse,
} from "./contracts";

const REFRESH_PATH = "/api/bff/admin/platform/pipeline/dhl-tracking-refresh";

export const getAdminPipeline = createOperationsClients(requestBff).getAdminPipeline;

export function refreshAdminPipelineDhlTracking(
  accessToken: string,
  options: BffRequestOptions = {},
): Promise<AdminPipelineDhlTrackingRefreshResponse> {
  return requestBff(REFRESH_PATH, adminPipelineDhlTrackingRefreshResponseSchema, {
    ...withBearerAuth(accessToken, options),
    method: "POST",
    body: {},
  });
}
