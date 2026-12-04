import { requestBff, withBearerAuth, type BffRequestOptions } from "@/lib/bff/client";
import {
  adminClientsPortableSummaryResponseSchema,
  type AdminClientsPortableSummaryResponse,
} from "./portableContracts";

export function getAdminClientsSummary(
  accessToken: string,
  options: BffRequestOptions = {},
): Promise<AdminClientsPortableSummaryResponse> {
  return requestBff(
    "/api/bff/admin/clients/summary",
    adminClientsPortableSummaryResponseSchema,
    {
      ...withBearerAuth(accessToken, options),
      method: "GET",
    },
  );
}
