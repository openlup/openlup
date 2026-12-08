import { parseStorefrontVerdict, type StorefrontVerdict } from "../../lifecycle/index.js";
import { controlIdentity, effectiveControl, POLICIES, progressOf } from "../registry/index.js";
import type { StorefrontScenario } from "./contracts.js";
import { findingText, type CauseOf, type FindingCode } from "./findings.js";
import { JUDGEMENT } from "./judgement.js";
import { REPLAYS_PER_ACTION, type RequestFacts } from "./requestClass.js";
import { commandEntry, requestFold, type ResolvedRequest } from "./runnerRequests.js";
import { projectLedger, type Arrival, type JudgementPolicy, type Locator, type Measured, type Observation, type PassTrace, type RunHeader, type RunTrace, type Termination } from "./runnerTrace.js";
import {
  FIELD_OUTCOME, KNOWN_OUTCOMES, LEDGER_HARM, NON_PAYMENT_OUTCOMES, ON_EARLIER_ATTEMPT, PAID_STATES, RUN_FAULTS, SETTLING_OUTCOMES,
  type AddFinding, type EffectiveControl, type FieldNeed, type Judged, type Ledger, type RunName,
  type VerdictFinding, type VerdictStep,
} from "./runnerTypes.js";
import { describeStep, OPTIONS_RECHECK } from "./runnerValidation.js";
import { utcInstant } from "./utcInstant.js";

type Counts = ReturnType<ReturnType<typeof requestFold>["counts"]>;
type JudgedPass = Counts & {
  run: RunName;
  steps: VerdictStep[];
  controlAnchors: Map<number, Set<string>>;
  declines: Map<number, number>;
  databaseBefore: number | null;
  databaseAfter: number | null;
  stopped: boolean;
};

/**
 * Ledger harm a run proved before a fault outranks the fault: harm in the
 * clean run before a fault in the control run, or harm at or before the
 * fault's step in the same run. The fault then ranks right below the ledger
 * checks, still above the budget, so the result is `failed`.
 */
function rankFaultsBelowProvenHarm(judged: readonly Judged[]): Judged[] {
  const harm = judged.filter((entry) => LEDGER_HARM.has(entry.finding.code));
  const provenBefore = (fault: VerdictFinding) => harm.some(({ finding }) => (finding.run === "clean" && fault.run === "control")
    || (finding.run === fault.run && finding.step !== null && fault.step !== null && finding.step <= fault.step));
  return judged.map((entry) => RUN_FAULTS.has(entry.key) && provenBefore(entry.finding) ? { ...entry, group: 5, rank: 2 } : entry);
}

function anchorsForJudgement(record: JudgedPass, step: VerdictStep): readonly string[] {
  const kept = record.controlAnchors.get(step.index);
  if (kept === undefined) return step.observedAnchors;
  // Keep the settled ordering for existing findings, then include transient evidence once.
  return [...new Set([...step.observedAnchors, ...kept])];
}

/** Ledger safety and forbidden states, judged over the steps a run recorded: valid for a run stopped early too. */
function judgeSafety(
  record: JudgedPass,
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

function judgePasses(
  records: readonly JudgedPass[],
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
    const creates = record.matched.get("create") ?? 0;
    if (creates > 0 && last !== null && last.orders === 0) {
      add("observer_subject_unseen", "no_order_after_create", run, null, { at: `The ${run} run`, count: creates });
    }
    const firstOrder = steps.find((step) => step.ledger !== null && step.ledger.orders > 0);
    if (firstOrder !== undefined && !record.createSteps.has(firstOrder.index)) add("stimulus_not_create", "only", run, firstOrder.index, { at: where(firstOrder) });
    if (run === "clean") {
      if (creates === 0 && scenario.budget.creates > 0) add("adapter_matcher_unmatched", "create", run, null, { at: "The clean run" }, "commands.create");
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

export function fieldStatus(measured: Measured | null, need: FieldNeed, second: boolean, value: boolean | null) {
  const seen = measured === null ? second ? "gone" : "absent"
    : !measured.fillable ? "hidden" : value === true ? "filled" : "gone";
  return FIELD_OUTCOME[need][seen];
}

type Fault = Extract<Observation, { kind: "fault" }>;
type Lookup = Extract<Observation, { kind: "lookup" }>;

function haltingFault(event: Fault): boolean {
  return event.source !== "arrange" && event.operation !== "remove" && event.operation !== "fill";
}

function fieldMeasurement(events: readonly Observation[], target: Locator, step: number): Measured | null {
  const lookups = events.filter((item): item is Lookup =>
    item.kind === "lookup" && item.step === step && item.target.namespace === "field" && item.target.name === target.name);
  return lookups.at(-1)?.measurement ?? null;
}

function effectHalted(observations: readonly Observation[], step: number, underControl: boolean): boolean {
  return observations.some((event, position) =>
    (event.kind === "fault" && haltingFault(event)) || event.kind === "edit_missing" ||
    (event.kind === "fill" && event.status !== "pending" &&
      fieldStatus(fieldMeasurement(observations.slice(0, position), event.target, step), event.need, event.second, event.value) === "arrange_failed") ||
    (!underControl && event.kind === "arrange" && (event.status === "rejected" || event.status === "unsatisfied"))
  );
}

function addFault(event: Fault, run: RunName, at: string, outcome: string | undefined, add: AddFinding): void {
  const { step, source, diagnostic, operation } = event;
  if (source === "observer") add("observer_failed", "rejected", run, step, { at, detail: diagnostic });
  else if (source === "arrange") add("arrange_failed", "only", run, step, { at, detail: `the adapter's arrange rejected: ${diagnostic}` }, "arrange");
  else if (source === "outcome") add("outcome_failed", "rejected", run, step, { at, name: outcome!, detail: diagnostic }, "outcomes");
  else if (operation !== "remove" && operation !== "fill") add("page_failed", "only", run, step, { at, detail: diagnostic });
}

function anchorField(target: Locator): string | undefined {
  return target.source === "markup" ? undefined : target.source;
}

function prepareFindings(scenario: StorefrontScenario, policy: JudgementPolicy) {
  const findings: Judged[] = [];
  const describe = (index: number, run: RunName) => index === scenario.steps.length
    ? `The settle window of the ${run} run` : `Step ${index} (${describeStep(scenario.steps[index]!, policy.changedPayloadPolicy)}) of the ${run} run`;
  const add: AddFinding = (code, cause, run, step, facts, field) => {
    const text = findingText(code, cause, facts);
    const key = JUDGEMENT[`${code}:${cause}`] === undefined ? code : `${code}:${cause}`;
    findings.push({
      ...JUDGEMENT[key]!, order: findings.length, key,
      finding: { code, run, step, ...(field === undefined ? {} : { field }), ...text, recheck: policy.recheck },
    });
  };
  return { findings, describe, add };
}

function orderFindings(findings: Judged[]): Judged[] {
  return findings.sort((a, b) => a.group - b.group || a.rank - b.rank || a.order - b.order);
}

function judgeInteractions(
  events: readonly Observation[], run: RunName, index: number, where: (step: number | null) => string, scenario: StorefrontScenario, check: boolean, add: AddFinding,
) {
  const step = scenario.steps[index];
  const at = where(index);
  const anchor = (target: Locator) => `${target.namespace}:${target.name}`;
  for (const [position, event] of events.entries()) {
    const diagnostic = () => {
      const sample = events.slice(position + 1).find(item => item.kind === "anchors" && item.sample === "diagnostic");
      return sample?.kind === "anchors" ? sample.names.join(", ") : undefined;
    };
    if (event.kind === "lookup") {
      const { target, measurement } = event;
      const name = anchor(target);
      // Offer fallback lookups are judged together at the settled offer boundary.
      if (target.namespace === "action" && check && step?.kind !== "expect") {
        if (measurement === null) {
          const seen = diagnostic();
          if (seen !== undefined) add("adapter_anchor_missing", "action", run, index, { at, name, seen }, anchorField(target));
        } else if (!measurement.visible) add("anchor_hidden", "only", run, index, { at, name, detail: measurement.hidden }, anchorField(target));
      }
    } else if (event.kind === "perform" && event.status === "succeeded" && !event.repeat && !event.value && check) {
      const seen = diagnostic();
      if (seen !== undefined) add("adapter_anchor_missing", "action", run, index, { at, name: anchor(event.target), seen, detail: "disabled" }, anchorField(event.target));
    } else if (event.kind === "fill" && event.status !== "pending") {
      const name = anchor(event.target);
      const measured = fieldMeasurement(events.slice(0, position), event.target, index);
      const status = fieldStatus(measured, event.need, event.second, event.value);
      if (status === "arrange_failed") {
        const fault = events[position + 1];
        const detail = event.status === "rejected" && fault?.kind === "fault" ? fault.diagnostic
          : event.second && measured === null ? "it was gone at the second tick" : "it was gone when the runner typed";
        add("arrange_failed", "field", run, index, { at, name, detail });
      } else if (status === "anchor_hidden" && check) {
        add("anchor_hidden", "only", run, index, { at, name, detail: measured?.box ? "hidden" : "zero size" });
      } else if (status === "adapter_anchor_missing" && check) {
        const seen = diagnostic();
        if (seen !== undefined) add("adapter_anchor_missing", "field", run, index, { at, name, seen });
      }
    } else if (event.kind === "fault") {
      // The sampling attempt is evidence even if an earlier hard fault already ended the step.
      if (!event.afterSettle || !effectHalted(events.slice(0, position), index, !check)) {
        addFault(event, run, where(event.step), step?.kind === "outcome" ? step.outcome : undefined, add);
      }
    } else if (event.kind === "edit_missing") {
      add("arrange_failed", "edit", run, index, { at, name: `field:${event.name}` });
    } else if (event.kind === "arrange_missing") {
      const detail = event.entry === "initial" ? `no selection entry is declared for ${scenario.purchaseMode} and the adapter has no arrange function`
        : "no selection entry is declared and the adapter has no arrange function";
      add("arrange_failed", "only", run, index, { at, detail }, "routes.selectionEntry");
    } else if (event.kind === "withhold_check" && event.missed) {
      add("stimulus_not_applied", "only", run, index, { at });
    }
  }
}

function judgeOffers(
  group: Extract<Observation, { kind: "offers" }>, anchors: readonly string[], run: RunName, step: number, at: string, add: AddFinding,
): boolean {
  let failed = false;
  for (const { target, measurement, actionable } of group.offers) {
    const name = `action:${target.name}`;
    const field = anchorField(target);
    const facts = { at, name, seen: anchors.join(", ") };
    if (measurement === null) add("adapter_anchor_missing", "action", run, step, facts, field);
    else if (!measurement.visible) add("anchor_hidden", "only", run, step, { ...facts, detail: measurement.hidden }, field);
    else if (group.stateVisible === null) add("adapter_anchor_missing", "offer_unmeasured", run, step, facts, field);
    else if (actionable !== true || !group.stateVisible || !anchors.includes(name)) {
      const detail = !group.stateVisible || !anchors.includes(name)
        ? `it did not remain visible with state:${group.state.name}`
        : "the browser could not confirm an enabled, stable control that receives pointer input";
      add("adapter_anchor_missing", "offer_unusable", run, step, { ...facts, detail }, field);
    } else continue;
    failed = true;
  }
  return failed;
}

function judgeExpected(
  lookup: Lookup, step: Extract<StorefrontScenario["steps"][number], { kind: "expect" }>,
  anchors: readonly string[], policy: string, run: RunName, index: number, at: string, add: AddFinding,
): void {
  const { target, measurement } = lookup;
  const name = `state:${target.name}`;
  if (measurement !== null && !measurement.visible) {
    add("anchor_hidden", "only", run, index, { at, name, detail: measurement.hidden }, anchorField(target));
  } else if (!anchors.includes(name)) {
    const other = POLICIES.filter(candidate => candidate !== policy && step.byPolicy !== undefined && Object.hasOwn(step.byPolicy, candidate))
      .map(candidate => `state:${step.byPolicy![candidate]!.state}`).find(anchor => anchors.includes(anchor));
    const facts = { at, name, seen: anchors.join(", "), detail: policy };
    if (other !== undefined) add("policy_mismatch", "only", run, index, { ...facts, seen: other });
    else if (anchors.some(anchor => anchor.startsWith("state:"))) add("progress_not_reached", "only", run, index, facts);
    else add("adapter_anchor_missing", "state", run, index, facts, anchorField(target));
  }
}

function judgeOutcome(outcome: string, ledger: Ledger, before: Pick<Ledger, "attempts" | "captures">, run: RunName, step: number, at: string, add: AddFinding): boolean {
  if (NON_PAYMENT_OUTCOMES.has(outcome)) {
    if (ledger.attempts > before.attempts) {
      add("outcome_failed", "unexpected_attempt", run, step, {
        at, name: outcome, count: ledger.attempts, limit: before.attempts,
      }, "outcomes");
      return true;
    }
    if (ledger.captures !== before.captures) {
      add("outcome_failed", "no_effect", run, step, {
        at, name: outcome, count: ledger.captures, limit: before.captures, detail: "the same captures as",
      }, "outcomes");
      return true;
    }
    return false;
  }
  const newAttempt = !ON_EARLIER_ATTEMPT.has(outcome);
  const settling = SETTLING_OUTCOMES.has(outcome);
  if (newAttempt ? ledger.attempts <= before.attempts : ledger.attempts < 1) {
    add("outcome_failed", "no_attempt", run, step, { at, name: outcome, count: ledger.attempts, limit: before.attempts }, "outcomes");
  } else if (settling ? ledger.captures <= before.captures : ledger.captures !== before.captures) {
    add("outcome_failed", "no_effect", run, step, {
      at, name: outcome, count: ledger.captures, limit: before.captures, detail: settling ? "more captures than" : "the same captures as",
    }, "outcomes");
  } else return false;
  return true;
}

type Checkpoint = Termination | { readonly kind: "settle"; readonly step: number };

/** Each caller owns a local fold. Only the final fold's findings reach the verdict. */
export function createPassJudgement(
  run: RunName, scenario: StorefrontScenario, policy: JudgementPolicy, control: EffectiveControl, sink = prepareFindings(scenario, policy),
) {
  const { add, describe, findings } = sink;
  const budget = requestFold(run, control, scenario.budget.creates);
  const steps: VerdictStep[] = [];
  const controlAnchors = new Map<number, Set<string>>();
  const declines = new Map<number, number>();
  let declineCount = 0;
  let beforeOutcome = { attempts: 0, captures: 0 };
  let databaseBefore: number | null = null;
  let databaseAfter: number | null = null;
  let decision: Checkpoint = { kind: "complete", step: null };
  let index: number | null = null;
  let events: Observation[] = [];
  const arrivals = new Map<number, Arrival>();
  let commands: VerdictStep["commands"] = [];
  type Evaluated = { request: Arrival; facts: RequestFacts };
  let evaluated = new Map<number, Evaluated>();
  let resolved: ResolvedRequest[] = [];
  const atStart = `Before the arrangement of the ${run} run`;
  const where = (step: number | null) => step === null ? atStart : describe(step, run);
  const findingsAtStart = findings.length;
  const end = (event: Extract<Observation, { kind: "close" }>, index: number) => {
    const { path, elapsedMs, ledger } = event;
    const step = scenario.steps[index];
    const at = describe(index, run);
    const underControl = run === "control" && index >= control.start;
    const begin = events.find(item => item.kind === "begin");
    const lookup = events.find(item => item.kind === "lookup" && item.target.namespace === "state");
    const settled = events.find(item => item.kind === "anchors" && item.sample === "settled");
    const anchors = settled?.kind === "anchors" ? [...settled.names] : [];
    const offers = events.find(item => item.kind === "offers");
    const produced = events.find(item => item.kind === "outcome" && item.status === "succeeded");
    const expected = step?.kind === "expect" ? progressOf(step, policy.changedPayloadPolicy) : null;

    judgeInteractions(events, run, index, where, scenario, !underControl, add);
    let halted = effectHalted(events, index, underControl);
    if (!halted && offers?.kind === "offers" && expected !== null && anchors.includes(`state:${expected.state}`)
      && (lookup?.kind !== "lookup" || lookup.measurement?.visible !== false)) {
      halted = judgeOffers(offers, anchors, run, index, at, add);
    }
    const arrangementFailed = events.some(item => item.kind === "arrange" && (item.status === "rejected" || item.status === "unsatisfied"));
    if (run === "control") {
      const samples = events.flatMap(item => item.kind === "anchors" ? item.names : []);
      if (samples.length > 0) controlAnchors.set(index, new Set(samples));
    }
    budget.close(index, ledger, resolved);
    const counts = budget.counts();
    const phase = step === undefined ? "settle" : underControl ? "control"
      : step.kind === "arrange" || step.kind === "rearrange" ? "arrange" : step.kind === "expect" ? "observe" : "stimulus";
    steps.push({ index, run, phase, action: step?.kind === "act" && begin?.kind === "begin" && !begin.skipped ? step.action : null,
      expectedAnchor: expected === null ? null : `state:${expected.state}`,
      observedAnchors: anchors, path, elapsedMs, commands, ledger: ledger === null ? null : projectLedger(ledger) });

    // A skipped action that remains offered while the next state is absent did not auto-progress.
    const skipped = control.cleanSkip === null ? undefined : scenario.steps[control.cleanSkip];
    const next = control.cleanSkip === null ? undefined : scenario.steps.slice(control.cleanSkip + 1).find(item => item.kind === "expect");
    const nextState = next?.kind === "expect" ? progressOf(next, policy.changedPayloadPolicy).state : null;
    if (run === "clean" && control.cleanSkip !== null && index === control.cleanSkip + 1 && ledger !== null && skipped?.kind === "act"
      && anchors.includes(`action:${skipped.action}`) && nextState !== null && !anchors.includes(`state:${nextState}`)) {
      add("auto_progress_not_performed", "only", run, index, { at, name: `action:${skipped.action}`, detail: `state:${nextState}` }, "autoProgress");
      halted = true;
    } else if (produced?.kind === "outcome" && ledger !== null) {
      halted = judgeOutcome(produced.name, ledger, beforeOutcome, run, index, at, add) || halted;
      beforeOutcome = { attempts: ledger.attempts, captures: ledger.captures };
    }
    if (produced?.kind === "outcome" && produced.name === "declined") declineCount += 1;
    declines.set(index, declineCount);
    if (run === "clean" && !halted && lookup?.kind === "lookup" && step?.kind === "expect") {
      judgeExpected(lookup, step, anchors, policy.changedPayloadPolicy, run, index, at, add);
    }
    if (counts.exceededAt !== null) {
      add("request_budget_exceeded", "only", run, counts.exceededAt, { at: describe(counts.exceededAt, run), count: counts.creates, limit: scenario.budget.creates });
      halted = true;
    }
    if (counts.replayExceededAt !== null) {
      add("request_budget_exceeded", "replay", run, counts.replayExceededAt, { at: describe(counts.replayExceededAt, run), count: counts.replays, limit: REPLAYS_PER_ACTION });
      halted = true;
    }
    if (halted) return { kind: "halted", step: index } as const;
    if (run === "clean" && policy.stopAt !== null && findings.length === findingsAtStart && anchors.includes(policy.stopAt.anchor)) {
      return { kind: "stop_candidate", step: index } as const;
    }
    return arrangementFailed && underControl && index < scenario.steps.length
      ? { kind: "settle", step: index } as const : { kind: "complete", step: null } as const;
  };

  const observe = (event: Observation) => {
    if (event.kind === "begin") {
      index = event.step;
      events = [event];
      commands = [];
      evaluated = new Map();
      resolved = [];
      budget.begin(event.submitsCreate);
    } else if (event.kind === "subject" && event.existingOrders !== null) {
      add("observer_subject_unseen", "order_before_arrange", run, null, { at: atStart, count: event.existingOrders });
      decision = { kind: "halted", step: null };
    } else if (event.kind === "database") {
      if (event.phase === "before") databaseBefore = event.count;
      else databaseAfter = event.count;
    } else if (event.kind === "arrival") {
      arrivals.set(event.request.ordinal, event.request);
      budget.arrive(event.step ?? -1, event.request);
      // The verdict keeps every command owned by this step, even after its settled evidence is closed.
      if (event.step !== null && event.step === (index ?? steps.at(-1)?.index)) {
        commands.push(commandEntry(event.request));
      }
    } else if (event.kind === "evaluate") {
      const request = arrivals.get(event.ordinal);
      if (request === undefined) return;
      const facts = { ...request, ordersBefore: event.ordersBefore };
      if (event.step === index) {
        budget.evaluate(event.step ?? -1, facts, event.armed);
        evaluated.set(event.ordinal, { request, facts });
      } else {
        budget.attributeLateDecision(event.step ?? -1, facts, event.reason);
      }
    } else if (event.kind === "disposition") {
      const item = event.step === index ? evaluated.get(event.ordinal) : undefined;
      if (item !== undefined) resolved.push({ ...item, value: event.value, reason: event.reason });
    } else if (event.kind === "close" && index !== null) {
      const closed = end(event, index);
      if (decision.kind !== "halted") decision = closed;
      index = null;
    } else if (event.kind === "fault") {
      // Keep faults that arrive during an open step in occurrence order, even when their request belongs to an earlier step.
      if (index !== null && (event.operation === "request_ledger" || event.step === index)) {
        events.push(event);
      } else {
        addFault(event, run, where(event.step), undefined, add);
        // Cleanup can halt a completed pass. The stop-at decision was already made at close.
        if (haltingFault(event) && decision.kind !== "stop_candidate" && decision.kind !== "halted") {
          decision = { kind: "halted", step: event.step };
        }
      }
    } else if (index !== null && event.step === index) events.push(event);
  };
  return {
    observe,
    effectHalted: () => index !== null && effectHalted(events, index, run === "control" && index >= control.start),
    checkpoint: () => decision,
    record(): JudgedPass {
      return { ...budget.counts(), run, steps, controlAnchors, declines, databaseBefore, databaseAfter, stopped: decision.kind === "halted" };
    },
  };
}

function foldPass(pass: PassTrace, scenario: StorefrontScenario, policy: JudgementPolicy, control: EffectiveControl, sink: ReturnType<typeof prepareFindings>) {
  const fold = createPassJudgement(pass.run, scenario, policy, control, sink);
  for (const event of pass.observations) fold.observe(event);
  return { record: fold.record(), decision: fold.checkpoint() };
}

type StopUnreached = Readonly<{ kind: "stop_unreached"; observed: string; cause: string; fix: string; recheck: string }>;
type TraceJudgement =
  | Readonly<{ kind: "verdict"; verdict: StorefrontVerdict }>
  | Readonly<{ kind: "stopped"; stoppedAt: string; steps: StorefrontVerdict["steps"] }>
  | StopUnreached;

export function admission(header: Pick<RunHeader, "declared" | "isolates">, scenario: StorefrontScenario, policy: JudgementPolicy, control: EffectiveControl) {
  const missing = scenario.requires.outcomes.filter(outcome => !KNOWN_OUTCOMES.has(outcome) || !header.declared.includes(outcome));
  const stop = (observed: string, cause: string, fix: string): StopUnreached => ({ kind: "stop_unreached", observed, cause, fix, recheck: OPTIONS_RECHECK });
  if (missing.length > 0) {
    const detail = missing.join(", ");
    return { code: "tier_unreachable", detail, stop: stop(`Scenario ${scenario.id} was not admitted: the outcome driver does not declare ${detail}.`,
      "a scenario runs only where every outcome it requires can be produced.", "Run it with an outcome driver that declares these outcomes.") } as const;
  }
  if (!header.isolates && (control.kind !== "none" || policy.stopAt !== null)) {
    return { code: "client_state_unisolated", detail: "", stop: stop("The page handle has no clearClientState.",
      "the page handle cannot clear client state, so the stopped page could show an earlier buyer's state.",
      findingText("client_state_unisolated", "only", { at: `Scenario ${scenario.id}` }).fix) } as const;
  }
  return null;
}

export function judgeRunTrace(trace: RunTrace, scenario: StorefrontScenario, policy: JudgementPolicy): TraceJudgement {
  const control = effectiveControl(scenario, policy.changedPayloadPolicy, policy.autoProgress);
  const sink = prepareFindings(scenario, policy);
  const { findings, describe, add } = sink;
  const refused = admission(trace, scenario, policy, control);
  if (refused !== null) {
    if (policy.stopAt !== null) return refused.stop;
    add(refused.code, "only", null, null, { at: `Scenario ${scenario.id}`, detail: refused.detail });
  }
  const folded = refused === null ? trace.passes.map(pass => foldPass(pass, scenario, policy, control, sink)) : [];
  const records = folded.map(({ record }) => record);
  if (policy.stopAt !== null) {
    const clean = folded[0];
    const { request, anchor } = policy.stopAt;
    if (clean?.decision.kind === "stop_candidate") {
      const beforeSafety = findings.length;
      judgeSafety(clean.record, scenario, describe, add);
      if (findings.length === beforeSafety) return { kind: "stopped", stoppedAt: request, steps: clean.record.steps };
    }
    const last = clean?.record.steps.at(-1);
    const first = orderFindings(findings)[0];
    const observed = `${last === undefined ? `The clean run of ${scenario.id} recorded no step, so ${anchor} was never visible`
      : first !== undefined ? `${describe(last.index, "clean")} was the last step; stop-at counts ${anchor} only while the run has raised no finding`
        : `${describe(last.index, "clean")} was the last step, and ${anchor} was not visible after any step`}${first === undefined ? "" : ` (first finding: ${first.finding.code})`}.`;
    return { kind: "stop_unreached", observed, recheck: OPTIONS_RECHECK,
      cause: "stop-at drives the clean run only until the state is visible while the run has raised no finding, and the run ended first.",
      fix: "Fix what the first finding names, or stop at a state this store reaches; run the scenario without stopAt for a full verdict." };
  }

  const applied = judgePasses(records, scenario, control, describe, add);
  const ordered = orderFindings(rankFaultsBelowProvenHarm(findings));
  const steps = records.flatMap(record => record.steps);
  const byPhase: Record<string, number> = {};
  for (const step of steps) byPhase[step.phase] = (byPhase[step.phase] ?? 0) + step.elapsedMs;
  // The trace is detached from the ports. The public verdict also owns its mutable identity objects.
  const identity = structuredClone(trace.identity) as RunHeader["identity"];
  const verdict: StorefrontVerdict = {
    ...identity, formatVersion: 1, completedAt: utcInstant(trace.ended), scenario: scenario.id,
    result: ordered[0]?.result ?? (control.kind === "none" ? "safety_only" : "passed"),
    control: { ...controlIdentity(control), applied },
    stimulus: refused === null ? Object.fromEntries(trace.matchers.map(name => [name, records[0]?.matched.get(name) ?? 0])) : {},
    steps, findings: ordered.map(entry => entry.finding),
    durations: { totalMs: Math.max(0, Math.round(trace.ended - trace.started)), byPhase },
  };
  const parsed = parseStorefrontVerdict(JSON.stringify(verdict));
  if (!parsed.ok) throw new Error(`storefront runner produced a verdict its parser refuses: ${parsed.refusal.observed}`);
  return { kind: "verdict", verdict };
}
