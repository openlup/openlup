import type { StorefrontScenario } from "./contracts.js";
import type { CauseOf, FindingCode } from "./findings.js";
import {
  LEDGER_HARM,
  PAID_STATES,
  RUN_FAULTS,
  type AddFinding,
  type EffectiveControl,
  type Judged,
  type Ledger,
  type RunName,
  type RunRecord,
  type VerdictFinding,
  type VerdictStep,
} from "./runnerTypes.js";

/**
 * Ledger harm a run proved before a fault outranks the fault: harm in the
 * clean run before a fault in the control run, or harm at or before the
 * fault's step in the same run. The fault then ranks right below the ledger
 * checks, still above the budget, so the result is `failed`.
 */
export function rankFaultsBelowProvenHarm(judged: readonly Judged[]): Judged[] {
  const harm = judged.filter((entry) => LEDGER_HARM.has(entry.finding.code));
  const provenBefore = (fault: VerdictFinding) => harm.some(({ finding }) => (finding.run === "clean" && fault.run === "control")
    || (finding.run === fault.run && finding.step !== null && fault.step !== null && finding.step <= fault.step));
  return judged.map((entry) => RUN_FAULTS.has(entry.key) && provenBefore(entry.finding) ? { ...entry, group: 5, rank: 2 } : entry);
}

function anchorsForJudgement(record: RunRecord, step: VerdictStep): readonly string[] {
  const kept = record.controlAnchors.get(step.index);
  if (kept === undefined) return step.observedAnchors;
  // Keep the settled ordering for existing findings, then include transient evidence once.
  return [...new Set([...step.observedAnchors, ...kept])];
}

/** Ledger safety and forbidden states, judged over the steps a run recorded: valid for a run stopped early too. */
export function judgeSafety(
  record: RunRecord,
  scenario: StorefrontScenario,
  describe: (index: number, run: RunName) => string,
  add: AddFinding,
): void {
  const { run, steps } = record;
  const where = (step: VerdictStep) => describe(step.index, run);
  const anchors = (step: VerdictStep) => anchorsForJudgement(record, step);
  const safety = scenario.safety;
  const limits = [
    ["duplicate_order", "payableOrders", safety.maxPayableOrders],
    ["duplicate_hold", "holds", safety.maxHolds],
    ["duplicate_capture", "captures", safety.maxCaptures],
    ["second_attempt", "attempts", safety.maxAttempts],
  ] as const satisfies readonly (readonly [FindingCode, keyof Ledger, number | undefined])[];
  for (const [code, field, limit] of limits) {
    if (limit === undefined) continue;
    const over = steps.find((step) => step.ledger !== null && step.ledger[field] > limit);
    if (over !== undefined) add(code, "only", run, over.index, { at: where(over), count: over.ledger![field], limit });
  }
  if (safety.noAttemptAfter !== undefined) {
    const base = steps.find((step) => step.index === safety.noAttemptAfter)?.ledger;
    const over = base == null ? undefined : steps.find((step) => step.index > safety.noAttemptAfter! && step.ledger !== null && step.ledger.attempts > base.attempts);
    if (over !== undefined) add("second_attempt", "only", run, over.index, { at: where(over), count: over.ledger!.attempts, limit: base!.attempts });
  }
  if (safety.attemptsPerDecline === true) {
    const allowed = (step: VerdictStep) => (record.declines.get(step.index) ?? 0) + 1;
    const over = steps.find((step) => step.ledger !== null && step.ledger.attempts > allowed(step));
    if (over !== undefined) add("second_attempt", "only", run, over.index, { at: where(over), count: over.ledger!.attempts, limit: allowed(over) });
  }
  const paid = steps.find((step) => step.ledger !== null && (step.ledger.captures < 1 || step.ledger.payableOrders !== 0)
    && anchors(step).some((name) => PAID_STATES.has(name)));
  if (paid !== undefined) {
    add("forbidden_state_shown", "paid_without_capture", run, paid.index, {
      at: where(paid), name: anchors(paid).filter((name) => PAID_STATES.has(name)).join(", "),
      detail: `${paid.ledger!.captures} captures and ${paid.ledger!.payableOrders} payable orders`,
    });
  }
  const forbidden = safety.forbiddenStates;
  if (forbidden !== undefined) {
    // Per run. The control run blocks the status reads, so any outcome it shows is one it cannot know; the clean run
    // may never show a ruled-out outcome, nor regress to a pre-outcome state once it showed the expected one.
    const anchorsOf = (states: readonly string[]) => new Set(states.map((state) => `state:${state}`));
    const firstShowing = (names: ReadonlySet<string>, from: number) => steps.find((step) => step.index >= from && anchors(step).some((name) => names.has(name)));
    const report = (step: VerdictStep, names: ReadonlySet<string>, cause: CauseOf<"forbidden_state_shown">, detail?: string) => add("forbidden_state_shown", cause, run, step.index, {
      at: where(step), name: anchors(step).filter((name) => names.has(name)).join(", "), ...(detail === undefined ? {} : { detail }),
    });
    if (run === "control") {
      const names = anchorsOf(forbidden.control);
      const shown = firstShowing(names, 0);
      if (shown !== undefined) report(shown, names, "unknowable");
    } else {
      const ruledOut = anchorsOf(forbidden.clean.ruledOut);
      const shown = firstShowing(ruledOut, 0);
      if (shown !== undefined) report(shown, ruledOut, "ruled_out");
      const after = forbidden.clean.afterShowing;
      const outcome = after === undefined ? undefined : steps.find((step) => step.observedAnchors.includes(`state:${after.state}`));
      if (after !== undefined && outcome !== undefined) {
        const regressions = anchorsOf(after.regressions);
        const back = firstShowing(regressions, outcome.index);
        if (back !== undefined) report(back, regressions, "regression", `state:${after.state}`);
      }
    }
  }
}

export function judgeRecords(
  records: readonly RunRecord[],
  scenario: StorefrontScenario,
  control: EffectiveControl,
  describe: (index: number, run: RunName) => string,
  add: AddFinding,
): boolean {
  for (const record of records) {
    const { run, steps } = record;
    const where = (step: VerdictStep) => describe(step.index, run);
    judgeSafety(record, scenario, describe, add);
    if (run === "control") {
      // Judged over every recorded control step, also when the control run stopped.
      if (control.kind === "block_read" && record.blockedObservations === 0) add("control_not_applied", "only", run, null, { at: "The control run" });
      const negated = control.negates === null ? null : `state:${control.negates}`;
      const reached = negated === null ? undefined : steps.find((step) => step.index >= control.start && anchorsForJudgement(record, step).includes(negated));
      if (reached !== undefined) {
        const reads = steps.filter((step) => step.index >= control.start && step.index <= reached.index)
          .reduce((sum, step) => sum + (record.observedAt.get(step.index) ?? 0), 0);
        if (control.kind === "omit_action" && reads > 0) {
          add("auto_progress_undeclared", "only", run, reached.index, { at: where(reached), name: negated!, detail: control.action!, count: reads });
        } else {
          add("vacuous_progress", control.kind === "omit_action" ? "omitted" : control.kind === "other_policy" ? "other_policy" : "blocked", run, reached.index, {
            at: where(reached), name: negated!, ...(control.action === undefined ? {} : { detail: control.action }),
          });
        }
      }
    }
    if (record.stopped) continue;
    const last = steps.at(-1)?.ledger ?? null;
    if (record.databaseBefore !== null && record.databaseAfter !== null && last !== null) {
      const added = record.databaseAfter - record.databaseBefore;
      if (added > last.payableOrders) add("order_outside_subject", "only", run, null, { at: `The ${run} run`, count: added, limit: last.payableOrders });
      else if (added < last.payableOrders) add("observer_failed", "unattributable", run, null, { at: `The ${run} run`, count: added, limit: last.payableOrders });
    }
    if (record.matched.create > 0 && last !== null && last.orders === 0) {
      add("observer_subject_unseen", "no_order_after_create", run, null, { at: `The ${run} run`, count: record.matched.create });
    }
    const firstOrder = steps.find((step) => step.ledger !== null && step.ledger.orders > 0);
    if (firstOrder !== undefined && !record.createSteps.has(firstOrder.index)) add("stimulus_not_create", "only", run, firstOrder.index, { at: where(firstOrder) });
    if (run === "clean") {
      if (record.matched.create === 0) add("adapter_matcher_unmatched", "create", run, null, { at: "The clean run" }, "commands.create");
      if (control.blocked.includes("read") && [...record.observedAt.values()].every((count) => count === 0)) {
        add("adapter_matcher_unmatched", "read", run, null, { at: "The clean run" }, "commands.read");
      }
      if (control.blocked.length > 0 && record.blockedSetSeen === 0) {
        add("adapter_matcher_unmatched", "blocked_set", run, null, { at: "The clean run", name: `step ${control.start}`, detail: control.blocked.join(" or ") }, "commands");
      }
    }
  }
  const controlRun = records.find((record) => record.run === "control");
  return controlRun === undefined ? false
    : control.kind === "block_read" ? controlRun.blockedObservations > 0
      : control.kind === "omit_action" ? controlRun.steps.some((step) => step.index === control.omit)
        : control.kind === "other_policy";
}
