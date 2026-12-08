import { expect } from "vitest";
import type { StorefrontCapability } from "../../../src/lifecycle/index.js";
import { knownChannels, knownTiers } from "../../../src/lifecycle/storefrontVerdictSchema.js";
import { storefrontAnchor } from "../../../src/storefront/index.js";
import { controlIdentity, effectiveControl, hasPolicyExpectation, POLICIES } from "../../../src/storefront/registry/scenarioControl.js";
import { isName, scenarioProblem } from "../../../src/storefront/registry/scenarioValidation.js";
import type {
  StorefrontFixtureDeclaration, StorefrontRegistryDefinition, StorefrontScenario,
} from "../../../src/storefront/registry/types.js";

type FixtureShape = Omit<StorefrontFixtureDeclaration, "scenarios">;

function assertFixtureShape(state: FixtureShape) {
  const field = (name: string) => `state ${state.id} ${name}`;
  expect(state.id, field("id")).toMatch(/^[a-z][a-z0-9_]*\.[a-z][a-z0-9_]*$/u);
  expect(["product", "cart", "checkout", "account"], field("surface")).toContain(state.surface);
  if (state.anchor !== null) expect(Object.hasOwn(storefrontAnchor.state, state.anchor), field(`anchor ${state.anchor}`)).toBe(true);
  expect(["address", "selection", "driven"], field("reach")).toContain(state.reach);
  expect(Number.isSafeInteger(state.clock) && state.clock >= 0, field("clock")).toBe(true);
  expect(state.seed, field("seed")).toMatch(/^[a-z0-9][a-z0-9_-]{0,63}$/u);
  expect(Array.isArray(state.obligations), field("obligations")).toBe(true);
  expect(state.obligations.length, field("obligations")).toBeGreaterThan(0);
  for (const obligation of state.obligations) {
    expect(obligation.fact, field("obligations.fact")).toMatch(/^[A-Z].+\.$/u);
    expect(Array.isArray(obligation.offers), field("obligations.offers")).toBe(true);
    for (const offer of obligation.offers) expect(Object.hasOwn(storefrontAnchor.action, offer), field(`obligations.offers ${offer}`)).toBe(true);
    expect(["catalogue", "buyer", "quote", "payment", "activation", "recovery", "account"], field("obligations.authority")).toContain(obligation.authority);
  }
}

function assertCapabilityShape(entry: StorefrontCapability) {
  const field = (name: string) => `capability ${entry.id} ${name}`;
  expect(Object.keys(entry).filter(key => key !== "liveQualification").sort(), field("fields"))
    .toEqual(["appliesTo", "closedBy", "id", "level", "meanwhile", "statement"]);
  expect(isName(entry.id), field("id")).toBe(true);
  expect(["supported", "unsupported"], field("level")).toContain(entry.level);
  expect(["platform", "provider_module", "store"], field("closedBy")).toContain(entry.closedBy);
  expect(entry.statement, field("statement")).toMatch(/^[A-Z][^.]*[a-z]$/u);
  expect(entry.meanwhile === null, field("meanwhile")).toBe(entry.level === "supported");
  if (entry.meanwhile !== null) expect(entry.meanwhile, field("meanwhile")).toMatch(/^[A-Z].+\.$/u);
  expect(Object.keys(entry.appliesTo).sort(), field("appliesTo")).toEqual(["id", "text"]);
  expect(isName(entry.appliesTo.id), field("appliesTo.id")).toBe(true);
  expect(entry.appliesTo.text, field("appliesTo.text")).toMatch(/^Stores (that|whose) /u);
  if (entry.liveQualification) {
    expect(entry.liveQualification.closedBy, field("liveQualification.closedBy")).toBe("provider_module");
    expect(entry.liveQualification.action, field("liveQualification.action")).toMatch(/\S/u);
  }
}

function assertUnique(values: readonly (string | number)[], field: string) {
  const seen = new Set<string | number>();
  for (const value of values) {
    expect(seen.has(value), `${field}: duplicate ${value}`).toBe(false);
    seen.add(value);
  }
}

/** Check raw installed declarations before selectors and requirements are projected. */
export function assertStorefrontRegistryDefinition(definition: StorefrontRegistryDefinition) {
  const { flows, fixtureStates, capabilities } = definition;
  assertUnique(flows.map(flow => flow.id), "flow id");
  assertUnique(fixtureStates.map(state => state.id), "state id");
  assertUnique(capabilities.map(capability => capability.id), "capability id");
  const scenarios = new Map<string, StorefrontScenario>();
  for (const flow of flows) {
    const field = (name: string) => `flow ${flow.id} ${name}`;
    expect(isName(flow.id), field("id")).toBe(true);
    expect(flow.channels.length, field("channels")).toBeGreaterThan(0);
    assertUnique(flow.channels.map(channel => channel.id), field("channels"));
    for (const channel of flow.channels) {
      expect(knownChannels, field(`channels ${channel.id}`)).toContain(channel.id);
      const widths = field(`channels ${channel.id} widths`);
      if (channel.id === "browser_ui") {
        expect(channel.widths?.length ?? 0, widths).toBeGreaterThan(0);
        assertUnique(channel.widths!, widths);
        for (const width of channel.widths!) expect(Number.isSafeInteger(width) && width > 0, `${widths} ${width}`).toBe(true);
      } else {
        expect(channel.widths, widths).toBeUndefined();
      }
    }
    for (const [tier, tierWidths] of Object.entries(flow.tierWidths ?? {})) {
      const label = field(`tierWidths ${tier}`);
      expect(knownTiers, label).toContain(tier);
      expect(tierWidths.length, label).toBeGreaterThan(0);
      assertUnique(tierWidths, label);
      for (const width of tierWidths) expect(Number.isSafeInteger(width) && width > 0, `${label} ${width}`).toBe(true);
    }
    for (const row of flow.scenarios) {
      const { id } = row.scenario;
      const label = `flow ${flow.id} scenario ${id}`;
      expect(isName(id), `${label} id`).toBe(true);
      expect(scenarios.has(id), `${label} id: duplicate`).toBe(false);
      scenarios.set(id, row.scenario);
      const problem = scenarioProblem(row.scenario);
      expect(problem, `${label} ${problem ?? ""}`).toBeNull();
      const { control, steps } = row.scenario;
      const identity = controlIdentity(effectiveControl(row.scenario, POLICIES[0], []));
      expect(control.action, `${label} control.action must be omitted when the runner does not emit it`).toBe(identity.action);
      if (control.kind === "other_policy") {
        expect(control.negates, `${label} control.negates must be null because the state follows the policy`).toBeNull();
        const target = steps.find(hasPolicyExpectation)!;
        for (const policy of Object.keys(target.byPolicy)) expect(POLICIES, `${label} byPolicy ${policy}`).toContain(policy);
      }
      assertUnique(row.requiredTiers, `${label} requiredTiers`);
      for (const tier of row.requiredTiers) expect(knownTiers, `${label} requiredTiers ${tier}`).toContain(tier);
      expect(row.readinessReason.trim(), `${label} readinessReason`).not.toBe("");
    }
  }

  const states = new Map(fixtureStates.map(state => [state.id, state]));
  const selections = new Map<string, string[]>();
  for (const state of fixtureStates) {
    assertFixtureShape(state);
    const field = (name: string) => `state ${state.id} ${name}`;
    let ids: readonly string[];
    if ("flow" in state.scenarios) {
      const selector = state.scenarios.flow;
      const target = flows.find(flow => flow.id === selector);
      expect(target, field(`scenarios.flow ${selector}`)).toBeDefined();
      expect(target!.scenarios.length, field(`scenarios.flow ${selector}`)).toBeGreaterThan(0);
      ids = target!.scenarios.map(row => row.scenario.id);
    } else {
      ids = state.scenarios;
    }
    assertUnique(ids, field("scenarios"));
    for (const id of ids) {
      expect(scenarios.has(id), field(`scenarios ${id}`)).toBe(true);
      if (state.reach === "selection") {
        const owners = selections.get(id) ?? [];
        owners.push(state.id);
        selections.set(id, owners);
      }
    }
    if (state.reach === "driven") {
      expect(state.anchor, field("anchor for driven reach")).not.toBeNull();
      const matches = ids.filter(id => scenarios.get(id)!.steps.some(step => step.kind === "expect" && step.state === state.anchor));
      expect(matches, field("reach requires exactly one scenario with a direct expect for its anchor")).toHaveLength(1);
    }
    if (state.supersededBy !== undefined) {
      expect(states.has(state.supersededBy), field(`supersededBy ${state.supersededBy}`)).toBe(true);
      expect(state.supersededBy, field("supersededBy self-link")).not.toBe(state.id);
    }
  }
  for (const state of fixtureStates) {
    const seen = new Set([state.id]);
    for (let target = state.supersededBy; target !== undefined; target = states.get(target)!.supersededBy) {
      expect(seen.has(target), `state ${state.id} supersededBy cycle at ${target}`).toBe(false);
      seen.add(target);
    }
  }
  for (const id of scenarios.keys()) {
    const owners = selections.get(id) ?? [];
    expect(owners, `scenario ${id} selection reach: ${owners.join(", ")}`).toHaveLength(1);
  }
  for (const capability of capabilities) assertCapabilityShape(capability);
}
