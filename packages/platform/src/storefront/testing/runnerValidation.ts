import { parseStorefrontVerdict } from "../../lifecycle/index.js";
import type { StorefrontCommandMatcher, StorefrontScenario } from "./contracts.js";
import { storefrontScenarios } from "./scenarios.js";
import { controlIdentity, effectiveControl, isName, isRecord, OPEN_SET_PATTERN, POLICIES, progressOf, scenarioProblem } from "../registry/index.js";
import {
  BUYER_FIELDS,
  CATALOGUE_VERSION,
  DEFAULT_KEY_HEADER,
  DEFAULT_QUIET_MS,
  DEFAULT_TIMEOUT_MS,
  RUN_ID,
  STOP_PREFIX,
  type Measurement,
  type ScenarioStep,
  type StorefrontRunOptions,
} from "./runnerTypes.js";

import type { JudgementPolicy, RunHeader } from "./runnerTrace.js";
import { utcInstant } from "./utcInstant.js";

export const OPTIONS_RECHECK = "call runStorefrontScenario again with the corrected options.";

export function refuse(code: string, observed: string, cause: string, fix: string, recheck = OPTIONS_RECHECK): TypeError {
  return new TypeError(`${code}: ${observed} Cause: ${cause} Fix: ${fix} Recheck: ${recheck}`);
}

export function invalid(observed: string, fix: string): TypeError {
  return refuse("storefront_run_input_invalid", observed, "the runner drives nothing until every option is valid.", fix);
}

export function nonNegative(value: number | undefined, fallback: number, name: string): number {
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) throw invalid(`${name} is ${String(value)}.`, `Pass ${name} as a finite number of milliseconds, 0 or more.`);
  return value;
}

export function resolveScenario(scenario: string | StorefrontScenario): StorefrontScenario {
  if (typeof scenario === "string") {
    const known = storefrontScenarios.find((entry) => entry.id === scenario);
    if (known === undefined) {
      throw refuse("storefront_scenario_unknown", `No scenario has the id ${JSON.stringify(scenario)}.`,
        "the runner runs the scenarios of storefrontScenarios by id.",
        `Pass one of ${storefrontScenarios.map((entry) => entry.id).join(", ")}.`);
    }
    return known;
  }
  if (typeof scenario !== "object" || scenario === null || !isName(scenario.id)) {
    throw refuse("storefront_scenario_unknown", "The scenario is neither a known id nor a scenario object with an id.",
      "the runner runs a scenario by id or a scenario object.", "Pass a scenario id from storefrontScenarios.");
  }
  const problem = scenarioProblem(scenario);
  if (problem !== null) throw invalid(`Scenario object ${scenario.id}: ${problem}.`, "Shape the scenario object as the entries of storefrontScenarios are shaped.");
  return scenario;
}

/** The state anchor a `stopAt` names: `checkout.<state>` for a state one of the scenario's expect steps names, under any policy. */
export function stopStateOf(stopAt: string, expectSteps: readonly (ScenarioStep & { kind: "expect" })[]): string {
  const states = new Set(expectSteps.flatMap((step) => [step.state, ...Object.values(step.byPolicy ?? {}).map((progress) => progress.state)]));
  const state = typeof stopAt === "string" && stopAt.startsWith(STOP_PREFIX) ? stopAt.slice(STOP_PREFIX.length) : null;
  if (state === null || !states.has(state)) {
    throw refuse("storefront_stop_state_unknown", `stopAt is ${JSON.stringify(String(stopAt)).slice(0, 80)}.`,
      "stop-at drives the clean run to a state the scenario expects, named checkout.<state>.",
      `Pass one of ${[...states].sort().map((name) => `${STOP_PREFIX}${name}`).join(", ")}.`);
  }
  return `state:${state}`;
}

export function matches(matcher: StorefrontCommandMatcher, request: { method: string; path: string }): boolean {
  if (typeof matcher === "function") {
    try {
      return matcher({ method: request.method, path: request.path }) === true;
    } catch {
      return false;
    }
  }
  return matcher.method.toUpperCase() === request.method.toUpperCase() && matcher.path === request.path;
}

export function visible(measurement: Measurement): boolean {
  return measurement.width > 0 && measurement.height > 0 && measurement.insideScrollArea
    && !measurement.hidden && !measurement.transparent && !measurement.coveredAtCentre;
}

export function fieldFillable(measurement: Measurement): boolean {
  return measurement.fillable ?? (measurement.width > 0 && measurement.height > 0 && !measurement.hidden);
}

export function whyHidden(measurement: Measurement): string {
  const reasons = [
    measurement.width > 0 && measurement.height > 0 ? null : "zero size",
    measurement.insideScrollArea ? null : "out of the buyer's reach",
    measurement.hidden ? "hidden" : null,
    measurement.transparent ? "transparent" : null,
    measurement.coveredAtCentre ? "covered at its centre" : null,
  ].filter((reason) => reason !== null);
  return reasons.join(", ");
}

/** Project diagnostic facts from the handle's fixed prefix before recording a fault. */
export function describeError(error: unknown): string {
  try {
    if (!(error instanceof Error)) return typeof error;
    const message: unknown = Object.getOwnPropertyDescriptor(error, "message")?.value;
    if (typeof message !== "string") return "Error";
    const settle = /^storefront_page_settle_timeout: (\d+) requests? did not finish within (\d+(?:\.\d+)?(?:e[+-]?\d+)?) ms(?=[:.])/u.exec(message);
    if (settle !== null) {
      return `storefront_page_settle_timeout: ${settle[1]} request${settle[1] === "1" ? "" : "s"} did not finish within ${settle[2]} ms.`;
    }
    for (const code of [
      "storefront_page_client_state_foreign_origin", "storefront_page_input_invalid",
      "storefront_observer_input_invalid", "storefront_observer_count_invalid",
      "storefront_observer_session_invalid", "storefront_observer_row_security",
    ]) {
      if (message.startsWith(`${code}: `)) return code;
    }
    return "Error";
  } catch {
    // A collaborator can reject with a proxy whose reflection traps throw.
    return "Error";
  }
}

export function describeStep(step: ScenarioStep, policy: string): string {
  if (step.kind === "act") return `act ${step.action}${step.twice === true ? " twice" : ""}`;
  if (step.kind === "expect") return `expect ${progressOf(step, policy).state}`;
  if (step.kind === "outcome") return `outcome ${step.outcome}`;
  if (step.kind === "rearrange" && step.edit !== undefined) return `rearrange editing ${step.edit}`;
  return step.kind;
}

const HTTP_TOKEN = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/u;

function inputMap(value: unknown, path: string): Record<string, unknown> {
  if (value === undefined) return {};
  if (!isRecord(value)) throw invalid(`${path} is not a map.`, `Pass ${path} as a record keyed by name.`);
  return value;
}

function anchorLocators(states: unknown, actions: unknown): Record<string, string> {
  const locators: Record<string, string> = {};
  for (const [field, namespace, input] of [["states", "state", states], ["actions", "action", actions]] as const) {
    const path = `adapter.${field}`;
    const map = inputMap(input, path);
    for (const name of Object.keys(map).sort()) {
      const selector = map[name];
      if (!OPEN_SET_PATTERN.test(name) || typeof selector !== "string" || selector.trim() === "") {
        throw invalid(`${path}.${name} is not a named selector.`,
          `Use unprefixed names matching ${OPEN_SET_PATTERN.source} and nonblank CSS selectors in ${path}.`);
      }
      locators[`${namespace}:${name}`] = selector;
    }
  }
  return locators;
}

function commandMatchers(input: unknown, path: string, headerPath: string): Map<string, StorefrontCommandMatcher> {
  const commands = new Map<string, StorefrontCommandMatcher>();
  const map = inputMap(input, path);
  for (const name of Object.keys(map).sort()) {
    const matcher = map[name];
    if (matcher === undefined) continue;
    const field = `${path}.${name}`;
    if (name === "keyHeader" && typeof matcher === "string") {
      throw invalid(`${field} is a nested header.`, `Move it to ${headerPath} beside ${path}.`);
    }
    if (!OPEN_SET_PATTERN.test(name)) {
      throw invalid(`${field} is not a command name.`, `Use names matching ${OPEN_SET_PATTERN.source} in ${path}.`);
    }
    if (typeof matcher === "function") {
      commands.set(name, matcher as StorefrontCommandMatcher);
      continue;
    }
    if (!isRecord(matcher) || typeof matcher.method !== "string" || !HTTP_TOKEN.test(matcher.method)
      || typeof matcher.path !== "string" || !matcher.path.startsWith("/") || /[?#]/u.test(matcher.path)) {
      throw invalid(`${field} is not a command matcher.`,
        `Pass ${field} as a predicate or { method, path } with an HTTP method token and a path starting with / without query or fragment.`);
    }
    commands.set(name, { method: matcher.method, path: matcher.path });
  }
  return commands;
}

function validateKeyHeader(value: unknown, path: string): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || !HTTP_TOKEN.test(value)) {
    throw invalid(`${path} is not an HTTP field-name token.`, `Pass ${path} as a nonempty HTTP header name without whitespace.`);
  }
  return value;
}

export function validateRunOptions(options: StorefrontRunOptions) {
  const scenario = resolveScenario(options.scenario);
  const { observer, adapter, proofFile, clock, outcomes } = options;
  if (typeof options.runId !== "string" || !RUN_ID.test(options.runId)) {
    throw invalid(`runId is ${JSON.stringify(String(options.runId)).slice(0, 60)}.`, "Pass a runId of 8 to 40 letters, digits and hyphens, new for every run.");
  }
  const channel = options.channel ?? "browser_ui";
  const timeoutMs = nonNegative(options.timeoutMs, DEFAULT_TIMEOUT_MS, "timeoutMs");
  const quietMs = nonNegative(options.quietMs, DEFAULT_QUIET_MS, "quietMs");
  if (channel === "browser_ui" && (typeof options.width !== "number" || !Number.isSafeInteger(options.width) || options.width <= 0)) {
    throw invalid(`width is ${String(options.width)} for the browser_ui channel.`, "Pass the page's viewport width in CSS pixels as a positive integer.");
  }
  if (outcomes !== undefined && (!isRecord(outcomes) || !Array.isArray(outcomes.capabilities) || typeof outcomes.produce !== "function")) {
    throw invalid("outcomes is not an outcome driver.", "Pass outcomes as { capabilities: outcome kinds the driver can produce, produce(outcome, { subject }) }, or leave it out.");
  }
  // A capability is recorded in the verdict, so one that is not a name is refused; a name the runner does not know is ignored.
  const badCapability = outcomes?.capabilities.findIndex((capability) => !isName(capability)) ?? -1;
  if (badCapability >= 0) {
    throw refuse("storefront_run_input_invalid", `outcomes.capabilities[${badCapability}] is ${JSON.stringify(outcomes!.capabilities[badCapability]) ?? String(outcomes!.capabilities[badCapability])}, not a name matching ^[a-z][a-z0-9_]*$.`,
      "the runner records every declared capability in the verdict, so each must be a name.", "Declare each capability as an outcome kind name, such as settled.");
  }
  const policy = POLICIES.find(candidate => candidate === proofFile?.changedPayloadPolicy) ?? POLICIES[0];
  const autoProgress = [...(adapter?.autoProgress ?? proofFile?.autoProgress ?? [])];
  const control = effectiveControl(scenario, policy, autoProgress);
  const expectSteps = scenario.steps.filter((step): step is ScenarioStep & { kind: "expect" } => step.kind === "expect");
  const stopState = options.stopAt === undefined ? undefined : stopStateOf(options.stopAt, expectSteps);
  const commands = commandMatchers(options.commands, "commands", "keyHeader");
  const callerKeyHeader = validateKeyHeader(options.keyHeader, "keyHeader");
  const locators = anchorLocators(adapter?.states, adapter?.actions);
  const adapterCommands = commandMatchers(adapter?.commands, "adapter.commands", "adapter.keyHeader");
  const keyHeader = validateKeyHeader(adapter?.keyHeader, "adapter.keyHeader") ?? callerKeyHeader ?? DEFAULT_KEY_HEADER;
  for (const [name, matcher] of adapterCommands) commands.set(name, matcher);
  if (!commands.has("create")) throw invalid("No create matcher is given.", "Pass commands.create, or give the adapter commands.create.");
  if (control.blocked.includes("read") && !commands.has("read")) throw invalid(`Scenario ${scenario.id} blocks reads but no read matcher is given.`, "Pass commands.read, or give the adapter commands.read.");
  const names = ["create", "read", ...[...commands.keys()].filter(name => name !== "create" && name !== "read").sort()];
  const matchers = names.flatMap(name => {
    const matcher = commands.get(name);
    return matcher === undefined ? [] : [[name, matcher] as const];
  });
  const started = clock.now();
  utcInstant(started);
  const recheck = (adapter?.recheck ?? proofFile?.recheck)?.replaceAll("{scenario}", scenario.id)
    ?? `Run scenario ${scenario.id} again with the same harness.`;
  // Keep the command key header under commands in verdict metadata, as before it moved beside the matchers.
  const adapterFields = adapter === undefined ? [] : [...new Set(Object.keys(adapter)
    .filter((key) => (adapter as Record<string, unknown>)[key] !== undefined)
    .map((key) => key === "keyHeader" ? "commands" : key))].sort();
  const declared = [...(outcomes?.capabilities ?? [])];
  const identity = {
    runId: options.runId,
    tier: options.tier,
    profile: options.profile,
    channel,
    ...(options.width === undefined ? {} : { width: options.width }),
    build: { source: options.build.source ?? "claimed", packages: options.build.packages, clients: options.build.clients, proofFile: options.build.proofFile },
    harness: {
      runnerVersion: options.harness.runnerVersion,
      catalogueVersion: CATALOGUE_VERSION,
      adapter: adapter === undefined
        ? { kind: "default", fields: [], digest: null }
        : { kind: "custom", fields: adapterFields, digest: options.harness.adapterDigest ?? null },
      autoProgress,
      observer: observer.kind,
      declaredOutcomes: [...declared].sort(),
    },
  };
  // Validate verdict metadata before admission or viewport measurement.
  const text = JSON.stringify({
    ...identity, formatVersion: 1, scenario: scenario.id, completedAt: utcInstant(started),
    control: { ...controlIdentity(control), applied: false },
    result: "not_run", stimulus: {}, steps: [], findings: [], durations: { totalMs: 0, byPhase: {} },
  });
  const probe = parseStorefrontVerdict(text);
  if (!probe.ok) throw invalid(`The options give a verdict the parser refuses: ${probe.refusal.observed}`, probe.refusal.fix);
  const { build, harness } = JSON.parse(text) as Pick<RunHeader["identity"], "build" | "harness">;
  const header: RunHeader = {
    identity: { ...identity, build, harness }, started, declared,
    matchers: matchers.map(([name]) => name),
    isolates: typeof options.page.clearClientState === "function",
  };
  const judgement: JudgementPolicy = {
    changedPayloadPolicy: policy, autoProgress, recheck,
    stopAt: stopState === undefined ? null : { request: options.stopAt!, anchor: stopState },
  };
  return { scenario, header, judgement, control, matchers, keyHeader, locators, timeoutMs, quietMs };
}

export function validateViewport(options: StorefrontRunOptions, channel: RunHeader["identity"]["channel"]): void {
  const known = options.page.width();
  if (channel === "browser_ui" && known !== null && known !== options.width) {
    throw invalid(`width is ${String(options.width)} but the page's viewport is ${known} CSS pixels wide.`, "Pass the width the page is driven at.");
  }
}

export function declaredBuyerFields(proofFile: StorefrontRunOptions["proofFile"]): string[] {
  return Object.entries(proofFile?.buyer ?? {}).filter(([field, value]) => BUYER_FIELDS.has(field) && typeof value === "string").map(([field]) => field);
}
