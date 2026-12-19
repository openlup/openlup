import { withObservedRoute } from "../../../../_lib/observability/route.js";
import type { VercelRequest, VercelResponse } from "../../../../_lib/types/vercel.js";
import { sendBffError, sendMethodNotAllowed } from "../../../../_lib/bff/response.js";
import { readBearerToken, readSupabaseAdminAuthEnv, createAdminAuthClient } from "../../../../_lib/admin-domain/auth.js";
import { authorizeManagedAdminRead, maskEmail, maskPhone, withMachineJsonMask, wrapMachineReadAudit } from "../../../../_lib/admin-domain/agentCustomerReadGuard.js";
import { createAdminPrelaunchLeadsHandler } from "../../../../domains/marketing/prelaunch/adminPrelaunchLeadsHandler.js";
import {
  createSupabaseAdminPrelaunchLeadsPort,
  type AdminPrelaunchSupabaseClient,
} from "../../../../adapters/supabase/marketing/adminPrelaunchLeadsPort.js";
import {
  createPrelaunchAcquisitionListHandler,
  isDirectPrelaunchAcquisitionBundle,
  isPrelaunchAcquisitionListView,
} from "../../../marketing/prelaunchAcquisitionDirect.js";

async function handler(req: VercelRequest, res: VercelResponse): Promise<void> {
  if (isDirectPrelaunchAcquisitionBundle()) {
    if (isPrelaunchAcquisitionListView(req)) {
      return createPrelaunchAcquisitionListHandler()(req, res);
    }
    sendBffError(res, "NOT_FOUND", "Prelaunch acquisition view unavailable");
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
  const basePort = createSupabaseAdminPrelaunchLeadsPort(client as unknown as AdminPrelaunchSupabaseClient);
  const readPort = {
    ...basePort,
    listPrelaunchLeads: wrapMachineReadAudit(actor.isMachineActor, undefined, "/api/bff/admin/marketing/prelaunch/leads", (r: Parameters<typeof basePort.listPrelaunchLeads>[0]) => basePort.listPrelaunchLeads(r), () => actor.userId, (r) => r, (out) => out.leads.map((l) => l.primarySourceRef)),
  };

  return createAdminPrelaunchLeadsHandler({
    readPort,
    authorizeAdmin: async () => true,
  })(req, withMachineJsonMask(res, actor.isMachineActor, (data: { leads: Array<{ email: string; phone: string | null; conversionCandidate: { prefill: { email: string; phone: string | null } } }> }) => ({
    ...data,
    leads: data.leads.map((lead) => ({
      ...lead, email: maskEmail(lead.email) ?? lead.email, phone: maskPhone(lead.phone),
      conversionCandidate: { ...lead.conversionCandidate, prefill: { ...lead.conversionCandidate.prefill, email: maskEmail(lead.conversionCandidate.prefill.email) ?? lead.conversionCandidate.prefill.email, phone: maskPhone(lead.conversionCandidate.prefill.phone) } },
    })),
  })));
}

export default withObservedRoute({
  route: "/api/bff/admin/marketing/prelaunch/leads",
  domain: "marketing",
  surface: "admin",
  risk: "read",
  featureFlags: ["COMMERCE_AGENT_CUSTOMER_READ_ENABLED"],
}, handler);
