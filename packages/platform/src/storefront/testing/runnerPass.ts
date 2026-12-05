import { POLICIES, progressOf } from "../../storefront-registry/index.js";
import type { StorefrontProofFile } from "../../lifecycle/index.js";
import type { PageHandle, StorefrontAdapter, StorefrontObserver, StorefrontScenario } from "./contracts.js";
import { REPLAYS_PER_ACTION } from "./requestClass.js";
import { createPageInteraction } from "./runnerInteraction.js";
import { createStepInterceptor } from "./runnerInterceptor.js";
import {
  BUYER_FIELDS,
  DEFAULT_BUYER,
  ON_EARLIER_ATTEMPT,
  SETTLING_OUTCOMES,
  type AddFinding,
  type CommandMatcher,
  type EffectiveControl,
  type Judged,
  type Ledger,
  type Measurement,
  type PageTarget,
  type Progress,
  type RunName,
  type RunRecord,
  type ScenarioStep,
  type StorefrontRunOptions,
} from "./runnerTypes.js";
import { describeError, visible, whyHidden } from "./runnerValidation.js";

export type RunOnceContext = {
  readonly runId: string;
  readonly scenario: StorefrontScenario;
  readonly page: PageHandle;
  readonly observer: StorefrontObserver;
  readonly adapter: StorefrontAdapter | undefined;
  readonly proofFile: StorefrontProofFile | undefined;
  readonly clock: { now(): number };
  readonly outcomes: StorefrontRunOptions["outcomes"];
  readonly policy: string;
  readonly control: EffectiveControl;
  readonly nextProgress: string | null;
  readonly stopState: string | undefined;
  readonly create: CommandMatcher;
  readonly read: CommandMatcher | undefined;
  readonly keyHeader: string;
  readonly timeoutMs: number;
  readonly quietMs: number;
  readonly isolates: boolean;
  readonly entryPath: string | undefined;
  readonly locators: Record<string, string>;
  readonly declaredBuyer: readonly string[];
  readonly byPhase: Record<string, number>;
  readonly judged: readonly Judged[];
  readonly targetOf: (group: "action" | "state" | "field", name: string) => PageTarget;
  readonly fieldOf: (group: "action" | "state", name: string) => string | undefined;
  readonly describe: (index: number, run: RunName) => string;
  readonly elapsed: (from: number) => number;
  readonly add: AddFinding;
};

export async function runScenarioPass(context: RunOnceContext, run: RunName): Promise<RunRecord> {
  const {
    runId, scenario, page, observer, adapter, proofFile, clock, outcomes, policy, control,
    nextProgress, stopState, create, read, keyHeader, timeoutMs, quietMs, isolates, entryPath,
    locators, declaredBuyer, byPhase, judged, targetOf, fieldOf, describe, elapsed, add,
  } = context;
  const subject = `storefront-${runId}-${run}@example.test`;
  const buyer: Record<string, string | boolean> = { email: subject };
  for (const [field, value] of Object.entries({ ...DEFAULT_BUYER, ...proofFile?.buyer })) {
    if (BUYER_FIELDS.has(field) && typeof value === "string") buyer[field] = value;
  }
  buyer.terms_accepted = true;
  const record: RunRecord = {
    run, steps: [], controlAnchors: new Map(), stopped: false, matched: { create: 0, read: 0 }, creates: 0, observedAt: new Map(), blockedObservations: 0, blockedSetSeen: 0,
    createSteps: new Set(), databaseBefore: null, databaseAfter: null, declines: new Map(), stoppedAt: null,
  };
  let declines = 0;
  // The ledger at the end of the previous outcome step (none yet: zero).
  let beforeOutcome = { attempts: 0, captures: 0 };
  const at = (index: number) => describe(index, run);
  const underControl = (index: number) => run === "control" && index >= control.start;
  const checksAnchors = (index: number) => !underControl(index);
  // Under the control a failed arrangement is the control's effect, not a fault: the rest of the steps is skipped
  // and the settle window still samples the page. Before the control starts it stops the run.
  let skipToSettle = false;
  const stop = (index: number) => {
    if (underControl(index)) skipToSettle = true;
    else record.stopped = true;
  };
  const fault = (code: "page_failed" | "observer_failed" | "arrange_failed", index: number | null, error: unknown) => {
    const facts = { at: index === null ? `Before the arrangement of the ${run} run` : at(index), detail: describeError(error) };
    if (code === "observer_failed") add(code, "rejected", run, index, facts);
    else add(code, "only", run, index, facts);
    record.stopped = true;
  };
  const fromObserver = async <T>(index: number | null, call: () => Promise<T>): Promise<T | null> => {
    try {
      return await call();
    } catch (error) {
      fault("observer_failed", index, error);
      return null;
    }
  };

  const keepAnchors = (index: number, names: readonly string[]) => {
    if (run !== "control" || names.length === 0) return;
    const kept = record.controlAnchors.get(index) ?? new Set<string>();
    for (const name of names) kept.add(name);
    record.controlAnchors.set(index, kept);
  };
  const sampleAnchors = async (index: number) => {
    const names = await page.anchors(locators);
    keepAnchors(index, names);
    return names;
  };

  const interceptor = createStepInterceptor({ run, subject, scenario, control, create, read, keyHeader, observer, record, fromObserver });
  const { checkOffers, perform, fillDetails, defaultArrange } = createPageInteraction({
    run, page, scenario, record, buyer, declaredBuyer, entryPath, sampleAnchors, timeoutMs, quietMs, targetOf, fieldOf, checksAnchors, at, add,
  });

  const before = await fromObserver(null, () => observer.ledger(subject));
  if (before === null) return record;
  if (before.orders > 0) {
    add("observer_subject_unseen", "order_before_arrange", run, null, { at: `Before the arrangement of the ${run} run`, count: before.orders });
    record.stopped = true;
    return record;
  }
  if (observer.payableOrdersInDatabase !== undefined) {
    const counted = await fromObserver(null, () => observer.payableOrdersInDatabase!());
    if (counted === null) return record;
    record.databaseBefore = counted;
  }
  // Each run starts without the state PageHandle's table says clearClientState clears on the path in use.
  if (isolates) {
    try {
      await page.clearClientState!();
    } catch (error) {
      fault("page_failed", null, error);
      return record;
    }
  }

  let remove: (() => Promise<void>) | null = null;
  try {
    try {
      remove = await page.intercept(interceptor.decide);
    } catch (error) {
      fault("page_failed", null, error);
      return record;
    }
    // Stop-at counts its state only while this run has raised no finding, fatal or not.
    const findingsAtRunStart = judged.length;
    for (let index = 0; index <= scenario.steps.length && !record.stopped; index += 1) {
      const step = scenario.steps[index];
      const begin = clock.now();
      let completed = false;
      let expected: Measurement | null = null;
      let progress: Progress | null = null;
      let produced: string | null = null;
      // An act the UI performs by itself (both runs), or the act the control omits (control run).
      const skipped = step?.kind === "act" && (index === control.cleanSkip || (run === "control" && index === control.omit));
      // Read from the scenario, never from the page: only an act that submits a create opens a slot and a new allowance.
      const submitsCreate = step?.kind === "act" && !skipped && step.submitsCreate;
      interceptor.beginStep(index, submitsCreate);
      try {
        if (step?.kind === "arrange") {
          if (adapter?.arrange === undefined) completed = await defaultArrange(index, undefined);
          else {
            try {
              await adapter.arrange({ scenario, buyer: { ...buyer }, edit: null, page });
              completed = true;
            } catch (error) {
              add("arrange_failed", "only", run, index, { at: at(index), detail: `the adapter's arrange rejected: ${describeError(error)}` }, "arrange");
            }
          }
          if (!completed) stop(index);
        } else if (step?.kind === "rearrange") {
          // With a selection entry the default arrangement runs again; otherwise the details are re-typed on the current page.
          if (entryPath !== undefined) completed = await defaultArrange(index, step.edit);
          else if (adapter?.arrange !== undefined) completed = await fillDetails(index, step.edit);
          else {
            add("arrange_failed", "only", run, index, { at: at(index), detail: "no selection entry is declared and the adapter has no arrange function" }, "routes.selectionEntry");
          }
          if (!completed) stop(index);
        } else if (step?.kind === "withhold") {
          interceptor.armWithhold();
        } else if (step?.kind === "act" && !skipped) {
          if (step.twice === true) {
            await interceptor.withHold(async () => {
              // The first create waits in the interceptor until the second click was attempted.
              if (await perform(step.action, index)) await page.perform(targetOf("action", step.action), { timeoutMs });
            });
          } else await perform(step.action, index);
        } else if (step?.kind === "reload") {
          await page.reload();
        } else if (step?.kind === "expect") {
          progress = progressOf(step, policy);
          // Under the control the negated state is given only the quiet window to appear.
          const negated = underControl(index) && control.negates === progress.state;
          expected = await page.find(targetOf("state", progress.state), { timeoutMs: negated ? quietMs : timeoutMs });
          if (expected !== null && visible(expected)) keepAnchors(index, [`state:${progress.state}`]);
        } else if (step?.kind === "outcome" && !(run === "control" && index >= control.skipOutcomesFrom)) {
          try {
            await outcomes!.produce(step.outcome, { subject });
            produced = step.outcome;
          } catch (error) {
            add("outcome_failed", "rejected", run, index, { at: at(index), name: step.outcome, detail: describeError(error) }, "outcomes");
            record.stopped = true;
          }
        }
        await page.settled({ quietMs, timeoutMs: timeoutMs + quietMs });
      } catch (error) {
        fault("page_failed", index, error);
      }
      if (step?.kind === "act" && !skipped && interceptor.consumeWithhold()) {
        add("stimulus_not_applied", "only", run, index, { at: at(index) });
      }
      let ledger: Ledger | null = null;
      let observedAnchors: string[] = [];
      let path: string | null = null;
      if (!record.stopped || completed) {
        ledger = await fromObserver(index, () => observer.ledger(subject));
        try {
          const offers = !record.stopped && run === "clean" && progress !== null && progress.offers.length > 0
            ? await checkOffers(progress, index) : undefined;
          observedAnchors = await sampleAnchors(index);
          path = page.path();
          if (offers !== undefined && progress !== null && observedAnchors.includes(`state:${progress.state}`)
            && (expected === null || visible(expected)) && !offers(observedAnchors)) {
            record.stopped = true;
          }
        } catch (error) {
          if (!record.stopped) fault("page_failed", index, error);
        }
      }
      const { commands, exceededAt, replayExceededAt, replayCount } = interceptor.settleStep(index, ledger);
      const phase = step === undefined ? "settle" : underControl(index) ? "control"
        : step.kind === "arrange" || step.kind === "rearrange" ? "arrange" : step.kind === "expect" ? "observe" : "stimulus";
      const stepElapsed = elapsed(begin);
      byPhase[phase] = (byPhase[phase] ?? 0) + stepElapsed;
      record.steps.push({
        index, run, phase, action: step?.kind === "act" && !skipped ? step.action : null,
        expectedAnchor: progress === null ? null : `state:${progress.state}`,
        observedAnchors, path, elapsedMs: stepElapsed, commands, ledger,
      });
      // Declared auto-progress the page did not perform: the skipped action is still offered and the next state not reached.
      // Judged in the clean run only: the control blocks the status reads the page would learn its own progress from.
      const notPerformed = run === "clean" && control.cleanSkip !== null && index === control.cleanSkip + 1 && ledger !== null
        && observedAnchors.includes(`action:${(scenario.steps[control.cleanSkip] as ScenarioStep & { kind: "act" }).action}`)
        && nextProgress !== null && !observedAnchors.includes(`state:${nextProgress}`);
      if (notPerformed) {
        const action = (scenario.steps[control.cleanSkip!] as ScenarioStep & { kind: "act" }).action;
        add("auto_progress_not_performed", "only", run, index, { at: at(index), name: `action:${action}`, detail: `state:${nextProgress}` }, "autoProgress");
        record.stopped = true;
      } else if (produced !== null && ledger !== null) {
        // Each outcome has a ledger effect: an outcome the ledger does not show never counts as stimulus.
        const newAttempt = !ON_EARLIER_ATTEMPT.has(produced);
        const settling = SETTLING_OUTCOMES.has(produced);
        if (newAttempt ? ledger.attempts <= beforeOutcome.attempts : ledger.attempts < 1) {
          add("outcome_failed", "no_attempt", run, index, { at: at(index), name: produced, count: ledger.attempts, limit: beforeOutcome.attempts }, "outcomes");
          record.stopped = true;
        } else if (settling ? ledger.captures <= beforeOutcome.captures : ledger.captures !== beforeOutcome.captures) {
          add("outcome_failed", "no_effect", run, index, {
            at: at(index), name: produced, count: ledger.captures, limit: beforeOutcome.captures,
            detail: settling ? "more captures than" : "the same captures as",
          }, "outcomes");
          record.stopped = true;
        }
        beforeOutcome = { attempts: ledger.attempts, captures: ledger.captures };
      }
      if (produced === "declined") declines += 1;
      record.declines.set(index, declines);
      if (progress !== null && run === "clean" && !record.stopped) {
        const name = `state:${progress.state}`;
        const other = step?.kind === "expect" && step.byPolicy !== undefined
          ? POLICIES.filter((candidate) => candidate !== policy && Object.hasOwn(step.byPolicy!, candidate)).map((candidate) => `state:${step.byPolicy![candidate]!.state}`)
          : [];
        if (expected !== null && !visible(expected)) {
          add("anchor_hidden", "only", run, index, { at: at(index), name, detail: whyHidden(expected) }, fieldOf("state", progress.state));
        } else if (!observedAnchors.includes(name)) {
          const facts = { at: at(index), name, seen: observedAnchors.join(", "), detail: policy };
          const otherShown = other.find((anchor) => observedAnchors.includes(anchor));
          if (otherShown !== undefined) add("policy_mismatch", "only", run, index, { ...facts, seen: otherShown });
          else if (observedAnchors.some((anchor) => anchor.startsWith("state:"))) add("progress_not_reached", "only", run, index, facts);
          else add("adapter_anchor_missing", "state", run, index, facts, fieldOf("state", progress.state));
        }
      }
      if (exceededAt !== null) {
        add("request_budget_exceeded", "only", run, exceededAt, { at: at(exceededAt), count: record.creates, limit: scenario.budget.creates });
        record.stopped = true;
      }
      if (replayExceededAt !== null) {
        add("request_budget_exceeded", "replay", run, replayExceededAt, { at: at(replayExceededAt), count: replayCount, limit: REPLAYS_PER_ACTION });
        record.stopped = true;
      }
      // A run that raised any finding by the end of this step, its request budget included, never counts as reaching the stop state.
      if (stopState !== undefined && !record.stopped && judged.length === findingsAtRunStart && observedAnchors.includes(stopState)) {
        record.stoppedAt = index;
        break;
      }
      if (skipToSettle && index < scenario.steps.length) {
        skipToSettle = false;
        index = scenario.steps.length - 1;
      }
    }
    if (!record.stopped && record.stoppedAt === null && observer.payableOrdersInDatabase !== undefined) {
      const counted = await fromObserver(scenario.steps.length, () => observer.payableOrdersInDatabase!());
      if (counted !== null) record.databaseAfter = counted;
    }
  } finally {
    if (remove !== null) await remove();
  }
  return record;
}
