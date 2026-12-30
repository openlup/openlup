import { storefrontRegistryDefinition } from "./definition.js";
import { controlIdentity, effectiveControl, POLICIES } from "./scenarioControl.js";
import type { StorefrontFixtureState, StorefrontFlowDescriptor, StorefrontRegistryDefinition, StorefrontScenario } from "./types.js";

export { controlIdentity, effectiveControl, POLICIES, progressOf, type EffectiveControl } from "./scenarioControl.js";
export { isName, isRecord, OPEN_SET_PATTERN, scenarioProblem } from "./scenarioValidation.js";
export type { Finding, StorefrontCapability, StorefrontFixtureState, StorefrontFlowDescriptor, StorefrontScenario } from "./types.js";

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
  const { flows, fixtureStates, capabilities, checkoutRules } = structuredClone(definition);
  const scenarioRows = flows.flatMap(flow => flow.scenarios);
  const scenarios = scenarioRows.map(row => row.scenario);
  const scenariosByFlow = new Map(flows.map(flow => [flow.id, flow.scenarios.map(row => row.scenario.id)]));
  const reasons = Object.fromEntries(scenarioRows.map(row => [row.scenario.id, row.readinessReason.trim()]));
  const requiredTiers = Object.fromEntries(scenarioRows.map(row => [row.scenario.id, row.requiredTiers]));

  const descriptors = (mode?: "subscription" | "one_time") => flows.map(({ scenarios, gaps, tierWidths, ...flow }): StorefrontFlowDescriptor => {
    type Requirement = StorefrontFlowDescriptor["tiers"][number]["scenarios"][number];
    const byTier = new Map<string, Requirement[]>();
    for (const { scenario, requiredTiers, checkoutEvidence } of scenarios) {
      if (mode === "one_time" && scenario.purchaseMode !== mode) continue;
      const row: Requirement = { id: scenario.id, result: scenario.control.kind === "none" ? "safety_only" : "passed" };
      const tiers = checkoutEvidence && mode === scenario.purchaseMode ? [...requiredTiers, "postgres_sandbox"] : requiredTiers;
      for (const tier of tiers) {
        const requirements = byTier.get(tier) ?? [];
        requirements.push(row);
        byTier.set(tier, requirements);
      }
    }
    const tiers = [...byTier].map(([id, scenarios]) => {
      const widths = tierWidths?.[id];
      return widths === undefined ? { id, scenarios } : { id, widths, scenarios };
    });
    return { ...flow, tiers, ...(mode || gaps === undefined ? {} : { gaps }) };
  });

  return deepFreeze({
    flows: descriptors(),
    checkoutRules,
    checkoutFlows: { one_time: descriptors("one_time"), subscription: descriptors("subscription") },
    checkoutEvidence: scenarioRows.filter(row => row.checkoutEvidence).map(row => row.scenario.id),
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
