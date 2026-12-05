import { storefrontRegistryDefinition } from "./definition.js";
import type { StorefrontFixtureState, StorefrontFlowDescriptor, StorefrontRegistryDefinition, StorefrontScenario } from "./types.js";

export type {
  Finding, StorefrontCapability, StorefrontFixtureState, StorefrontFlowDescriptor, StorefrontScenario,
} from "./types.js";

type ScenarioControl = { readonly kind: string; readonly action?: string; readonly negates: string | null };
type ScenarioControls = {
  readonly expected: readonly ScenarioControl[];
  readonly autoProgress?: { readonly action: string; readonly expected: ScenarioControl };
};

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === "object") {
    for (const member of Object.values(value)) deepFreeze(member);
    Object.freeze(value);
  }
  return value;
}

/** Format-1 records the effective control without the changed-payload policy. */
function projectControls({ control, steps }: StorefrontScenario): ScenarioControls {
  const { kind, action, negates } = control;
  if (kind === "other_policy") {
    const target = steps.find(step => step.kind === "expect" && step.byPolicy !== undefined);
    const progress = target?.kind === "expect" ? Object.values(target.byPolicy ?? {}) : [];
    return { expected: [...new Set(progress.map(row => row.state))].map(state => ({ kind, negates: state })) };
  }
  const expected = [{ kind, ...(action === undefined ? {} : { action }), negates }];
  if (kind === "omit_action" && action !== undefined) {
    return { expected, autoProgress: { action, expected: { kind: "block_read", negates } } };
  }
  return { expected };
}

export function projectStorefrontRegistry(definition: StorefrontRegistryDefinition) {
  const { flows, fixtureStates, capabilities } = structuredClone(definition);
  const scenarioRows = flows.flatMap(flow => flow.scenarios);
  const scenarios = scenarioRows.map(row => row.scenario);
  const scenariosByFlow = new Map(flows.map(flow => [flow.id, flow.scenarios.map(row => row.scenario.id)]));
  const reasons = Object.fromEntries(scenarioRows.map(row => [row.scenario.id, row.readinessReason.trim()]));
  const requiredTiers = Object.fromEntries(scenarioRows.map(row => [row.scenario.id, row.requiredTiers]));

  const descriptors = flows.map(({ scenarios, gaps, ...flow }): StorefrontFlowDescriptor => {
    type Requirement = StorefrontFlowDescriptor["tiers"][number]["scenarios"][number];
    const byTier = new Map<string, Requirement[]>();
    for (const { scenario, requiredTiers } of scenarios) {
      const row: Requirement = { id: scenario.id, result: scenario.control.kind === "none" ? "safety_only" : "passed" };
      for (const tier of requiredTiers) {
        const requirements = byTier.get(tier) ?? [];
        requirements.push(row);
        byTier.set(tier, requirements);
      }
    }
    const tiers = [...byTier].map(([id, scenarios]) => ({ id, scenarios }));
    return { ...flow, tiers, ...(gaps === undefined ? {} : { gaps }) };
  });

  return deepFreeze({
    flows: descriptors,
    scenarios,
    fixtureStates: fixtureStates.map((state): StorefrontFixtureState => ({
      ...state,
      scenarios: "flow" in state.scenarios ? scenariosByFlow.get(state.scenarios.flow)! : state.scenarios,
    })),
    capabilities,
    reasons,
    requiredTiers,
    scenarioControls: Object.fromEntries(scenarios.map(scenario => [scenario.id, projectControls(scenario)])),
  });
}

export const storefrontRegistry = projectStorefrontRegistry(storefrontRegistryDefinition);
