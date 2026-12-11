import { purchaseContinuationFlow } from "./purchaseContinuationFlow.js";
import { quoteSessionFlow } from "./quoteSessionFlow.js";
import { sameStorefrontBuild } from "./storefrontBuildIdentity.js";
import type { StorefrontFlowDescriptor } from "./storefrontContracts.js";
import { evaluateStorefrontFlow, type StorefrontFlowReadiness } from "./storefrontFlowReadiness.js";
import { parseStorefrontVerdict, type StorefrontVerdict } from "./storefrontVerdict.js";

/** Actionable finding returned when external storefront publish-gate checks refuse a build. @experimental */
export interface StorefrontPublishGateFinding {
  readonly code:
    | "publish_gate_verdict_invalid"
    | "publish_gate_build_source_untrusted"
    | "publish_gate_build_mismatch"
    | "publish_gate_custom_adapter_forbidden"
    | "publish_gate_observer_untrusted"
    | "publish_gate_flow_unmet"
    | (string & {});
  readonly scenario?: string;
  readonly tier?: string;
  readonly width?: number;
  readonly observed: string;
  readonly cause: string;
  readonly fix: string;
  readonly recheck: string;
}

/** Trusted build and verdict inputs evaluated by an external publish gate without merchant code imports. @experimental */
export interface StorefrontPublishGateInput {
  readonly verdicts: readonly unknown[];
  readonly expectedBuild: StorefrontVerdict["build"];
  readonly configuration: string;
  readonly tiers?: readonly ("fixture_preview" | "postgres_sandbox" | (string & {}))[];
  readonly flows?: readonly StorefrontFlowDescriptor[];
  readonly declaredOperations?: Readonly<Record<string, string>>;
  readonly boundOperations?: readonly string[];
  readonly widths?: Readonly<Partial<Record<string, readonly number[]>>>;
}

/** Trust-isolation and flow-readiness evaluation report for one external storefront publish gate run. @experimental */
export interface StorefrontPublishGateReport {
  readonly ok: boolean;
  readonly state: "admitted" | "refused";
  readonly configuration: string;
  readonly tiers: readonly string[];
  readonly findings: readonly StorefrontPublishGateFinding[];
  readonly flows: readonly StorefrontFlowReadiness[];
}

const DEFAULT_GATE_TIERS = ["fixture_preview", "postgres_sandbox"] as const;

function trustedObserverForTier(tier: string): "fixture" | "package" | undefined {
  if (tier === "fixture_preview") return "fixture";
  if (tier === "postgres_sandbox") return "package";
  return undefined;
}

function serializeVerdictEntry(entry: unknown): string | undefined {
  if (typeof entry === "string") return entry;
  try {
    return JSON.stringify(entry);
  } catch {
    return undefined;
  }
}

function scopeFlowDescriptor(
  flow: StorefrontFlowDescriptor,
  selectedTiers: ReadonlySet<string>,
  widths?: Readonly<Partial<Record<string, readonly number[]>>>,
): StorefrontFlowDescriptor {
  return {
    ...flow,
    tiers: flow.tiers
      .filter(tier => selectedTiers.has(tier.id))
      .map(tier => {
        const override = widths && Object.hasOwn(widths, tier.id) ? widths[tier.id] : undefined;
        return override?.length ? { ...tier, widths: [...override] } : tier;
      }),
  };
}

/**
 * Verify externally collected browser verdicts against a trusted CI build identity,
 * package-owned observation invariants, and required flow readiness without importing store modules.
 *
 * @experimental
 */
export function evaluateStorefrontPublishGate(input: StorefrontPublishGateInput): StorefrontPublishGateReport {
  const tiers = [...new Set(input.tiers ?? DEFAULT_GATE_TIERS)];
  const selectedTiers = new Set<string>(tiers);
  const findings: StorefrontPublishGateFinding[] = [];
  const validVerdicts: StorefrontVerdict[] = [];

  for (const raw of input.verdicts) {
    const serialized = serializeVerdictEntry(raw);
    const parsed = serialized === undefined ? undefined : parseStorefrontVerdict(serialized);
    if (!parsed?.ok) {
      findings.push({
        code: "publish_gate_verdict_invalid",
        observed: parsed?.refusal.observed ?? "Unserializable storefront verdict input.",
        cause: "An external publish gate accepts only schema-valid format version 1 verdicts.",
        fix: "Regenerate the storefront proof verdicts with the package runner and supply valid JSON files.",
        recheck: "Rerun the external storefront publish gate.",
      });
      continue;
    }
    validVerdicts.push(parsed.verdict);
  }

  const scopedVerdicts = validVerdicts.filter(verdict =>
    verdict.profile === input.configuration && verdict.channel === "browser_ui" && selectedTiers.has(verdict.tier));

  for (const verdict of scopedVerdicts) {
    const place = `${verdict.scenario} at ${verdict.tier}${verdict.width === undefined ? "" : ` (${verdict.width}px)`}`;
    const meta = {
      scenario: verdict.scenario,
      tier: verdict.tier,
      ...(verdict.width === undefined ? {} : { width: verdict.width }),
    };
    const recheck = `Rerun the external ${verdict.tier} gate proof for ${verdict.scenario}.`;
    if (verdict.build.source !== "ci") {
      findings.push({
        code: "publish_gate_build_source_untrusted",
        ...meta,
        observed: `${place} recorded build.source=${verdict.build.source}.`,
        cause: "An external publish gate refuses store-claimed build provenance and requires trusted runner provenance.",
        fix: "Execute the proof inside the trusted CI runner with ci build provenance.",
        recheck,
      });
    }
    if (!input.expectedBuild.clients.length || !input.expectedBuild.packages.length || !sameStorefrontBuild(verdict.build, input.expectedBuild)) {
      findings.push({
        code: "publish_gate_build_mismatch",
        ...meta,
        observed: `${place} proved build digests or packages different from the expected build identity.`,
        cause: "Every admitted verdict must prove the exact built client, SSR server bundle, packages, and proof file.",
        fix: "Rebuild the store artifacts and collect fresh external gate verdicts for that exact build.",
        recheck,
      });
    }
    if (verdict.harness.adapter.kind !== "default" || verdict.harness.adapter.digest !== null || verdict.harness.adapter.fields.length > 0) {
      findings.push({
        code: "publish_gate_custom_adapter_forbidden",
        ...meta,
        observed: `${place} used adapter.kind=${verdict.harness.adapter.kind}.`,
        cause: "An external publish gate permits only anchor-driven default runner observation with zero store adapter code.",
        fix: "Remove custom adapter configuration and run with default anchor observation.",
        recheck,
      });
    }
    const expectedObserver = trustedObserverForTier(verdict.tier);
    if (expectedObserver && verdict.harness.observer !== expectedObserver) {
      findings.push({
        code: "publish_gate_observer_untrusted",
        ...meta,
        observed: `${place} used harness.observer=${verdict.harness.observer} instead of ${expectedObserver}.`,
        cause: "PostgreSQL publish-gate proofs require the package-owned database observer rather than store observer modules.",
        fix: `Run the external gate with observer=${expectedObserver}.`,
        recheck,
      });
    }
  }

  const descriptorList = (input.flows ?? [purchaseContinuationFlow, quoteSessionFlow])
    .map(flow => scopeFlowDescriptor(flow, selectedTiers, input.widths));
  const checkBindings = input.declaredOperations !== undefined || input.boundOperations !== undefined;
  const flows = descriptorList.map(flow => evaluateStorefrontFlow(flow, {
    build: input.expectedBuild,
    configurations: [input.configuration],
    verdicts: scopedVerdicts,
    declaredOperations: input.declaredOperations ?? {},
    boundOperations: input.boundOperations ?? [],
    bindingFile: "owned/host-mount.ts",
    recheck: "Rerun the external storefront publish gate.",
  }));

  for (const flow of flows) {
    if (checkBindings && flow.bound.state !== "met") {
      for (const finding of flow.bound.findings) {
        findings.push({
          code: "publish_gate_flow_unmet",
          observed: finding.observed,
          cause: finding.cause,
          fix: finding.fix,
          recheck: finding.recheck,
        });
      }
    }
    for (const tier of flow.proven.tiers) {
      if (!selectedTiers.has(tier.id) || tier.required.length === 0 || tier.state === "met") continue;
      if (flow.proven.findings.length === 0) {
        findings.push({
          code: "publish_gate_flow_unmet",
          tier: tier.id,
          observed: `${flow.id} at ${tier.id} ended in state ${tier.state}.`,
          cause: "The flow requires passing external gate verdicts for all required scenarios.",
          fix: `Collect fresh external verdicts for ${flow.id} at ${tier.id}.`,
          recheck: "Rerun the external storefront publish gate.",
        });
      } else {
        for (const finding of flow.proven.findings) {
          findings.push({
            code: "publish_gate_flow_unmet",
            tier: tier.id,
            observed: finding.observed,
            cause: finding.cause,
            fix: finding.fix,
            recheck: finding.recheck,
          });
        }
      }
    }
  }

  const ok = findings.length === 0;
  return {
    ok,
    state: ok ? "admitted" : "refused",
    configuration: input.configuration,
    tiers,
    findings,
    flows,
  };
}
