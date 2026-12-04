import { withAccountingInvoiceShadowTrigger } from "../../../../domains/accounting/fulfillmentInvoiceTrigger.js";
import {
  createSupabaseOrderInvoicePolicyReader,
  type OrderPolicySupabaseClient,
} from "../../../../adapters/supabase/orderBuyerCommsPolicyReader.js";
import { readAccountingRuntimeConfig } from "../../../../domains/accounting/accountingRuntimeConfig.js";
import { createSupabaseAccountingInvoicePort } from "../../../../adapters/supabase/accountingInvoicePort.js";
import { createAdminCommerceFulfillmentHandOffHandler } from "../../../../domains/fulfillment/commerceFulfillmentHandlers.js";
import { readAccountingLedgerProviderKind } from "../../../../infra/accounting/providerFactory.js";
import { composeAdminCommerceFulfillmentRoute } from "./_compose.js";

export function shouldAttachAccountingHandoffTrigger(env: Record<string, string | undefined>): boolean {
  const accountingConfig = readAccountingRuntimeConfig(env);
  return accountingConfig.requestEnabled && accountingConfig.issueTrigger === "handoff";
}

export default composeAdminCommerceFulfillmentRoute({
  route: "/api/bff/admin/fulfillment/commerce-orders/hand-off",
  featureFlags: ["ACCOUNTING_REQUEST_ENABLED", "ACCOUNTING_ISSUE_TRIGGER", "COMMERCE_ACCOUNTING_SHADOW_ENABLED", "COMMERCE_ACCOUNTING_PROVIDER_MODE"],
  gatewayOptions: () => {
    const attachAccountingHandoffTrigger = shouldAttachAccountingHandoffTrigger(process.env);
    const accountingProviderKind = readAccountingLedgerProviderKind(process.env);
    return {
      handoffPortDecorator: attachAccountingHandoffTrigger
        ? (fulfillmentPort, serviceClient) =>
            withAccountingInvoiceShadowTrigger(fulfillmentPort, {
              accountingPort: createSupabaseAccountingInvoicePort(serviceClient),
              providerKind: accountingProviderKind,
              // Wave B6: an operator hand-off of a channel order must respect the
              // channel's invoice policy exactly as the automatic path does.
              invoicePolicyReader: createSupabaseOrderInvoicePolicyReader(
                serviceClient as unknown as OrderPolicySupabaseClient,
              ),
            })
        : undefined,
    };
  },
  selectPort: (gateway) => gateway.handoffPort,
  createHandler: createAdminCommerceFulfillmentHandOffHandler,
});
