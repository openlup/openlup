import { withObservedRoute } from "../../../_lib/observability/route.js";
import type { VercelRequest, VercelResponse } from "../../../_lib/types/vercel.js";
import { sendBffError, sendMethodNotAllowed } from "../../../_lib/bff/response.js";
import { createPartnersAdminB2BInquiryListHandler } from "../../../domains/partners/adminB2BInquiryHandlers.js";
import {
  createAdminB2BInquiryPort,
  type AdminB2BInquiryDataClient,
} from "../../../adapters/supabase/adminB2BInquiryPort.js";
import { createAdminAuthClient } from "../../../_lib/admin-domain/auth.js";
import { authorizeManagedAdminRead, maskEmail, maskPhone, withMachineJsonMask, wrapMachineReadAudit } from "../../../_lib/admin-domain/agentCustomerReadGuard.js";
import {
  readBearerToken,
  readSupabaseEnv,
} from "./shared.js";
import {
  createPartnerAcquisitionListHandler,
  isDirectPartnerAcquisitionBundle,
  isPartnerAcquisitionView,
} from "../../partners/partnerAcquisitionDirect.js";

async function handler(req: VercelRequest, res: VercelResponse): Promise<void> {
  if (isDirectPartnerAcquisitionBundle()) {
    if (isPartnerAcquisitionView(req)) {
      return createPartnerAcquisitionListHandler()(req, res);
    }
    sendBffError(res, "NOT_FOUND", "Partner acquisition view unavailable");
    return;
  }
  if (req.method !== "GET") {
    sendMethodNotAllowed(res, ["GET"]);
    return;
  }
  const env = readSupabaseEnv();
  if (!env) {
    sendBffError(res, "INTERNAL", "Supabase environment is not configured");
    return;
  }

  const client = createAdminAuthClient(env, readBearerToken(req));
  const actor = await authorizeManagedAdminRead(client, readBearerToken(req), res);
  if (!actor) return;
  const basePort = createAdminB2BInquiryPort(client as unknown as AdminB2BInquiryDataClient);
  const inquiryPort = {
    listB2BInquiries: wrapMachineReadAudit(actor.isMachineActor, undefined, "/api/bff/admin/partners/b2b-inquiries", (r: Parameters<typeof basePort.listB2BInquiries>[0]) => basePort.listB2BInquiries(r), () => actor.userId, (r) => r, (out) => out.inquiries.map((i) => i.id)),
  };

  return createPartnersAdminB2BInquiryListHandler({
    inquiryPort,
    authorizeAdmin: async () => ({ ok: true }),
  })(req, withMachineJsonMask(res, actor.isMachineActor, (data: { inquiries: Array<{ business_email: string; phone: string | null }> }) => ({
    ...data,
    inquiries: data.inquiries.map((i) => ({ ...i, business_email: maskEmail(i.business_email) ?? i.business_email, phone: maskPhone(i.phone) })),
  })));
}

export default withObservedRoute({
  route: "/api/bff/admin/partners/b2b-inquiries",
  domain: "partners",
  surface: "admin",
  risk: "mutation",
  featureFlags: ["COMMERCE_AGENT_CUSTOMER_READ_ENABLED"],
}, handler);
