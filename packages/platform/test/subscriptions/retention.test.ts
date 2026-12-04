import { describe, expect, expectTypeOf, it } from "vitest";
import { retentionFields } from "../../src/subscriptions/lifecycleTerms.js";
import * as contracts from "../../src/subscriptions/contracts/index.js";
import type {
  ManagedDatedPausePreset,
  ManagedPauseResumeDateAction,
  ManagedRetentionOfferKind,
  SubscriptionCommand,
  SubscriptionPauseResumeDate,
} from "../../src/subscriptions/contracts/index.js";

describe("managed retention contracts", () => {
  it("keeps portable runtime code outside the type-only contracts entry", () => {
    expect(Object.keys(contracts)).toEqual([]);
  });

  it("binds the dated preset to a set command", () => {
    expectTypeOf<Extract<ManagedPauseResumeDateAction, { mode: "set" }>["pausePreset"]>()
      .toEqualTypeOf<ManagedDatedPausePreset>();
    expectTypeOf<Extract<ManagedPauseResumeDateAction, { mode: "extend" }>["pausePreset"]>()
      .toEqualTypeOf<undefined>();
    expectTypeOf<ManagedDatedPausePreset>().toEqualTypeOf<"2_weeks" | "1_month" | "2_months">();
  });

  it("keeps the managed attribution vocabulary independent of native offer acceptance", () => {
    expectTypeOf<ManagedRetentionOfferKind>().toEqualTypeOf<
      "pause" | "skip" | "reschedule" | "plan_length" | "recipe_mix" | "support_callback"
      | "slide" | "package_edit" | "address" | "support_contact" | "retention_discount"
    >();
  });
});


describe("native retention contracts", () => {
  it("places customer date edits in the command union with a preset only in set mode", () => {
    expectTypeOf<Extract<SubscriptionCommand, { action: "set_pause_resume_date" }>>().toExtend<SubscriptionPauseResumeDate>();
    expectTypeOf<Extract<SubscriptionPauseResumeDate, { mode: "extend" }>["pausePreset"]>().toEqualTypeOf<undefined>();
  });

  const skip: Extract<SubscriptionCommand, { action: "skip" }> = {
    action: "skip", actor: { kind: "customer", actorId: "actor", clientId: "client" },
    subscriptionId: "subscription", idempotencyKey: "schedule-change", now: "2030-01-01T00:00:00Z", reason: null, confirmedChargeTiming: false,
  };
  it.each(["pause", "skip", "reschedule", "plan_length", "recipe_mix", "support_callback", "slide", "package_edit", "address", "support_contact", "retention_discount"] as const)(
    "accepts structured %s attribution independently or with a survey", kind => {
      const saveOffer = { kind, offerId: "adjustment", accepted: true }, survey = { reasonCode: "schedule" };
      expect(retentionFields({ ...skip, saveOffer })).toEqual({ saveOffer });
      expect(retentionFields({ ...skip, survey })).toEqual({ survey });
      expect(retentionFields({ ...skip, survey, saveOffer })).toEqual({ survey, saveOffer });
    },
  );
  it("rejects unknown offer kinds and keeps legacy cancel text", () => {
    const kind = "unknown" as ManagedRetentionOfferKind;
    expect(retentionFields({ ...skip, saveOffer: { kind, offerId: "unrecognized", accepted: true } })).toBeNull();
    expect(retentionFields({ ...skip, action: "cancel", survey: "legacy" })).toEqual({ survey: "legacy" });
  });
});
