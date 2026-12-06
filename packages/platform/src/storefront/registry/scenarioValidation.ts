import type { StorefrontScenario } from "./types.js";
import { POLICIES } from "./scenarioControl.js";

/** Name grammar shared by scenario declarations and verdict v1 open sets. */
export const OPEN_SET_PATTERN = /^[a-z][a-z0-9_]*$/;
const STEP_KINDS: ReadonlySet<string> = new Set(["arrange", "rearrange", "withhold", "act", "reload", "expect", "outcome"]);
const CONTROL_KINDS: ReadonlySet<string> = new Set(["none", "block_read", "omit_action", "other_policy"]);

export const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
export const isName = (value: unknown): value is string => typeof value === "string" && OPEN_SET_PATTERN.test(value);
const isCount = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
const isNames = (value: unknown): boolean => Array.isArray(value) && value.every(isName);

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
