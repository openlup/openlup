import type { PageHandle } from "./contracts.js";

/** What the interceptor did with a request. */
type Decision = Awaited<ReturnType<Parameters<PageHandle["intercept"]>[0]>>;

/** A request one of the runner's matchers matched. */
export type Operation = "create" | "read";

/**
 * Same-key creates one buyer action may send besides its own request: the
 * package controller's single exact replay of a create.
 */
export const REPLAYS_PER_ACTION = 1;

/**
 * What the runner knows about one matched request: when it decides it, and,
 * for a same-key create, once the request's step ended.
 */
export type RequestFacts = {
  readonly operation: Operation;
  /** For a create: an earlier create of the run carried the same command key. A read's key never counts. */
  readonly createKeySent: boolean;
  /** The first create of a buyer action the runner performed in this step: the action's own request. */
  readonly actionRequest: boolean;
  /** For a same-key create: the orders in the subject's ledger just before the runner decided it; `null` when unread. */
  readonly ordersBefore: number | null;
  /** What the runner did with the request; absent while it decides. */
  readonly decision?: Decision;
  /** For a same-key create: the orders in the ledger at the end of its step; absent or `null` when unread. */
  readonly ordersAfter?: number | null;
};

/** How the runner counts one matched request. */
export type RequestClass = {
  /** `create`: a distinct create command; `replay`: a create under a command key an earlier create sent. */
  readonly kind: "read" | "create" | "replay";
  /** The counter it is charged to: the distinct-create budget, the replay allowance of its buyer action, or neither. */
  readonly charge: "creates" | "replays" | null;
  /** A read, or a replay sent after an order already existed: it can only observe the order, so a read-blocking control covers it. */
  readonly observationChannel: boolean;
  /**
   * An authoritative observation: a read, or a replay the runner let through
   * after an order already existed whose step ended with no order beyond
   * those that existed before it. The runner cannot read the response, so it
   * decides a replay strictly from the ledger: a replay withheld, blocked,
   * sent before any order existed, with an unread ledger, or followed by a
   * new order in its step is never one.
   */
  readonly observes: boolean;
  /** Blocked while it was an observation channel: only this makes a read-blocking control applied. */
  readonly blockedObservation: boolean;
};

/**
 * The one decision of whether a matched request is a distinct create, a
 * same-key replay or a read, what it is charged to and whether it observed
 * the order. The create budget, the replay allowance, the read matcher, the
 * control's application and `auto_progress_undeclared` all count by it.
 *
 * Only creates register command keys, so a read never makes a later create a
 * replay. A buyer action's own request is charged to the budget when its key
 * is new and to nothing when it reuses a key (placing the order again under
 * the retained key); every other same-key create is charged to the replay
 * allowance of the last buyer action, blocked or not.
 */
export function classifyRequest(facts: RequestFacts): RequestClass {
  if (facts.operation === "read") {
    return { kind: "read", charge: null, observationChannel: true, observes: true, blockedObservation: facts.decision === "block" };
  }
  if (!facts.createKeySent) {
    return { kind: "create", charge: "creates", observationChannel: false, observes: false, blockedObservation: false };
  }
  const before = facts.ordersBefore ?? 0;
  const existed = before > 0;
  const after = facts.ordersAfter ?? null;
  return {
    kind: "replay",
    charge: facts.actionRequest ? null : "replays",
    observationChannel: existed,
    observes: existed && facts.decision === "pass" && after !== null && after <= before,
    blockedObservation: existed && facts.decision === "block",
  };
}
