import type { StorefrontReadinessObservation } from "@openlup/core/readiness";
import { evaluateObservedStorefrontFlow, hasStorefrontRecipeReceipt, type StorefrontFlowReadiness } from "./storefrontFlowReadiness.js";
import { storefrontRegistry } from "../storefront-registry/index.js";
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
export function storefrontSellStatus(input: Partial<StorefrontReadinessObservation> = {}): StorefrontSellStatus {
  return describeStorefrontVerification(input).sellStatus;
}

function describeSellStatus(input: Partial<StorefrontReadinessObservation>, continuation: StorefrontFlowReadiness): StorefrontSellStatus {
  const capabilities = storefrontCapabilities.map(capability => {
    const conditions = input.conditions;
    const applies = conditions && Object.hasOwn(conditions, capability.appliesTo.id) ? conditions[capability.appliesTo.id] : undefined;
    const condition: Condition = applies === true ? "applies" : applies === false ? "does_not_apply" : "undeclared";
    const bound = input.boundCapabilities?.includes(capability.id) || hasStorefrontRecipeReceipt(input, capability.id);
    const proof: StorefrontSellStatus["capabilities"][number]["proof"] = capability.id === continuation.id
      ? continuation.proven.state === "met" ? "proven" : continuation.proven.state
      : "not_run";
    return {
      ...capability, condition, hostBinding: bound ? "bound" as const : "unconfirmed" as const, proof,
      guide: `reference/storefront-capabilities.md#${capability.id}`,
    };
  });
  const applicable = capabilities.filter(row => row.condition === "applies");
  const unsupported = applicable.filter(row => row.level === "unsupported").map(row => row.id);
  const supported = applicable.filter(row => row.level === "supported");
  const unbound = supported.filter(row => row.hostBinding === "unconfirmed").map(row => row.id);
  const pending = supported.filter(row => row.proof !== "proven").map(row => row.id);
  const undeclared = [...new Set(capabilities.filter(row => row.condition === "undeclared").map(row => row.appliesTo.id))];
  const summary = `Sell status: unsupported ${unsupported.join(", ") || "none declared"} | bindings unconfirmed ${unbound.join(", ") || "none declared"} | proof pending ${pending.join(", ") || "none declared"} | conditions undeclared ${undeclared.join(", ") || "none"}.`;
  return { summary, capabilities };
}

export function describeStorefrontVerification(input: Partial<StorefrontReadinessObservation>): StorefrontVerificationReport {
  const snapshot = input.judgedVerdicts;
  const judged = Array.isArray(snapshot);
  const observations = judged ? snapshot : input.verdicts;
  const verdicts = (observations ?? []).flatMap(value => {
    try {
      const text = JSON.stringify(value);
      if (text === undefined) return [];
      const parsed = parseStorefrontVerdict(text);
      return parsed.ok ? [parsed.verdict] : [];
    } catch {
      return [];
    }
  });
  const observation = {
    ...input, verdicts,
    configurations: input.configurations ?? [],
    declaredOperations: input.declaredOperations ?? {},
    boundOperations: input.boundOperations ?? [],
    bindingFile: input.bindingFile ?? "application composition",
    recheck: input.recheck ?? "Run the matching storefront proof, then run openlup verify.",
  };
  const flows = storefrontRegistry.flows.map(flow => evaluateObservedStorefrontFlow(flow, observation, judged));
  const continuation = flows.find(flow => flow.id === purchaseContinuationFlow.id)!;
  return { flows, sellStatus: describeSellStatus(input, continuation) };
}
