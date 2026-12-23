import type { StorefrontReadinessObservation } from "@openlup/core/readiness";
import { assessCheckout, checkoutFlows, checkoutGoalSchema, storefrontFlows } from "./checkoutGoal.js";
import { sameStorefrontBuild } from "./storefrontBuildIdentity.js";
import type { CheckoutGoal, CheckoutGoalReport, StorefrontFlowDescriptor } from "./storefrontContracts.js";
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
  /** The purchase modes the configuration sells, read from the store under test. Absent means one-time sales are required. */
  readonly purchaseModes?: readonly string[];
  readonly tiers?: readonly ("fixture_preview" | "postgres_sandbox" | (string & {}))[];
  readonly flows?: readonly StorefrontFlowDescriptor[];
  readonly declaredOperations?: Readonly<Record<string, string>>;
  readonly boundOperations?: readonly string[];
  readonly widths?: Readonly<Partial<Record<string, readonly number[]>>>;
  /** A requested checkout goal always retains its full installed scope. */
  readonly checkoutGoal?: CheckoutGoal;
  readonly checkoutClient?: StorefrontReadinessObservation["checkoutClient"];
  readonly checkoutSelection?: StorefrontReadinessObservation["checkoutSelection"];
  readonly checkoutInventoryComplete?: boolean;
}

/** Trust-isolation and flow-readiness evaluation report for one external storefront publish gate run. @experimental */
export interface StorefrontPublishGateReport {
  readonly ok: boolean;
  readonly state: "admitted" | "refused";
  readonly configuration: string;
  readonly tiers: readonly string[];
  readonly findings: readonly StorefrontPublishGateFinding[];
  readonly flows: readonly StorefrontFlowReadiness[];
  readonly checkoutGoal?: CheckoutGoalReport;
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

  const trusted = new Set<StorefrontVerdict>();
  for (const verdict of scopedVerdicts) {
    const before = findings.length;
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
        cause: "Every admitted verdict must match the expected built client headers, SSR server bundle, packages, and proof file; verdict JSON build.source provenance is owned by the calling CI or Cloud pipeline.",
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
    if (!expectedObserver || verdict.harness.observer !== expectedObserver) {
      const cause = expectedObserver === "fixture"
        ? "Fixture-preview publish-gate proofs require the fixture observer rather than store observer modules."
        : expectedObserver === "package"
          ? "PostgreSQL publish-gate proofs require the package-owned database observer rather than store observer modules."
          : "External publish-gate proofs accept only tiers with a package-verified observer mapping.";
      findings.push({
        code: "publish_gate_observer_untrusted",
        ...meta,
        observed: `${place} used harness.observer=${verdict.harness.observer}${expectedObserver ? ` instead of ${expectedObserver}` : ` for unknown tier ${verdict.tier}`}.`,
        cause,
        fix: expectedObserver ? `Run the external gate with observer=${expectedObserver}.` : "Restrict tiers to fixture_preview or postgres_sandbox.",
        recheck,
      });
    }
    if (before === findings.length) trusted.add(verdict);
  }

  const installed = input.checkoutGoal && checkoutGoalSchema.safeParse(input.checkoutGoal).success
    ? checkoutFlows(input.checkoutGoal) : storefrontFlows;
  const descriptorList = (input.flows ?? installed)
    .map(flow => scopeFlowDescriptor(flow, selectedTiers, input.widths));
  if (tiers.length === 0 || descriptorList.length === 0) {
    findings.push({
      code: "publish_gate_flow_unmet",
      observed: tiers.length === 0 ? "No publish-gate tiers were selected." : "No storefront flows were provided to evaluate.",
      cause: "An external publish gate must evaluate at least one supported flow and proof tier.",
      fix: "Supply non-empty tiers and storefront flow descriptors.",
      recheck: "Rerun the external storefront publish gate.",
    });
  }
  const coveredTiers = new Set<string>();
  for (const descriptor of descriptorList) {
    for (const tier of descriptor.tiers) {
      if (tier.scenarios.length > 0) coveredTiers.add(tier.id);
    }
  }
  for (const requestedTier of tiers) {
    if (!coveredTiers.has(requestedTier)) {
      findings.push({
        code: "publish_gate_flow_unmet",
        tier: requestedTier,
        observed: `Requested tier ${requestedTier} has no required scenarios in the evaluated flows.`,
        cause: "Every requested publish-gate tier must require at least one proven storefront scenario.",
        fix: "Restrict requested tiers to fixture_preview or postgres_sandbox (or supply flows covering the tier).",
        recheck: `Rerun the external ${requestedTier} gate proof.`,
      });
    }
  }
  const purchaseModes = input.purchaseModes && { [input.configuration]: input.purchaseModes };
  if (input.checkoutGoal !== undefined) {
    // Filters limit the available observations, never the installed requirements.
    const judgedVerdicts = scopedVerdicts.filter(verdict => trusted.has(verdict) && descriptorList.some(flow => {
      const tier = flow.tiers.find(row => row.id === verdict.tier);
      const channel = flow.channels.find(row => row.id === verdict.channel);
      return tier && channel && (tier.widths ?? channel.widths ?? [undefined]).some(width => width === verdict.width)
        && tier.scenarios.some(row => row.id === verdict.scenario)
        && installed.some(required => required.id === flow.id && required.tiers.some(slot =>
          slot.id === verdict.tier && slot.scenarios.some(row => row.id === verdict.scenario)));
    }));
    const { checkoutGoal, flows } = assessCheckout(input.checkoutGoal, {
      configurations: [input.configuration], build: input.expectedBuild, judgedVerdicts, purchaseModes,
      checkoutInventoryComplete: input.checkoutInventoryComplete,
      checkoutClient: input.checkoutClient, checkoutSelection: input.checkoutSelection,
      declaredOperations: input.declaredOperations, boundOperations: input.boundOperations,
    });
    findings.push(...checkoutGoal.findings);
    const ok = checkoutGoal.ok && findings.length === 0;
    return { ok, state: ok ? "admitted" : "refused", configuration: input.configuration, tiers, findings, flows, checkoutGoal };
  }
  const checkBindings = input.declaredOperations !== undefined || input.boundOperations !== undefined;
  const flows = descriptorList.map(flow => evaluateStorefrontFlow(flow, {
    build: input.expectedBuild,
    configurations: [input.configuration],
    purchaseModes,
    verdicts: scopedVerdicts,
    declaredOperations: input.declaredOperations ?? {},
    boundOperations: input.boundOperations ?? [],
    bindingFile: "owned/host-mount.ts",
    recheck: "Rerun the external storefront publish gate.",
  }));

  for (const flow of flows) {
    if (flow.supported.state !== "met") {
      if (flow.supported.findings.length === 0) {
        findings.push({
          code: "publish_gate_flow_unmet",
          observed: `${flow.id} support prerequisite ended in state ${flow.supported.state}.`,
          cause: "A storefront publish gate requires all evaluated flows to be supported by the installation.",
          fix: `Enable support for ${flow.id} before running the publish gate.`,
          recheck: "Rerun the external storefront publish gate.",
        });
      } else {
        for (const finding of flow.supported.findings) {
          findings.push({
            code: "publish_gate_flow_unmet",
            observed: finding.observed,
            cause: finding.cause,
            fix: finding.fix,
            recheck: finding.recheck,
          });
        }
      }
    }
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
    for (const finding of flow.proven.findings) {
      findings.push({
        code: "publish_gate_flow_unmet",
        observed: finding.observed,
        cause: finding.cause,
        fix: finding.fix,
        recheck: finding.recheck,
      });
    }
    if (flow.proven.state !== "met" && flow.proven.findings.length === 0) {
      findings.push({
        code: "publish_gate_flow_unmet",
        observed: `${flow.id} proof ended in state ${flow.proven.state}.`,
        cause: "The flow requires passing external gate verdicts for all required scenarios.",
        fix: `Collect fresh external verdicts for ${flow.id}.`,
        recheck: "Rerun the external storefront publish gate.",
      });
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
