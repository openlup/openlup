import { storefrontRegistryDefinition } from "./definition.js";
import { controlIdentity, effectiveControl, POLICIES } from "./scenarioControl.js";
import type { StorefrontFlowDescriptor } from "../../lifecycle/index.js";
import type { StorefrontFixtureState, StorefrontRegistryDefinition, StorefrontScenario } from "./types.js";

export { controlIdentity, effectiveControl, POLICIES, progressOf, type EffectiveControl } from "./scenarioControl.js";
export { isName, isRecord, OPEN_SET_PATTERN, scenarioProblem } from "./scenarioValidation.js";
export type { StorefrontFixtureState, StorefrontScenario } from "./types.js";

type ScenarioControl = ReturnType<typeof controlIdentity>;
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
function projectControls(scenario: StorefrontScenario): ScenarioControls {
  const controls = POLICIES.map(policy => controlIdentity(effectiveControl(scenario, policy, [])));
  const expected = [...new Map(controls.map(control => [JSON.stringify(control), control])).values()];
  const action = controls[0]!.action;
  return action === undefined ? { expected } : {
    expected,
    autoProgress: { action, expected: controlIdentity(effectiveControl(scenario, POLICIES[0], [action])) },
  };
}

export function projectStorefrontRegistry(definition: StorefrontRegistryDefinition) {
  const { flows, fixtureStates, capabilities } = structuredClone(definition);
  const scenarioRows = flows.flatMap(flow => flow.scenarios);
  const scenarios = scenarioRows.map(row => row.scenario);
  const scenariosByFlow = new Map(flows.map(flow => [flow.id, flow.scenarios.map(row => row.scenario.id)]));
  const reasons = Object.fromEntries(scenarioRows.map(row => [row.scenario.id, row.readinessReason.trim()]));
  const requiredTiers = Object.fromEntries(scenarioRows.map(row => [row.scenario.id, row.requiredTiers]));

  const descriptors = flows.map(({ scenarios, gaps, tierWidths, ...flow }): StorefrontFlowDescriptor => {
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
    const tiers = [...byTier].map(([id, scenarios]) => {
      const widths = tierWidths?.[id];
      return widths === undefined ? { id, scenarios } : { id, widths, scenarios };
    });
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
