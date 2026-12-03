import type { StorefrontObserver, StorefrontScenario } from "./contracts.js";
import { classifyRequest, REPLAYS_PER_ACTION, type Operation, type RequestFacts } from "./requestClass.js";
import type { CommandMatcher, EffectiveControl, Ledger, RunName, RunRecord, VerdictStep } from "./runnerTypes.js";
import { matches } from "./runnerValidation.js";

export type StepInterceptorInput = {
  readonly run: RunName;
  readonly subject: string;
  readonly scenario: StorefrontScenario;
  readonly control: EffectiveControl;
  readonly create: CommandMatcher;
  readonly read: CommandMatcher | undefined;
  readonly keyHeader: string;
  readonly observer: StorefrontObserver;
  readonly record: RunRecord;
  readonly fromObserver: <T>(index: number | null, call: () => Promise<T>) => Promise<T | null>;
};

export function createStepInterceptor(input: StepInterceptorInput) {
  const { run, subject, scenario, control, create, read, keyHeader, observer, record, fromObserver } = input;
  let stepIndex = -1;
  let commands: VerdictStep["commands"] = [];
  let ordinal = 0;
  // First ordinal of each command key over every matched request (the verdict's `sameAs`), and over creates only (replays).
  const keys = new Map<string, number>();
  const createKeys = new Set<string>();
  // The replay allowance in use: the replays charged since the last act the runner performed that submits a create
  // (`submitsCreate`). Only such an act opens a new one; the run starts with one, so a replay before any is charged too.
  let allowance = { replays: 0 };
  // Whether the current step still holds the slot of its action's own request: open at the start of an act step that
  // submits a create, taken by the step's first create, closed at the end of the step whether or not one was sent.
  let slotOpen = false;
  // The matched requests of the current step in arrival order, judged by classifyRequest once the step ended.
  let stepFacts: { readonly facts: RequestFacts; readonly ordinal: number }[] = [];
  let withhold: "idle" | "armed" | "applied" = "idle";
  let hold: { used: boolean; released: Promise<void> } | null = null;
  let exceededAt: number | null = null;
  let replayExceededAt: number | null = null;
  let replayCount = 0;

  const decide = async (request: { method: string; path: string; header(name: string): string | null }) => {
    const operation: Operation | null = matches(create, request) ? "create" : read !== undefined && matches(read, request) ? "read" : null;
    if (operation === null) return "pass" as const;
    const value = request.header(keyHeader);
    const present = value !== null && value !== "";
    const current = ordinal;
    ordinal += 1;
    let sameAs: number | null = null;
    let createKeySent = false;
    if (present) {
      const first = keys.get(value);
      if (first === undefined) keys.set(value, current);
      else sameAs = first;
      if (operation === "create") {
        createKeySent = createKeys.has(value);
        createKeys.add(value);
      }
    }
    commands.push({ operation, ordinal: current, key: { present, sameAs } });
    record.matched[operation] += 1;
    if (operation === "create") record.createSteps.add(stepIndex);
    // Taken on arrival, before any await, so the first create of the step holds it.
    const ownRequestSlot = operation === "create" && slotOpen;
    if (ownRequestSlot) slotOpen = false;
    // A same-key create observes the existing order only when one existed before it: read the ledger before deciding.
    let ordersBefore: number | null = null;
    if (operation === "create" && createKeySent) {
      const ledger = await fromObserver(stepIndex, () => observer.ledger(subject));
      if (ledger === null) return "block" as const;
      ordersBefore = ledger.orders;
    }
    const facts: RequestFacts = { operation, createKeySent, ownRequestSlot, ordersBefore };
    const decided = (decision: "pass" | "withhold" | "block") => {
      stepFacts.push({ facts: { ...facts, decision }, ordinal: current });
      return decision;
    };
    const kind = classifyRequest(facts);
    // The control blocks its commands; blocking reads also blocks a replay that can only observe the existing order.
    const blocking = stepIndex >= control.start && (control.blocked.includes(operation) || (kind.observationChannel && control.blocked.includes("read")));
    if (blocking) record.blockedSetSeen += 1;
    if (kind.charge === "replays") {
      // One replay per action that submits a create besides its own request, blocked or not, in both runs: more is a same-key loop.
      allowance.replays += 1;
      if (allowance.replays > REPLAYS_PER_ACTION) {
        replayExceededAt ??= stepIndex;
        replayCount = allowance.replays;
        return decided("block");
      }
    } else if (kind.charge === "creates") {
      record.creates += 1;
      if (record.creates > scenario.budget.creates) {
        exceededAt ??= stepIndex;
        return decided("block");
      }
    }
    if (run === "control" && blocking) {
      // Only a blocked read or a blocked replay that could only observe the existing order applies the control.
      if (classifyRequest({ ...facts, decision: "block" }).blockedObservation) record.blockedObservations += 1;
      return decided("block");
    }
    if (operation === "create" && withhold === "armed") {
      withhold = "applied";
      return decided("withhold");
    }
    if (operation === "create" && hold !== null && !hold.used) {
      hold.used = true;
      await hold.released;
    }
    return decided("pass");
  };

  return {
    decide,
    beginStep(index: number, submitsCreate: boolean) {
      stepIndex = index;
      commands = [];
      stepFacts = [];
      if (submitsCreate) allowance = { replays: 0 };
      slotOpen = submitsCreate;
    },
    armWithhold() {
      withhold = "armed";
    },
    consumeWithhold(): boolean {
      const missed = withhold === "armed";
      withhold = "idle";
      return missed;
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
    settleStep(index: number, ledger: Ledger | null) {
      // The step ended: its own-request slot closes, and a same-key create that held it is settled. It stays the
      // action's own request only if no distinct create followed it in the step; otherwise it was a replay, charged now.
      slotOpen = false;
      const settled = stepFacts.map(({ facts, ordinal: itemOrdinal }) => ({
        ...facts,
        ...(facts.ownRequestSlot ? { freshCreateFollowed: stepFacts.some((later) => later.ordinal > itemOrdinal && later.facts.operation === "create" && !later.facts.createKeySent) } : {}),
        ordersAfter: ledger?.orders ?? null,
      }));
      for (const [position, facts] of settled.entries()) {
        if (classifyRequest(facts).charge !== "replays" || classifyRequest(stepFacts[position]!.facts).charge === "replays") continue;
        allowance.replays += 1;
        if (allowance.replays > REPLAYS_PER_ACTION) {
          replayExceededAt ??= index;
          replayCount = allowance.replays;
        }
      }
      // A replay observed the order only when the step ended with no order beyond those before it (classifyRequest).
      const observed = settled.filter((facts) => classifyRequest(facts).observes).length;
      if (observed > 0) record.observedAt.set(index, observed);
      return { commands, exceededAt, replayExceededAt, replayCount };
    },
  };
}
