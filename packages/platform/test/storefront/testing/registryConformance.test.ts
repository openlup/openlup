import { expect, it } from "vitest";
import { storefrontRegistryDefinition } from "../../../src/storefront-registry/definition.js";
import type { StorefrontRegistryDefinition } from "../../../src/storefront-registry/types.js";
import { assertStorefrontRegistryDefinition } from "./registryConformance.js";

type Mutable<T> = { -readonly [K in keyof T]: Mutable<T[K]> };
type Definition = Mutable<StorefrontRegistryDefinition>;
const fresh = () => structuredClone(storefrontRegistryDefinition) as Definition;
const flow = (definition: Definition) => definition.flows[0]!;
const row = (definition: Definition) => flow(definition).scenarios[0]!;
const scenario = (definition: Definition, id: string) => flow(definition).scenarios.find(item => item.scenario.id === id)!.scenario;
const channel = (definition: Definition) => flow(definition).channels[0]!;
const state = (definition: Definition) => definition.fixtureStates[0]!;
const selection = (definition: Definition) => definition.fixtureStates.find(item => item.id === "cart.with_selection")!;
const driven = (definition: Definition) => definition.fixtureStates.find(item => item.id === "checkout.pending_attempt")!;
const claim = (definition: Definition) => definition.capabilities[0]!;

it("accepts the raw installed registry and shared applicability IDs", () => {
  expect(storefrontRegistryDefinition.capabilities.filter(entry => entry.appliesTo.id === "subscriptions")).toHaveLength(2);
  assertStorefrontRegistryDefinition(storefrontRegistryDefinition);
});

it("accepts repeated matching steps in one driven scenario and a terminating supersession chain", () => {
  const definition = fresh();
  const scenario = flow(definition).scenarios.find(item => item.scenario.id === "reload_pending_attempt")!.scenario;
  scenario.steps.push({ kind: "expect", state: "awaiting_authority", offers: [] });
  const [first, second, third] = definition.fixtureStates;
  first!.supersededBy = second!.id;
  second!.supersededBy = third!.id;
  assertStorefrontRegistryDefinition(definition);
});

const cases: readonly (readonly [name: string, diagnostic: string, mutate: (definition: Definition) => void])[] = [
  ["duplicate flow", "flow id: duplicate purchase_continuation", d => { d.flows.push(flow(d)); }],
  ["duplicate scenario", "scenario lost_response_reload id: duplicate", d => { flow(d).scenarios.push(row(d)); }],
  ["scenario in two flows", "flow another scenario lost_response_reload id: duplicate", d => {
    d.flows.push({ ...flow(d), id: "another" });
  }],
  ["duplicate state", "state id: duplicate browse.default", d => { d.fixtureStates.push(state(d)); }],
  ["duplicate capability", "capability id: duplicate mixed_purchase_modes_per_order", d => { d.capabilities.push(claim(d)); }],
  ["invalid scenario shape", "scenario lost_response_reload budget.creates", d => { row(d).scenario.budget.creates = -1; }],
  ["action on block_read", "scenario lost_response_reload control.action", d => {
    row(d).scenario.control.action = "continue_payment";
  }],
  ["action on none", "scenario duplicate_submit control.action", d => {
    scenario(d, "duplicate_submit").control.action = "place_order";
  }],
  ["action on other_policy", "scenario lost_response_edited_payload control.action", d => {
    scenario(d, "lost_response_edited_payload").control.action = "place_order";
  }],
  ["declared negation on other_policy", "scenario lost_response_edited_payload control.negates", d => {
    scenario(d, "lost_response_edited_payload").control.negates = "paid";
  }],
  ["unexecutable policy target", "scenario lost_response_edited_payload byPolicy unknown_policy", d => {
    const target = scenario(d, "lost_response_edited_payload").steps.find(step => step.kind === "expect" && step.byPolicy);
    if (target?.kind !== "expect") throw new Error("Missing policy expectation in test scenario");
    target.byPolicy!.unknown_policy = { state: "paid", offers: [] };
  }],
  ["duplicate tier", "requiredTiers: duplicate fixture_preview", d => { row(d).requiredTiers.push("fixture_preview"); }],
  ["unknown tier", "requiredTiers unknown_tier", d => { row(d).requiredTiers.push("unknown_tier"); }],
  ["empty channels", "flow purchase_continuation channels", d => { flow(d).channels = []; }],
  ["duplicate channel", "channels: duplicate browser_ui", d => { flow(d).channels.push(channel(d)); }],
  ["unknown channel", "channels unknown_channel", d => { channel(d).id = "unknown_channel"; }],
  ["missing widths", "channels browser_ui widths", d => { delete channel(d).widths; }],
  ["empty widths", "channels browser_ui widths", d => { channel(d).widths = []; }],
  ["duplicate width", "widths: duplicate 320", d => { channel(d).widths = [320, 320]; }],
  ...[0, -320, 1.5, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1].map((width) =>
    [`width ${width}`, `channels browser_ui widths ${width}`, (d: Definition) => { channel(d).widths = [width]; }] as const),
  ["blank reason", "scenario lost_response_reload readinessReason", d => { row(d).readinessReason = " \t "; }],
  ["blank supplemental reason", "scenario client_action_pending_reload_return readinessReason", d => {
    flow(d).scenarios.at(-1)!.readinessReason = " ";
  }],
  ["unknown selector", "state cart.with_selection scenarios.flow missing", d => { selection(d).scenarios = { flow: "missing" }; }],
  ["empty selector", "state cart.with_selection scenarios.flow purchase_continuation", d => { flow(d).scenarios = []; }],
  ["unknown association", "state browse.default scenarios missing", d => { state(d).scenarios = ["missing"]; }],
  ["duplicate association", "state browse.default scenarios: duplicate duplicate_submit", d => {
    state(d).scenarios = ["duplicate_submit", "duplicate_submit"];
  }],
  ["zero selection matches", "scenario lost_response_reload selection reach", d => { selection(d).reach = "address"; }],
  ["multiple selection matches", "scenario lost_response_reload selection reach: browse.default, cart.with_selection", d => {
    state(d).reach = "selection";
    state(d).scenarios = ["lost_response_reload"];
  }],
  ["missing driven anchor", "state checkout.pending_attempt anchor", d => { driven(d).anchor = null; }],
  ["zero driven matches", "state checkout.pending_attempt reach", d => { driven(d).scenarios = ["duplicate_submit"]; }],
  ["multiple driven matches", "state checkout.pending_attempt reach", d => {
    driven(d).scenarios = ["reload_pending_attempt", "client_action_pending_reload_return"];
  }],
  ["invented anchor", "state browse.default anchor invented_state", d => { state(d).anchor = "invented_state" as never; }],
  ["invented offer", "state browse.default obligations.offers invented_action", d => {
    state(d).obligations[0]!.offers = ["invented_action" as never];
  }],
  ["missing obligations", "state browse.default obligations", d => { state(d).obligations = []; }],
  ["unknown supersession", "state browse.default supersededBy missing.state", d => { state(d).supersededBy = "missing.state"; }],
  ["self supersession", "state browse.default supersededBy self-link", d => { state(d).supersededBy = state(d).id; }],
  ["supersession cycle", "state browse.default supersededBy cycle", d => {
    const [first, second, third] = d.fixtureStates;
    first!.supersededBy = second!.id;
    second!.supersededBy = third!.id;
    third!.supersededBy = first!.id;
  }],
  ["unknown capability level", "capability mixed_purchase_modes_per_order level", d => { claim(d).level = "planned"; }],
  ["inconsistent capability remedy", "capability mixed_purchase_modes_per_order meanwhile", d => { claim(d).meanwhile = null; }],
];

it.each(cases)("rejects %s before projection", (_name, diagnostic, mutate) => {
  const definition = fresh();
  mutate(definition);
  expect(() => assertStorefrontRegistryDefinition(definition)).toThrow(diagnostic);
});
