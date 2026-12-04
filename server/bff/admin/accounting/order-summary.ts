import { withObservedRoute } from "../../../_lib/observability/route.js";
import type { VercelRequest, VercelResponse } from "../../../_lib/types/vercel.js";
import { createAccountingOrderSummaryHandler } from "../../../domains/accounting/accountingHandlers.js";
import { createSupabaseAdminAccountingGateway } from "../../../adapters/supabase/adminAccountingGateway.js";
import { composeAdminAccounting } from "./_compose.js";

function handler(req: VercelRequest, res: VercelResponse): Promise<void> {
  const ctx = composeAdminAccounting(req, res, createSupabaseAdminAccountingGateway);
  if (!ctx) return Promise.resolve();
  return createAccountingOrderSummaryHandler({
    accountingPort: ctx.gateway.readPort(),
    authorizeAdmin: ctx.authorizeAdmin,
  })(req, res);
}

export default withObservedRoute({
  route: "/api/bff/admin/accounting/order-summary",
  domain: "accounting",
  surface: "admin",
  risk: "read",
}, handler);
