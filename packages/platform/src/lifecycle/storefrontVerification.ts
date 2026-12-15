import type { StorefrontReadinessObservation } from "@openlup/core/readiness";
import { evaluateObservedStorefrontFlow, hasStorefrontRecipeReceipt, observeStorefront, type StorefrontFlowReadiness } from "./storefrontFlowReadiness.js";
import { storefrontRegistry } from "../storefront/registry/index.js";
import { assessCheckout, storefrontFlows } from "./checkoutGoal.js";
import type { CheckoutGoal, CheckoutGoalReport } from "./storefrontContracts.js";
import { storefrontCapabilities, type StorefrontCapability } from "./storefrontCapabilities.js";

type Condition = "applies" | "does_not_apply" | "undeclared";

/** Capabilities, applicability and evidence limits for one host. @experimental */
export interface StorefrontSellStatus {
  summary: string;
  capabilities: readonly (StorefrontCapability & {
    condition: Condition;
    hostBinding: "bound" | "unconfirmed";
    proof: "proven" | "not_run" | "unmet";
    guide: string;
  })[];
}

/** The additive storefront section of the application verification report. @experimental */
export interface StorefrontVerificationReport {
  flows: readonly StorefrontFlowReadiness[];
  sellStatus: StorefrontSellStatus;
  checkoutGoal?: CheckoutGoalReport;
}

/** Read the same sell-status summary used by application verification. @experimental */
export function storefrontSellStatus(input: Partial<StorefrontReadinessObservation> = {}): StorefrontSellStatus {
  return describeStorefrontVerification(input).sellStatus;
}

function describeSellStatus(input: Partial<StorefrontReadinessObservation>, flows: readonly StorefrontFlowReadiness[], checkout?: CheckoutGoalReport): StorefrontSellStatus {
  const capabilities = storefrontCapabilities.map(capability => {
    const conditions = input.conditions;
    const applies = conditions && Object.hasOwn(conditions, capability.appliesTo.id) ? conditions[capability.appliesTo.id] : undefined;
    const condition: Condition = applies === true ? "applies" : applies === false ? "does_not_apply" : "undeclared";
    const assessed = checkout?.requirements.find(row => row.id === capability.id);
    const bound = assessed ? assessed.configuration === "bound"
      : input.boundCapabilities?.includes(capability.id) || hasStorefrontRecipeReceipt(input, capability.id);
    const rule = storefrontRegistry.checkoutRules.find(row => row.capability === capability.id);
    const state = flows.find(flow => flow.id === rule?.defaultProofFlow)?.proven.state;
    const proof = assessed?.proof ?? (state === "met" ? "proven" : state ?? "not_run");
    return {
      ...capability, condition,
      ...(assessed?.support === "local_only" && rule?.localV2
        ? { level: "local_only", condition: "applies" as const, meanwhile: rule.localV2.limitation } : {}),
      hostBinding: bound ? "bound" as const : "unconfirmed" as const, proof,
      guide: `reference/storefront-capabilities.md#${capability.id}`,
    };
  });
  const applicable = capabilities.filter(row => row.condition === "applies");
  const unsupported = applicable.filter(row => row.level === "unsupported").map(row => row.id);
  const supported = applicable.filter(row => row.level === "supported" || row.level === "local_only");
  const unbound = supported.filter(row => row.hostBinding === "unconfirmed").map(row => row.id);
  const pending = supported.filter(row => row.proof !== "proven").map(row => row.id);
  const undeclared = [...new Set(capabilities.filter(row => row.condition === "undeclared").map(row => row.appliesTo.id))];
  const summary = `Sell status: unsupported ${unsupported.join(", ") || "none declared"} | bindings unconfirmed ${unbound.join(", ") || "none declared"} | proof pending ${pending.join(", ") || "none declared"} | conditions undeclared ${undeclared.join(", ") || "none"}.`;
  return { summary: [summary, ...(checkout?.limitations ?? [])].join(" "), capabilities };
}

export function describeStorefrontVerification(
  input: Partial<StorefrontReadinessObservation> = {},
  goal?: CheckoutGoal,
): StorefrontVerificationReport {
  if (goal !== undefined) {
    const { flows, checkoutGoal } = assessCheckout(goal, input);
    return { flows, checkoutGoal, sellStatus: describeSellStatus(input, flows, checkoutGoal) };
  }
  const { observation, judged } = observeStorefront(input);
  const flows = storefrontFlows.map(flow => evaluateObservedStorefrontFlow(flow, observation, judged));
  return { flows, sellStatus: describeSellStatus(input, flows) };
}
