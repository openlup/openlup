import { storefrontAnchor } from "../index.js";
import type { StorefrontScenario } from "./contracts.js";
import { storefrontScenarios } from "./scenarios.js";
import { scenarioProblem } from "./scenarioValidation.js";
import {
  ERROR_CODE,
  NAME,
  POLICIES,
  STOP_PREFIX,
  URL_LIKE,
  type CommandMatcher,
  type EffectiveControl,
  type Measurement,
  type Progress,
  type ScenarioStep,
} from "./runnerTypes.js";

export { isName, isRecord } from "./scenarioValidation.js";

export function refuse(code: string, observed: string, cause: string, fix: string): TypeError {
  return new TypeError(`${code}: ${observed} Cause: ${cause} Fix: ${fix} Recheck: call runStorefrontScenario again with the corrected options.`);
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
  if (typeof scenario !== "object" || scenario === null || typeof scenario.id !== "string" || !NAME.test(scenario.id)) {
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

export function matches(matcher: CommandMatcher, request: { method: string; path: string }): boolean {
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

/** A fault's code and first sentence when it carries one, with every URL replaced by `<url>`, else its name; never a body, a credential or a query. */
export function describeError(error: unknown): string {
  if (error instanceof Error) {
    const coded = ERROR_CODE.exec(error.message.replace(URL_LIKE, "<url>"));
    if (coded !== null) return `${coded[1]}: ${coded[2]}`.slice(0, 300);
    return error.name;
  }
  return typeof error;
}

/** The progress an expect step asks for under a changed-payload policy. */
export function progressOf(step: ScenarioStep & { kind: "expect" }, policy: string): Progress {
  const byPolicy = step.byPolicy;
  return byPolicy !== undefined && Object.hasOwn(byPolicy, policy) ? byPolicy[policy]! : step;
}

export function describeStep(step: ScenarioStep, policy: string): string {
  if (step.kind === "act") return `act ${step.action}${step.twice === true ? " twice" : ""}`;
  if (step.kind === "expect") return `expect ${progressOf(step, policy).state}`;
  if (step.kind === "outcome") return `outcome ${step.outcome}`;
  if (step.kind === "rearrange" && step.edit !== undefined) return `rearrange editing ${step.edit}`;
  return step.kind;
}

export function effectiveControl(scenario: StorefrontScenario, policy: string, autoProgress: readonly string[]): EffectiveControl {
  const control = scenario.control;
  const none = Number.POSITIVE_INFINITY;
  const skipped = control.outcomes === "skipped";
  if (control.kind === "block_read") {
    const from = control.from ?? 0;
    return { kind: "block_read", negates: control.negates, start: from, blocked: control.commands ?? [], omit: null, skipOutcomesFrom: skipped ? from : none, cleanSkip: null };
  }
  if (control.kind === "omit_action") {
    const action = control.action ?? "";
    const at = scenario.steps.findIndex((step) => step.kind === "act" && step.action === action);
    // A UI that performs the action by itself, as declared: neither run performs it, and the control blocks status
    // reads from the step before it, so a state the server reported is told from one shown without a read.
    if (autoProgress.includes(action)) {
      return { kind: "block_read", negates: control.negates, start: Math.max(0, at - 1), blocked: ["read"], omit: null, skipOutcomesFrom: at + 1, cleanSkip: at };
    }
    return { kind: "omit_action", action, negates: control.negates, start: at, blocked: [], omit: at, skipOutcomesFrom: skipped ? at + 1 : none, cleanSkip: null };
  }
  if (control.kind === "other_policy") {
    const at = scenario.steps.findIndex((step) => step.kind === "expect" && step.byPolicy !== undefined);
    const step = scenario.steps[at] as ScenarioStep & { kind: "expect" };
    const other = POLICIES.find((candidate) => candidate !== policy) ?? POLICIES[0];
    return { kind: "other_policy", negates: progressOf(step, other).state, start: at, blocked: [], omit: null, skipOutcomesFrom: none, cleanSkip: null };
  }
  return { kind: control.kind, negates: control.negates, start: none, blocked: [], omit: null, skipOutcomesFrom: none, cleanSkip: null };
}

/** The adapter's `actions`, keyed by full anchor name: a state name becomes `state:<name>`, any other `action:<name>`. */
export function anchorLocators(actions: Readonly<Record<string, string>> | undefined): Record<string, string> {
  const locators: Record<string, string> = {};
  for (const [name, locator] of Object.entries(actions ?? {})) {
    locators[Object.hasOwn(storefrontAnchor.state, name) ? `state:${name}` : `action:${name}`] = locator;
  }
  return locators;
}
