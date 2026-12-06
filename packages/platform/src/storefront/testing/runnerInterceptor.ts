import type { StorefrontObserver, StorefrontScenario } from "./contracts.js";
import type { Operation, RequestFacts } from "./requestClass.js";
import { requestDisposition, requestFold, type ResolvedRequest } from "./runnerRequests.js";
import type { Arrival, DecisionReason, Observation } from "./runnerTrace.js";
import type { CommandMatcher, EffectiveControl, Ledger, RunName } from "./runnerTypes.js";
import { describeError, matches } from "./runnerValidation.js";

export function createStepInterceptor(input: {
  readonly run: RunName;
  readonly subject: string;
  readonly scenario: StorefrontScenario;
  readonly control: EffectiveControl;
  readonly create: CommandMatcher;
  readonly read: CommandMatcher | undefined;
  readonly keyHeader: string;
  readonly observer: StorefrontObserver;
  readonly record: (event: Observation) => void;
}) {
  const { run, subject, scenario, control, create, read, keyHeader, observer, record } = input;
  const budget = requestFold(run, control, scenario.budget.creates);
  let current = newStep(null, false);
  let ordinal = 0;
  const keys = new Map<string, number>();
  const createKeys = new Set<string>();
  let withhold: "idle" | "armed" | "applied" = "idle";
  let hold: { used: boolean; released: Promise<void> } | null = null;

  function newStep(step: number | null, slot: boolean) {
    return {
      step, slot, closed: false, evaluate: budget.evaluate,
      resolved: [] as ResolvedRequest[],
    };
  }

  const readOrders = async (step: number | null): Promise<number | null> => {
    try {
      return (await observer.ledger(subject)).orders;
    } catch (error) {
      record({ kind: "fault", step, source: "observer", operation: "request_ledger", diagnostic: describeError(error) });
      return null;
    }
  };

  const decide = (input: { method: string; path: string; header(name: string): string | null }) => {
    try {
      const operation: Operation | null = matches(create, input) ? "create" : read !== undefined && matches(read, input) ? "read" : null;
      if (operation === null) return Promise.resolve("pass" as const);
      const value = input.header(keyHeader);
      const present = value !== null && value !== "";
      const ownRequestSlot = operation === "create" && current.slot;
      if (ownRequestSlot) current.slot = false;
      const request: Arrival = {
        operation, ordinal, key: { present, sameAs: present ? keys.get(value) ?? null : null },
        createKeySent: operation === "create" && present && createKeys.has(value), ownRequestSlot,
      };
      if (present) {
        if (request.key.sameAs === null) keys.set(value, ordinal);
        if (operation === "create") createKeys.add(value);
      }
      ordinal += 1;
      return decideMatched(current, request);
    } catch (error) {
      return Promise.reject(error);
    }
  };

  async function decideMatched(context: ReturnType<typeof newStep>, request: Arrival) {
    const { step } = context;
    record({ kind: "arrival", step, request });
    const dispose = (reason: DecisionReason) => {
      const value = requestDisposition(reason);
      record({ kind: "disposition", step, ordinal: request.ordinal, reason, value });
      return value;
    };

    const ordersBefore = request.createKeySent ? await readOrders(step) : null;
    if (request.createKeySent && ordersBefore === null) return dispose("observer_fault");
    const facts: RequestFacts = { ...request, ordersBefore };
    const armed = !context.closed && withhold === "armed";
    const reason = context.evaluate(step ?? -1, facts, armed);
    const waiting = !context.closed && reason === "pass" && request.operation === "create" && hold !== null && !hold.used ? hold : null;
    record({ kind: "evaluate", step, ordinal: request.ordinal, ordersBefore, armed, reason, held: waiting !== null });
    if (reason === "withhold") withhold = "applied";
    if (waiting !== null) {
      waiting.used = true;
      await waiting.released;
    }
    const disposition = dispose(reason);
    if (!context.closed) context.resolved.push({ request, facts, reason, value: disposition });
    return disposition;
  }

  return {
    decide,
    beginStep(index: number, submitsCreate: boolean, skipped: boolean) {
      // Interception may be called during installation, before the first step opens.
      if (!current.closed) current.evaluate = budget.detach();
      current.closed = true;
      current = newStep(index, submitsCreate);
      budget.begin(submitsCreate);
      record({ kind: "begin", step: index, submitsCreate, skipped });
    },
    armWithhold() {
      withhold = "armed";
    },
    consumeWithhold(step: number) {
      record({ kind: "withhold_check", step, missed: withhold === "armed" });
      withhold = "idle";
    },
    async withHold(action: () => Promise<void>) {
      let release = () => undefined as void;
      hold = { used: false, released: new Promise<void>((resolve) => { release = resolve; }) };
      try {
        await action();
      } finally {
        release();
        hold = null;
      }
    },
    discardKeys() {
      keys.clear();
      createKeys.clear();
    },
    close(step: number, ledger: Ledger | null) {
      budget.close(step, ledger, current.resolved);
      current.evaluate = budget.detach();
      current.closed = true;
      current.slot = false;
    },
  };
}
