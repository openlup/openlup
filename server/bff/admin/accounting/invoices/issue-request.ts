import type { VercelRequest, VercelResponse } from "../../../../_lib/types/vercel.js";
import { withObservedRoute } from "../../../../_lib/observability/route.js";
import { createAccountingInvoiceIssueHandler } from "../../../../domains/accounting/accountingHandlers.js";
import { createSupabaseAdminAccountingGateway } from "../../../../adapters/supabase/adminAccountingGateway.js";
import { composeAdminAccounting } from "../_compose.js";

async function handler(req: VercelRequest, res: VercelResponse): Promise<void> {
  const ctx = composeAdminAccounting(req, res, createSupabaseAdminAccountingGateway, { requireMutations: true });
  if (!ctx) return;
  await createAccountingInvoiceIssueHandler({
    authorizeAdmin: ctx.authorizeAdmin,
    accountingPort: ctx.gateway.controlPort(),
    mutationsEnabled: ctx.mutationsEnabled,
  })(req, res);
}

export default withObservedRoute({
  route: "/api/bff/admin/accounting/invoices/issue-request",
  domain: "accounting",
  surface: "admin",
  risk: "mutation",
  featureFlags: ["COMMERCE_ACCOUNTING_MUTATIONS_ENABLED"],
}, handler);
