import type { StorefrontReadinessObservation } from "@openlup/core/readiness";
import { evaluateStorefrontFlow, hasStorefrontRecipeReceipt, type StorefrontFlowReadiness } from "./storefrontFlowReadiness.js";
import { purchaseContinuationFlow } from "./purchaseContinuationFlow.js";
import { storefrontCapabilities, type StorefrontCapability } from "./storefrontCapabilities.js";
import { parseStorefrontVerdict } from "./storefrontVerdict.js";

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
}

/** Read the same sell-status summary used by application verification. @experimental */
export function storefrontSellStatus(input: Pick<StorefrontReadinessObservation, "conditions" | "boundCapabilities" | "recipeReceipts"> = {}): StorefrontSellStatus {
  const capabilities = storefrontCapabilities.map(capability => {
    const conditions = input.conditions;
    const applies = conditions && Object.hasOwn(conditions, capability.appliesTo.id) ? conditions[capability.appliesTo.id] : undefined;
    const condition: Condition = applies === true ? "applies" : applies === false ? "does_not_apply" : "undeclared";
    const bound = input.boundCapabilities?.includes(capability.id) || hasStorefrontRecipeReceipt(input, capability.id);
    return {
      ...capability, condition, hostBinding: bound ? "bound" as const : "unconfirmed" as const, proof: "not_run" as const,
      guide: `reference/storefront-capabilities.md#${capability.id}`,
    };
  });
  const applicable = capabilities.filter(row => row.condition === "applies");
  const unsupported = applicable.filter(row => row.level === "unsupported").map(row => row.id);
  const supported = applicable.filter(row => row.level === "supported");
  const unbound = supported.filter(row => row.hostBinding === "unconfirmed").map(row => row.id);
  const pending = supported.map(row => row.id);
  const undeclared = [...new Set(capabilities.filter(row => row.condition === "undeclared").map(row => row.appliesTo.id))];
  const summary = `Sell status: unsupported ${unsupported.join(", ") || "none declared"} | bindings unconfirmed ${unbound.join(", ") || "none declared"} | proof pending ${pending.join(", ") || "none declared"} | conditions undeclared ${undeclared.join(", ") || "none"}.`;
  return { summary, capabilities };
}

const flows = [purchaseContinuationFlow];

export function describeStorefrontVerification(input: StorefrontReadinessObservation): StorefrontVerificationReport {
  const verdicts = (input.verdicts ?? []).flatMap(value => {
    try {
      const text = JSON.stringify(value);
      if (text === undefined) return [];
      const parsed = parseStorefrontVerdict(text);
      return parsed.ok ? [parsed.verdict] : [];
    } catch {
      return [];
    }
  });
  return {
    flows: flows.map(descriptor => evaluateStorefrontFlow(descriptor, { ...input, verdicts })),
    sellStatus: storefrontSellStatus(input),
  };
}
