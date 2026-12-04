import { requestBff, withBearerAuth, type BffRequestOptions } from "../../lib/bff/client";
import {
  adminRiskCaseDecisionResponseSchema,
  adminRiskCaseDetailResponseSchema,
  adminRiskCasesListResponseSchema,
  type AdminRiskCaseDecisionRequest,
  type AdminRiskCaseDecisionResponse,
  type AdminRiskCaseDetailResponse,
  type AdminRiskCasesListRequest,
  type AdminRiskCasesListResponse,
} from "./contracts";

export function getAdminRiskCases(
  accessToken: string,
  request: AdminRiskCasesListRequest,
  options: BffRequestOptions = {},
): Promise<AdminRiskCasesListResponse> {
  return requestBff(
    `/api/bff/admin/risk/cases?${new URLSearchParams(toQuery(request))}`,
    adminRiskCasesListResponseSchema,
    withBearerAuth(accessToken, options),
  );
}

export function getAdminRiskCaseDetail(
  accessToken: string,
  caseId: string,
  options: BffRequestOptions = {},
): Promise<AdminRiskCaseDetailResponse> {
  return requestBff(
    `/api/bff/admin/risk/cases/detail?${new URLSearchParams({ caseId })}`,
    adminRiskCaseDetailResponseSchema,
    withBearerAuth(accessToken, options),
  );
}

export function decideAdminRiskCase(
  accessToken: string,
  request: AdminRiskCaseDecisionRequest,
  options: BffRequestOptions = {},
): Promise<AdminRiskCaseDecisionResponse> {
  return requestBff("/api/bff/admin/risk/cases/decision", adminRiskCaseDecisionResponseSchema, {
    ...withBearerAuth(accessToken, options),
    method: "POST",
    body: request,
  });
}

function toQuery(request: AdminRiskCasesListRequest): Record<string, string> {
  return Object.fromEntries(
    Object.entries(request)
      .filter(([, value]) => value !== undefined && value !== null && value !== "")
      .map(([key, value]) => [key, String(value)]),
  );
}
