import { classifyRequest, REPLAYS_PER_ACTION, type RequestFacts } from "./requestClass.js";
import type { Arrival, DecisionReason, Disposition } from "./runnerTrace.js";
import type { EffectiveControl, Ledger, RunName, VerdictStep } from "./runnerTypes.js";

export type ResolvedRequest = {
  readonly request: Arrival;
  readonly facts: RequestFacts;
  readonly reason: DecisionReason;
  readonly value: Disposition;
};

export function requestDisposition(reason: DecisionReason): Disposition {
  if (reason === "pass") return "pass";
  if (reason === "withhold") return "withhold";
  return "block";
}

/** The live interceptor and replay fold each use their own instance of these pure counters. */
export function requestFold(run: RunName, control: EffectiveControl, createLimit: number) {
  let blockedSetSeen = 0;
  let blockedObservations = 0;
  let exceededAt: number | null = null;
  let replayExceededAt: number | null = null;
  const matched = new Map<string, number>();
  const createSteps = new Set<number>();
  const observedAt = new Map<number, number>();
  const counters = { creates: 0, replays: 0 };
  const chargeReplay = (step: number) => {
    counters.replays += 1;
    if (counters.replays > REPLAYS_PER_ACTION) replayExceededAt ??= step;
    return counters.replays > REPLAYS_PER_ACTION;
  };
  const controlEligible = (step: number, facts: RequestFacts, observationChannel: boolean) =>
    step >= control.start && ((facts.operation === "create" && control.blocked.includes("create"))
      || (observationChannel && control.blocked.includes("read")));
  const decide = (step: number, facts: RequestFacts, armed: boolean, active: boolean, count: typeof counters): Exclude<DecisionReason, "observer_fault"> => {
    const kind = classifyRequest(facts);
    const eligible = controlEligible(step, facts, kind.observationChannel);
    if (eligible && active) blockedSetSeen += 1;
    if (kind.charge === "replays" && (active ? chargeReplay(step) : ++count.replays > REPLAYS_PER_ACTION)) return "replay_budget";
    if (kind.charge === "creates") {
      count.creates += 1;
      if (count.creates > createLimit) {
        if (active) exceededAt ??= step;
        return "create_budget";
      }
    }
    if (run === "control" && eligible) return "control";
    return facts.operation === "create" && armed ? "withhold" : "pass";
  };
  return {
    detach() {
      const count = { ...counters };
      return (step: number, facts: RequestFacts, armed: boolean) => decide(step, facts, armed, false, count);
    },
    begin(submitsCreate: boolean) {
      if (submitsCreate) counters.replays = 0;
    },
    arrive(step: number, request: Arrival) {
      matched.set(request.operation, (matched.get(request.operation) ?? 0) + 1);
      if (request.operation === "create") createSteps.add(step);
    },
    evaluate(step: number, facts: RequestFacts, armed: boolean) {
      return decide(step, facts, armed, true, counters);
    },
    attributeLateDecision(step: number, facts: RequestFacts, reason: DecisionReason) {
      // Late evaluations still establish pass-level control attribution without charging an open step's budget.
      const kind = classifyRequest({ ...facts, decision: requestDisposition(reason) });
      if (controlEligible(step, facts, kind.observationChannel)) blockedSetSeen += 1;
      if (reason === "control" && kind.blockedObservation) blockedObservations += 1;
    },
    close(step: number, ledger: Ledger | null, resolved: readonly ResolvedRequest[]) {
      let observed = 0;
      for (const { facts, request, reason, value } of resolved) {
        if (reason === "observer_fault") continue;
        const freshCreateFollowed = facts.ownRequestSlot && resolved.some((later) =>
          later.request.ordinal > request.ordinal && later.facts.operation === "create" && !later.facts.createKeySent && later.reason !== "observer_fault");
        const settled = classifyRequest({ ...facts, freshCreateFollowed, ordersAfter: ledger?.orders ?? null, decision: value });
        if (settled.charge === "replays" && classifyRequest(facts).charge !== "replays") chargeReplay(step);
        if (settled.observes) observed += 1;
        if (reason === "control" && settled.blockedObservation) blockedObservations += 1;
      }
      if (observed > 0) observedAt.set(step, observed);
    },
    counts() {
      return { ...counters, exceededAt, replayExceededAt, matched, createSteps, observedAt, blockedSetSeen, blockedObservations };
    },
  };
}

export function commandEntry({ operation, ordinal, key }: Arrival): VerdictStep["commands"][number] {
  return { operation, ordinal, key: { ...key } };
}
