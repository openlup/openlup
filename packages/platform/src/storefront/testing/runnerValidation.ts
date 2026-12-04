import { storefrontAnchor } from "../index.js";
import type { StorefrontScenario } from "./contracts.js";
import { storefrontScenarios } from "./scenarios.js";
import {
  CONTROL_KINDS,
  ERROR_CODE,
  NAME,
  POLICIES,
  STEP_KINDS,
  STOP_PREFIX,
  URL_LIKE,
  type CommandMatcher,
  type EffectiveControl,
  type Measurement,
  type Progress,
  type ScenarioStep,
} from "./runnerTypes.js";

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

export const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
export const isName = (value: unknown): value is string => typeof value === "string" && NAME.test(value);
export const isCount = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
export const isNames = (value: unknown): boolean => Array.isArray(value) && value.every(isName);

/** `forbiddenStates`: `{ control: names, clean: { ruledOut: names, afterShowing?: { state, regressions: names } } }`. */
function isForbiddenStates(value: unknown): boolean {
  if (!isRecord(value) || !isNames(value.control) || !isRecord(value.clean) || !isNames(value.clean.ruledOut)) return false;
  const after = value.clean.afterShowing;
  return after === undefined || (isRecord(after) && isName(after.state) && isNames(after.regressions));
}

/** The first way a scenario object is malformed, or `null`. Nothing about it is trusted before this check. */
export function scenarioProblem(scenario: StorefrontScenario): string | null {
  const value = scenario as unknown as Record<string, unknown>;
  if (typeof value.title !== "string" || !isName(value.purchaseMode)) return "title must be a string and purchaseMode a name";
  if (!isRecord(value.requires) || !Array.isArray(value.requires.outcomes) || !value.requires.outcomes.every(isName)) return "requires.outcomes must be a list of names";
  if (!isRecord(value.budget) || !isCount(value.budget.creates)) return "budget.creates must be an integer, 0 or more";
  if (!isRecord(value.text) || !["stimulus", "safety", "progress", "control"].every((key) => typeof (value.text as Record<string, unknown>)[key] === "string")) return "text must hold the four sentences";
  if (!Array.isArray(value.steps) || value.steps.length === 0) return "steps must be a non-empty list";
  const steps = value.steps as unknown[];
  const isProgress = (progress: unknown) => isRecord(progress) && isName(progress.state) && Array.isArray(progress.offers) && progress.offers.every(isName);
  for (const [index, step] of steps.entries()) {
    if (!isRecord(step) || typeof step.kind !== "string" || !STEP_KINDS.has(step.kind)) return `step ${index} must have one of the kinds ${[...STEP_KINDS].join(", ")}`;
    if (step.kind === "act" && (!isName(step.action) || (step.twice !== undefined && typeof step.twice !== "boolean"))) return `step ${index} (act) needs an action name`;
    // Whether an action sends a create decides its own-request slot and the replay allowance: the scenario states it, the runner never guesses.
    if (step.kind === "act" && typeof step.submitsCreate !== "boolean") return `step ${index} (act) needs submitsCreate: true when the action sends a create, false when it does not`;
    if (step.kind === "act" && step.twice === true && step.submitsCreate !== true) return `step ${index} (act) performs its action twice to hold the first create, so it needs submitsCreate: true`;
    if (step.kind === "expect" && (!isProgress(step) || (step.byPolicy !== undefined && (!isRecord(step.byPolicy) || !Object.values(step.byPolicy).every(isProgress))))) {
      return `step ${index} (expect) needs a state name and a list of offered actions, also per policy`;
    }
    if (step.kind === "rearrange" && step.edit !== undefined && !isName(step.edit)) return `step ${index} (rearrange) edit must be a field name`;
    if (step.kind === "outcome" && !isName(step.outcome)) return `step ${index} (outcome) needs an outcome name`;
    if (step.kind === "outcome" && !(value.requires.outcomes as unknown[]).includes(step.outcome)) return `step ${index} (outcome) names ${String(step.outcome)}, which requires.outcomes does not list`;
  }
  const safety = value.safety;
  if (!isRecord(safety)) return "safety must be an object";
  const isStepIndex = (index: unknown) => isCount(index) && index < steps.length;
  for (const [rule, limit] of Object.entries(safety)) {
    if (limit === undefined) continue;
    const expected = rule === "attemptsPerDecline" ? "a boolean" : rule === "noAttemptAfter" ? "a step index"
      : rule === "forbiddenStates" ? "{ control: state names, clean: { ruledOut: state names, afterShowing?: { state, regressions: state names } } }" : "an integer, 0 or more";
    const valid = rule === "attemptsPerDecline" ? typeof limit === "boolean" : rule === "noAttemptAfter" ? isStepIndex(limit)
      : rule === "forbiddenStates" ? isForbiddenStates(limit) : isCount(limit);
    if (!valid) return `safety.${rule} must be ${expected}`;
  }
  const control = value.control;
  if (!isRecord(control) || typeof control.kind !== "string" || !CONTROL_KINDS.has(control.kind)) return `control.kind must be one of ${[...CONTROL_KINDS].join(", ")}`;
  if (control.negates !== null && !isName(control.negates)) return "control.negates must be a state name or null";
  if (control.outcomes !== undefined && control.outcomes !== "kept" && control.outcomes !== "skipped") return "control.outcomes must be kept or skipped";
  if (control.kind === "block_read") {
    if (!Array.isArray(control.commands) || control.commands.length === 0 || !control.commands.every((command) => command === "create" || command === "read")) return "control.commands must list create or read";
    if (!isStepIndex(control.from)) return "control.from must be the index of one of its steps";
    if (control.negates === null) return "a block_read control must negate a state";
  }
  if (control.kind === "omit_action") {
    if (!steps.some((step) => isRecord(step) && step.kind === "act" && step.action === control.action)) return "an omit_action control must name an action one of its act steps performs";
    if (control.negates === null) return "an omit_action control must negate a state";
  }
  if (control.kind === "other_policy") {
    const byPolicy = steps.find((step): step is { byPolicy: Record<string, unknown> } => isRecord(step) && step.kind === "expect" && isRecord(step.byPolicy));
    if (byPolicy === undefined || !POLICIES.every((policy) => Object.hasOwn(byPolicy.byPolicy, policy))) return `an other_policy control needs an expect step with byPolicy for ${POLICIES.join(" and ")}`;
  }
  return null;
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
