import { withObservedRoute } from "../../../../_lib/observability/route.js";
import type { VercelRequest, VercelResponse } from "../../../../_lib/types/vercel.js";
import { sendBffError, sendMethodNotAllowed } from "../../../../_lib/bff/response.js";
import { createAdminSurveyResponsesHandler } from "../../../../domains/marketing/research/adminSurveyResponsesHandler.js";
import {
  createSupabaseAdminSurveyResponsesPort,
  type AdminSurveyResponsesSupabaseClient,
} from "../../../../adapters/supabase/marketing/adminSurveyResponsesPort.js";
import {
  handleAcquisitionSurveyList,
  isDirectAcquisitionEvidenceBundle,
} from "../../../marketing/research/acquisitionEvidenceDirect.js";
import { createAdminAuthClient, readBearerToken, readSupabaseAdminAuthEnv } from "../../../../_lib/admin-domain/auth.js";
import { authorizeManagedAdminRead, maskEmail, maskPhone, withMachineJsonMask, wrapMachineReadAudit } from "../../../../_lib/admin-domain/agentCustomerReadGuard.js";
import type { MarketingResearchJson } from "@openlup/core/marketing/research";

async function handler(req: VercelRequest, res: VercelResponse): Promise<void> {
  if (isDirectAcquisitionEvidenceBundle()) {
    if ((Array.isArray(req.query.view) ? req.query.view[0] : req.query.view) === "acquisition_survey_v1") {
      return handleAcquisitionSurveyList(req, res);
    }
    sendBffError(res, "NOT_FOUND", "Acquisition survey view unavailable");
    return;
  }
  if (req.method !== "GET") {
    sendMethodNotAllowed(res, ["GET"]);
    return;
  }
  const env = readSupabaseAdminAuthEnv();
  if (!env) {
    sendBffError(res, "INTERNAL", "Supabase environment is not configured");
    return;
  }

  const client = createAdminAuthClient(env, readBearerToken(req));
  const actor = await authorizeManagedAdminRead(client, readBearerToken(req), res);
  if (!actor) return;
  const basePort = createSupabaseAdminSurveyResponsesPort(client as unknown as AdminSurveyResponsesSupabaseClient);
  const readPort = {
    getAdminSurveyResponses: wrapMachineReadAudit(actor.isMachineActor, undefined, "/api/bff/admin/marketing/research/survey-responses", (r: Parameters<typeof basePort.getAdminSurveyResponses>[0]) => basePort.getAdminSurveyResponses(r), () => actor.userId, (r) => r, (out) => out.rows.map((r) => r.id)),
  };
  return createAdminSurveyResponsesHandler({ readPort, authorizeAdmin: async () => true })(
    req,
    withMachineJsonMask(res, actor.isMachineActor, (data: { rows: Array<{ response_data: MarketingResearchJson }> }) => ({
      ...data,
      rows: data.rows.map((row) => ({ ...row, response_data: maskSurveyJsonPii(row.response_data) })),
    })),
  );
}

function maskSurveyJsonPii(value: MarketingResearchJson): MarketingResearchJson {
  if (Array.isArray(value)) return value.map(maskSurveyJsonPii);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value).flatMap(([k, v]) => v === undefined ? [] : [[k,
      typeof v === "string" && /email/i.test(k) ? (maskEmail(v) ?? "[redacted]")
        : typeof v === "string" && /phone|tel/i.test(k) ? maskPhone(v)
        : maskSurveyJsonPii(v)]]),
  ) as MarketingResearchJson;
}

export default withObservedRoute({
  route: "/api/bff/admin/marketing/research/survey-responses",
  domain: "marketing",
  surface: "admin",
  risk: "read",
  featureFlags: ["COMMERCE_AGENT_CUSTOMER_READ_ENABLED"],
}, handler);
