import { createCustomerBillingProfilesHandler as createHandler } from "@openlup/platform/account-support";
import type { VercelRequest, VercelResponse } from "../../_lib/types/vercel.js";
import { bffResponder } from "../../_lib/bff/response.js";
import { isValidPolishNip, normalizePolishNip } from "../../../src/lib/schemas/fields/taxId.js";
import type { CustomerUserAuthenticationResult } from "./customerAuth.js";
import type { CustomerBillingProfilesPort } from "./ports.js";

export interface CustomerBillingProfilesDeps {
  billingPort: CustomerBillingProfilesPort;
  authenticateUser: (req: VercelRequest) => Promise<CustomerUserAuthenticationResult>;
}

export function createCustomerBillingProfilesHandler({
  billingPort,
  authenticateUser,
}: CustomerBillingProfilesDeps) {
  return createHandler<VercelRequest, VercelResponse>(
    {
      port: billingPort,
      tax: { normalizeTaxId: normalizePolishNip, isValidTaxId: isValidPolishNip },
      authenticate: authenticateUser,
      messages: {
        authentication: "Customer authentication failed",
        invalid: "Invalid customer billing profile request",
        unlinked: "No customer account linked to this session",
        failed: "Customer billing profiles request failed",
        invalidResponse: "Customer billing profiles returned invalid response",
      },
    },
    bffResponder,
  );
}
