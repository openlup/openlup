import type { PaymentAdapterCapabilities, PaymentMethodFamily } from "./contracts/adapter.js";

/**
 * Method family that a checkout page can show for this adapter, or null when it has none.
 * Only a redirect or a client confirmation can be shown without further buyer input. A bank
 * redirect saves no method, so it cannot start a subscription. The result does not promise
 * that the adapter's other input is complete.
 */
export function selectCheckoutMethodFamily(
  capabilities: Pick<PaymentAdapterCapabilities, "captureFlows">,
  orderMode: "one_time" | "subscription_cycle",
): Extract<PaymentMethodFamily, "card" | "wallet" | "bank-redirect"> | null {
  const families = new Set(capabilities.captureFlows
    .filter(flow => flow.handoff === "redirect" || flow.handoff === "client-confirmed")
    .flatMap(flow => flow.methodFamilies));
  if (families.has("card")) return "card";
  if (families.has("wallet")) return "wallet";
  return families.has("bank-redirect") && orderMode === "one_time" ? "bank-redirect" : null;
}
