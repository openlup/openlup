import { describe, expect, it } from "vitest";
import { classifyRequest, type RequestFacts } from "../../../src/storefront/testing/requestClass.js";

/** A same-key create the runner let through after one order existed, whose step ended with that one order. */
const answeredReplay: RequestFacts = { operation: "create", createKeySent: true, ownRequestSlot: false, ordersBefore: 1, decision: "pass", ordersAfter: 1 };

// Each row is one truth-table row of the classifier, and the input that flips it is its negative control.
describe("classifyRequest: the one decision of create, replay and observation (R11b)", () => {
  it("A1: a create under a new key is a distinct create, charged to the budget; a key an earlier create sent makes it a replay", () => {
    expect(classifyRequest({ operation: "create", createKeySent: false, ownRequestSlot: true, ordersBefore: null }))
      .toEqual({ kind: "create", charge: "creates", observationChannel: false, observes: false, blockedObservation: false });
    expect(classifyRequest({ operation: "create", createKeySent: true, ownRequestSlot: false, ordersBefore: 0 }).kind).toBe("replay");
  });

  it("A2: a blocked distinct create is no blocked observation; a blocked replay after an order existed is one", () => {
    expect(classifyRequest({ operation: "create", createKeySent: false, ownRequestSlot: true, ordersBefore: null, decision: "block" }).blockedObservation).toBe(false);
    expect(classifyRequest({ ...answeredReplay, decision: "block" }).blockedObservation).toBe(true);
  });

  it("A3: a replay is charged to its action's allowance, blocked or not; the action's own request under a kept key is not", () => {
    expect(classifyRequest(answeredReplay).charge).toBe("replays");
    expect(classifyRequest({ ...answeredReplay, decision: "block" }).charge).toBe("replays");
    expect(classifyRequest({ ...answeredReplay, ownRequestSlot: true, freshCreateFollowed: false }).charge).toBeNull();
  });

  it("A8: a same-key create holding the own-request slot is a replay once a distinct create followed it in its step", () => {
    // Settled at the end of the step: a distinct create after it was the action's own request.
    expect(classifyRequest({ ...answeredReplay, ownRequestSlot: true, freshCreateFollowed: true }).charge).toBe("replays");
    // Negative control: no distinct create followed it, so it stays the action's own request.
    expect(classifyRequest({ ...answeredReplay, ownRequestSlot: true, freshCreateFollowed: false }).charge).toBeNull();
    // While its step runs it is not yet charged.
    expect(classifyRequest({ ...answeredReplay, ownRequestSlot: true }).charge).toBeNull();
    // A distinct create is charged to the budget, slot or not.
    expect(classifyRequest({ operation: "create", createKeySent: false, ownRequestSlot: false, ordersBefore: null }).charge).toBe("creates");
  });

  it("A4: a replay answered with the existing order is an observation", () => {
    expect(classifyRequest(answeredReplay)).toEqual({ kind: "replay", charge: "replays", observationChannel: true, observes: true, blockedObservation: false });
    expect(classifyRequest({ ...answeredReplay, ownRequestSlot: true }).observes).toBe(true);
  });

  it("A5: a replay that creates the first order, or a second one, is not an observation", () => {
    expect(classifyRequest({ ...answeredReplay, ordersBefore: 0, ordersAfter: 1 })).toMatchObject({ observationChannel: false, observes: false });
    expect(classifyRequest({ ...answeredReplay, ordersAfter: 2 }).observes).toBe(false);
    // Let through before any order existed and still none after it: no existing order was named.
    expect(classifyRequest({ ...answeredReplay, ordersBefore: 0, ordersAfter: 0 }).observes).toBe(false);
  });

  it("A6: a replay with no answer, or an unread ledger, is not an observation", () => {
    expect(classifyRequest({ ...answeredReplay, decision: "withhold" }).observes).toBe(false);
    expect(classifyRequest({ ...answeredReplay, decision: "block" }).observes).toBe(false);
    expect(classifyRequest({ ...answeredReplay, ordersAfter: null }).observes).toBe(false);
    expect(classifyRequest({ ...answeredReplay, ordersBefore: null }).observes).toBe(false);
    // While the runner decides, nothing is let through yet.
    expect(classifyRequest({ operation: "create", createKeySent: true, ownRequestSlot: false, ordersBefore: 1, ordersAfter: 1 }).observes).toBe(false);
  });

  it("A7: a read observes and is charged to nothing; blocked, it is a blocked observation", () => {
    expect(classifyRequest({ operation: "read", createKeySent: false, ownRequestSlot: false, ordersBefore: null }))
      .toEqual({ kind: "read", charge: null, observationChannel: true, observes: true, blockedObservation: false });
    expect(classifyRequest({ operation: "read", createKeySent: false, ownRequestSlot: false, ordersBefore: null, decision: "block" }).blockedObservation).toBe(true);
  });
});
