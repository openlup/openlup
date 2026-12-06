import { progressOf } from "../registry/index.js";
import type { StorefrontCommandMatcher, StorefrontScenario } from "./contracts.js";
import { createPageInteraction } from "./runnerInteraction.js";
import { createStepInterceptor } from "./runnerInterceptor.js";
import { createPassJudgement } from "./runnerJudgement.js";
import { projectLedger, type JudgementPolicy, type Observation, type PassTrace, type Termination } from "./runnerTrace.js";
import { BUYER_FIELDS, DEFAULT_BUYER, type EffectiveControl, type RunName, type StorefrontRunOptions } from "./runnerTypes.js";
import { declaredBuyerFields, describeError } from "./runnerValidation.js";

export async function runScenarioPass(
  options: StorefrontRunOptions,
  context: {
    readonly scenario: StorefrontScenario;
    readonly judgement: JudgementPolicy;
    readonly control: EffectiveControl;
    readonly isolates: boolean;
    readonly matchers: readonly (readonly [string, StorefrontCommandMatcher])[];
    readonly locators: Readonly<Record<string, string>>;
    readonly keyHeader: string;
    readonly timeoutMs: number;
    readonly quietMs: number;
  },
  run: RunName,
  now: () => number,
): Promise<PassTrace> {
  const { page, observer, adapter, proofFile, outcomes } = options;
  const { scenario, judgement, control, isolates, matchers, locators, keyHeader, timeoutMs, quietMs } = context;
  const subject = `storefront-${options.runId}-${run}@example.test`;
  const buyer: Record<string, string | boolean> = { email: subject };
  for (const [field, value] of Object.entries({ ...DEFAULT_BUYER, ...proofFile?.buyer })) {
    if (BUYER_FIELDS.has(field) && typeof value === "string") buyer[field] = value;
  }
  buyer.terms_accepted = true;
  const selection = adapter?.routes?.selectionEntry ?? proofFile?.routes?.selectionEntry;
  const entryPath = selection !== undefined && Object.hasOwn(selection, scenario.purchaseMode) ? selection[scenario.purchaseMode] : undefined;
  const observations: Observation[] = [];
  let termination: Termination = { kind: "halted", step: null };
  const pass = () => ({ run, observations, termination });
  const judge = createPassJudgement(run, scenario, judgement, control);
  const record = (event: Observation) => {
    observations.push(event);
    judge.observe(event);
  };
  const fault = (
    source: "page" | "observer" | "arrange" | "outcome", operation: string, step: number | null, error: unknown, afterSettle?: true,
  ) => record({ kind: "fault", step, source, operation, diagnostic: describeError(error), ...(afterSettle ? { afterSettle } : {}) });
  const readObserver = async <T>(step: number | null, operation: string, call: () => Promise<T>): Promise<T | null> => {
    try {
      return await call();
    } catch (error) {
      fault("observer", operation, step, error);
      return null;
    }
  };
  const underControl = (step: number) => run === "control" && step >= control.start;
  const interceptor = createStepInterceptor({ run, subject, scenario, control, matchers, keyHeader, observer, record });
  let operation = "";
  const interaction = createPageInteraction({
    pageOperation: name => { operation = name; },
    page, scenario, buyer, declaredBuyer: declaredBuyerFields(proofFile), entryPath, record,
    locators, timeoutMs, quietMs, checksAnchors: step => !underControl(step),
  });
  const before = await readObserver(null, "subject", () => observer.ledger(subject));
  if (before === null) return pass();
  record({ kind: "subject", step: null, existingOrders: before.orders > 0 ? before.orders : null });
  if (judge.checkpoint().kind === "halted") return pass();
  const database = observer.payableOrdersInDatabase === undefined ? undefined : () => observer.payableOrdersInDatabase!();
  if (database !== undefined) {
    const count = await readObserver(null, "database", database);
    if (count === null) return pass();
    record({ kind: "database", step: null, phase: "before", count });
  }
  try {
    if (isolates) await page.clearClientState!();
    record({ kind: "client_state", step: null, status: isolates ? "succeeded" : "skipped" });
  } catch (error) {
    record({ kind: "client_state", step: null, status: "rejected" });
    fault("page", "clearClientState", null, error);
    return pass();
  }
  let remove: () => Promise<void>;
  try {
    remove = await page.intercept(interceptor.decide);
    record({ kind: "install", step: null, status: "succeeded" });
  } catch (error) {
    record({ kind: "install", step: null, status: "rejected" });
    fault("page", "intercept", null, error);
    interceptor.discardKeys();
    return pass();
  }

  const cleanup = async () => {
    try {
      await remove();
      record({ kind: "remove", step: null, status: "succeeded" });
    } catch (error) {
      record({ kind: "remove", step: null, status: "rejected" });
      fault("page", "remove", null, error);
      throw error;
    } finally {
      interceptor.discardKeys();
    }
  };
  try {
    if (judge.checkpoint().kind === "halted") return pass();
    for (let index = 0; index <= scenario.steps.length; index += 1) {
      const step = scenario.steps[index];
      const begin = now();
      const skipped = step?.kind === "act" && (index === control.cleanSkip || (run === "control" && index === control.omit));
      const submitsCreate = step?.kind === "act" && !skipped && step.submitsCreate;
      interceptor.beginStep(index, submitsCreate, skipped);
      let arranged = false;
      operation = step?.kind ?? "settled";
      const progress = step?.kind === "expect" ? progressOf(step, judgement.changedPayloadPolicy) : null;
      try {
        if (step?.kind === "arrange" || step?.kind === "rearrange") {
          const source = step.kind === "arrange" && adapter?.arrange !== undefined ? "adapter"
            : step.kind === "rearrange" && entryPath === undefined ? "repeat_fields" : "default";
          record({ kind: "arrange", step: index, source, status: "pending" });
          let status: "succeeded" | "unsatisfied" | "rejected";
          if (source === "adapter") {
            try {
              await adapter!.arrange!({ scenario, buyer: { ...buyer }, edit: null, page });
              arranged = true;
            } catch (error) {
              fault("arrange", "arrange", index, error);
            }
            status = arranged ? "succeeded" : "rejected";
          } else {
            if (source === "default") arranged = await interaction.defaultArrange(index, step.kind === "rearrange" ? step.edit : undefined);
            else if (adapter?.arrange !== undefined) arranged = await interaction.fillDetails(index, step.kind === "rearrange" ? step.edit : undefined);
            else record({ kind: "arrange_missing", step: index, entry: "repeat" });
            status = arranged ? "succeeded" : "unsatisfied";
          }
          record({ kind: "arrange", step: index, source, status });
        } else if (step?.kind === "withhold") interceptor.armWithhold();
        else if (step?.kind === "act" && !skipped) {
          if (step.twice === true) await interceptor.withHold(() => interaction.performTwice(step.action, index));
          else await interaction.perform(step.action, index);
        } else if (step?.kind === "reload") await page.reload();
        else if (progress !== null) await interaction.expectedState(progress.state, index, underControl(index) && control.negates === progress.state);
        else if (step?.kind === "outcome") {
          if (run === "control" && index >= control.skipOutcomesFrom) record({ kind: "outcome", step: index, name: step.outcome, status: "skipped" });
          else {
            record({ kind: "outcome", step: index, name: step.outcome, status: "pending" });
            try {
              await outcomes!.produce(step.outcome, { subject });
              record({ kind: "outcome", step: index, name: step.outcome, status: "succeeded" });
            } catch (error) {
              fault("outcome", "produce", index, error);
              record({ kind: "outcome", step: index, name: step.outcome, status: "rejected" });
            }
          }
        }
        operation = "settled";
        await page.settled({ quietMs, timeoutMs: timeoutMs + quietMs });
      } catch (error) {
        fault("page", operation, index, error);
      }
      if (step?.kind === "act" && !skipped) interceptor.consumeWithhold(index);
      let ledger = null;
      let path = null;
      if (!judge.effectHalted() || arranged) {
        ledger = await readObserver(index, "step_ledger", async () => projectLedger(await observer.ledger(subject)));
        try {
          if (!judge.effectHalted() && run === "clean" && progress !== null && progress.offers.length > 0) await interaction.checkOffers(progress, index);
          await interaction.sampleAnchors(index, "settled");
          operation = "path";
          path = page.path();
        } catch (error) {
          fault("page", operation, index, error, true);
        }
      }
      interceptor.close(index, ledger);
      record({ kind: "close", step: index, ledger, path, elapsedMs: Math.max(0, Math.round(now() - begin)) });
      const decision = judge.checkpoint();
      if (decision.kind === "halted" || decision.kind === "stop_candidate") {
        termination = decision;
        break;
      }
      if (decision.kind === "settle" && index < scenario.steps.length) index = scenario.steps.length - 1;
    }
    if (judge.checkpoint().kind === "complete") termination = { kind: "complete", step: null };
    if (termination.kind === "complete" && database !== undefined) {
      const step = scenario.steps.length;
      const count = await readObserver(step, "database", database);
      if (count === null) termination = { kind: "halted", step };
      else record({ kind: "database", step, phase: "after", count });
    }
  } finally {
    await cleanup();
  }
  const finalDecision = judge.checkpoint();
  if (finalDecision.kind === "halted") termination = finalDecision;
  return pass();
}
