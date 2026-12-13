import { describe, expect, it } from "vitest";
import {
  evaluateSubscriptionActionAvailability,
  subscriptionFactsSchema,
  toDisplayAmount,
  type SubscriptionActionPolicy,
  type SubscriptionFacts,
} from "../../src/storefront/index.js";

const STARTER_POLICY: SubscriptionActionPolicy = {
  actionsByStatus: {
    active: ["skip", "slide", "pause", "cancel", "order_now"],
    paused: ["resume", "cancel"],
    cancelled: ["reactivate"],
  },
  whilePaymentBlocked: ["cancel", "reactivate"],
  whilePaymentExpired: ["cancel", "resume", "reactivate"],
  editWindowActions: ["skip", "slide", "order_now"],
  visibleWhenInactive: ["resume", "cancel", "reactivate"],
};

const REFERENCE_POLICY: SubscriptionActionPolicy = {
  actionsByStatus: {
    active: ["edit", "manage_addons", "reschedule", "skip", "order_now", "pause", "cancel", "change_address"],
    paused: ["resume", "cancel", "change_address"],
    cancelled: ["reactivate"],
  },
  whilePaymentBlocked: ["change_address", "cancel"],
  whilePaymentExpired: ["change_address", "cancel", "resume"],
  editWindowActions: ["edit", "manage_addons", "reschedule", "skip", "order_now"],
  visibleWhenInactive: ["edit", "manage_addons", "reschedule", "skip", "pause", "resume", "cancel", "reactivate", "change_address"],
  requiredAuthority: {
    cancel: ["buyer_self", "support_agent"],
  },
};

function makeFacts(overrides: Partial<SubscriptionFacts> = {}): SubscriptionFacts {
  return subscriptionFactsSchema.parse({
    status: "active",
    cadenceDays: 28,
    nextCycleAt: "2030-02-01T00:00:00.000Z",
    editCutoffAt: "2030-01-30T00:00:00.000Z",
    canEditUpcomingCycle: true,
    editBlockedReason: null,
    paymentMethodChargeable: true,
    paymentState: "ok",
    deliveryAlignment: "aligned",
    recurringTotal: toDisplayAmount(2964, "USD"),
    ...overrides,
  });
}

describe("evaluateSubscriptionActionAvailability", () => {
  it("validates SubscriptionFacts with DisplayAmount money fields and rejects bad inputs", () => {
    const facts = makeFacts();
    expect(facts.cadenceDays).toBe(28);
    expect(() => subscriptionFactsSchema.parse({ ...facts, cadenceDays: 0 })).toThrow(/cadenceDays/u);
    expect(() => subscriptionFactsSchema.parse({ ...facts, paymentState: "bad" })).toThrow(/paymentState/u);
    expect(subscriptionFactsSchema.safeParse({ ...facts, cadenceDays: 0 }).success).toBe(false);
    const ok = subscriptionFactsSchema.safeParse(facts);
    expect(ok.success).toBe(true);
    if (ok.success) expect(ok.data.status).toBe("active");
  });

  it("evaluates every status, edit-window fence, and order_now visibility uniformly", () => {
    const active = makeFacts({ canEditUpcomingCycle: false, editBlockedReason: "edit_window_closed" });
    expect(evaluateSubscriptionActionAvailability(active, "skip", { policy: STARTER_POLICY })).toEqual({
      visible: true, enabled: false, reason: "edit_window_closed", repairRouteApplies: false,
    });
    expect(evaluateSubscriptionActionAvailability(active, "pause", { policy: STARTER_POLICY })).toEqual({
      visible: true, enabled: true, reason: null, repairRouteApplies: false,
    });
    const cutoffPassed = makeFacts({ canEditUpcomingCycle: true, editBlockedReason: null, editCutoffAt: "2030-01-30T00:00:00.000Z" });
    expect(evaluateSubscriptionActionAvailability(cutoffPassed, "skip", { policy: STARTER_POLICY, now: "2030-01-30T00:00:00.000Z" })).toEqual({
      visible: true, enabled: false, reason: "edit_window_closed", repairRouteApplies: false,
    });

    const paused = makeFacts({ status: "paused" });
    expect(evaluateSubscriptionActionAvailability(paused, "order_now", { policy: STARTER_POLICY })).toEqual({
      visible: false, enabled: false, reason: "not_active", repairRouteApplies: false,
    });
    expect(evaluateSubscriptionActionAvailability(paused, "cancel", { policy: STARTER_POLICY })).toEqual({
      visible: true, enabled: true, reason: null, repairRouteApplies: false,
    });
    expect(evaluateSubscriptionActionAvailability(paused, "resume", { policy: STARTER_POLICY })).toEqual({
      visible: true, enabled: true, reason: null, repairRouteApplies: false,
    });
  });

  it("gates blocked and expired payment states with repairRouteApplies and chargeable resume", () => {
    const blocked = makeFacts({ paymentState: "payment_blocked" });
    expect(evaluateSubscriptionActionAvailability(blocked, "pause", { policy: REFERENCE_POLICY })).toEqual({
      visible: true, enabled: false, reason: "payment_blocked", repairRouteApplies: true,
    });
    expect(evaluateSubscriptionActionAvailability(blocked, "cancel", { policy: REFERENCE_POLICY, actorAuthority: ["buyer_self"] })).toEqual({
      visible: true, enabled: true, reason: null, repairRouteApplies: false,
    });

    const pausedExpiredChargeable = makeFacts({ status: "paused", paymentState: "payment_expired", paymentMethodChargeable: true });
    expect(evaluateSubscriptionActionAvailability(pausedExpiredChargeable, "resume", { policy: STARTER_POLICY })).toEqual({
      visible: true, enabled: true, reason: null, repairRouteApplies: false,
    });

    const pausedExpiredUnchargeable = makeFacts({ status: "paused", paymentState: "payment_expired", paymentMethodChargeable: false });
    expect(evaluateSubscriptionActionAvailability(pausedExpiredUnchargeable, "resume", { policy: STARTER_POLICY })).toEqual({
      visible: true, enabled: false, reason: "missing_payment_method", repairRouteApplies: true,
    });
  });

  it("refuses actions with authority_insufficient when actorAuthority lacks required authority", () => {
    const facts = makeFacts();
    expect(evaluateSubscriptionActionAvailability(facts, "cancel", { policy: REFERENCE_POLICY, actorAuthority: [] })).toEqual({
      visible: true, enabled: false, reason: "authority_insufficient", repairRouteApplies: false,
    });
    expect(evaluateSubscriptionActionAvailability(facts, "cancel", { policy: REFERENCE_POLICY, actorAuthority: ["buyer_self"] })).toEqual({
      visible: true, enabled: true, reason: null, repairRouteApplies: false,
    });
  });

  it("ignores prototype properties on policy records, validates now, and fails closed on invalid cutoffs or unchargeable edit actions", () => {
    const facts = makeFacts();
    expect(evaluateSubscriptionActionAvailability(facts, "constructor", { policy: REFERENCE_POLICY })).toEqual({
      visible: true, enabled: false, reason: "action_disabled", repairRouteApplies: false,
    });
    expect(evaluateSubscriptionActionAvailability(makeFacts({ status: "toString" }), "skip", { policy: REFERENCE_POLICY })).toEqual({
      visible: true, enabled: false, reason: "not_active", repairRouteApplies: false,
    });
    expect(() => evaluateSubscriptionActionAvailability(facts, "skip", {
      policy: STARTER_POLICY,
      now: "not-a-timestamp",
    })).toThrow(/storefront_subscription_availability_invalid/u);

    expect(evaluateSubscriptionActionAvailability(
      { ...makeFacts(), editCutoffAt: "corrupt-cutoff" },
      "skip",
      { policy: STARTER_POLICY, now: "2030-01-29T00:00:00.000Z" },
    )).toEqual({
      visible: true, enabled: false, reason: "edit_window_closed", repairRouteApplies: false,
    });

    expect(evaluateSubscriptionActionAvailability(
      makeFacts({ paymentMethodChargeable: false }),
      "skip",
      { policy: STARTER_POLICY },
    )).toEqual({
      visible: true, enabled: false, reason: "missing_payment_method", repairRouteApplies: true,
    });

    expect(evaluateSubscriptionActionAvailability(
      makeFacts({ nextCycleAt: null }),
      "skip",
      { policy: STARTER_POLICY },
    )).toEqual({
      visible: true, enabled: false, reason: "edit_window_closed", repairRouteApplies: false,
    });

    expect(evaluateSubscriptionActionAvailability(
      makeFacts({ editCutoffAt: "2020-01-01T00:00:00.000Z" }),
      "skip",
      { policy: STARTER_POLICY },
    )).toEqual({
      visible: true, enabled: false, reason: "edit_window_closed", repairRouteApplies: false,
    });

    expect(evaluateSubscriptionActionAvailability(
      makeFacts({ editCutoffAt: "2030-01-30T00:00:00.000Z" }),
      "skip",
      { policy: STARTER_POLICY, now: "2030-01-29T00:00:00.000Z" },
    )).toEqual({
      visible: true, enabled: true, reason: null, repairRouteApplies: false,
    });

    expect(evaluateSubscriptionActionAvailability(
      makeFacts({ status: "paused", paymentMethodChargeable: false, paymentState: "ok" }),
      "resume",
      { policy: STARTER_POLICY },
    )).toEqual({
      visible: true, enabled: false, reason: "missing_payment_method", repairRouteApplies: true,
    });
  });
});
