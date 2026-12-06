import type { StorefrontScenario } from "./types.js";

type ScenarioStep = StorefrontScenario["steps"][number];
type ExpectStep = Extract<ScenarioStep, { kind: "expect" }>;
type Progress = Pick<ExpectStep, "state" | "offers">;

type ControlIdentity = {
  readonly kind: string;
  readonly action?: string;
  readonly negates: string | null;
};

export type EffectiveControl = ControlIdentity & {
  readonly start: number;
  readonly blocked: NonNullable<StorefrontScenario["control"]["commands"]>;
  readonly omit: number | null;
  readonly skipOutcomesFrom: number;
  readonly cleanSkip: number | null;
};

/** The changed-payload policies; an absent or unknown policy reads as the first. */
export const POLICIES = ["refuse_changed", "update_in_place"] as const;

/** The progress an expect step asks for under a changed-payload policy. */
export function progressOf(step: ExpectStep, policy: string): Progress {
  const byPolicy = step.byPolicy;
  return byPolicy !== undefined && Object.hasOwn(byPolicy, policy) ? byPolicy[policy]! : step;
}

export function hasPolicyExpectation(step: ScenarioStep): step is ExpectStep & Required<Pick<ExpectStep, "byPolicy">> {
  return step.kind === "expect" && step.byPolicy !== undefined;
}

/** The part of an effective control recorded in a format-1 verdict. */
export function controlIdentity({ kind, action, negates }: EffectiveControl): ControlIdentity {
  return { kind, ...(action === undefined ? {} : { action }), negates };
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
    const at = scenario.steps.findIndex(hasPolicyExpectation);
    const step = scenario.steps[at] as ExpectStep;
    const other = POLICIES.find((candidate) => candidate !== policy) ?? POLICIES[0];
    return { kind: "other_policy", negates: progressOf(step, other).state, start: at, blocked: [], omit: null, skipOutcomesFrom: none, cleanSkip: null };
  }
  return { kind: control.kind, negates: control.negates, start: none, blocked: [], omit: null, skipOutcomesFrom: none, cleanSkip: null };
}
