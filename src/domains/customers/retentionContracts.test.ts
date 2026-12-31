import { MANAGED_DATED_PAUSE_PRESETS, MANAGED_RETENTION_OFFER_KINDS } from "../subscription/cancelSurveyContract.js";
import type { ManagedDatedPausePreset, ManagedPauseResumeDateAction, ManagedRetentionOfferKind } from "@openlup/platform/subscriptions/contracts";
import type { SubscriptionSelfServiceAction } from "../subscription/selfServiceContracts.js";
import { describe, expect, expectTypeOf, it } from "vitest";
import {
  customerSubscriptionActionResponseSchema,
  customerSubscriptionActionSchema,
} from "./selfServiceContracts.js";

import { customerSubscriptionPreviewRequestSchema } from "./subscriptionFacadeContracts.js";

const subscriptionId = "00000000-0000-4000-8000-000000000001";
const identity = { subscriptionId, idempotencyKey: "request-key" };
const survey = { reasonCode: "example_timing" };
const saveOffer = { kind: "slide", offerId: "offer-example", accepted: true };

describe("managed retention request and receipt", () => {
  it("uses the reviewed dates and attribution vocabulary", () => {
    expectTypeOf<typeof MANAGED_DATED_PAUSE_PRESETS[number]>().toEqualTypeOf<ManagedDatedPausePreset>();
    expectTypeOf<typeof MANAGED_RETENTION_OFFER_KINDS[number]>().toEqualTypeOf<ManagedRetentionOfferKind>();
    type DateAction = Extract<SubscriptionSelfServiceAction, { action: "set_pause_resume_date" }>;
    expectTypeOf<DateAction>().not.toBeNever();
    expectTypeOf<DateAction>().toMatchTypeOf<ManagedPauseResumeDateAction>();
    expect(MANAGED_DATED_PAUSE_PRESETS).toEqual(["2_weeks", "1_month", "2_months"]);
    expect(MANAGED_RETENTION_OFFER_KINDS).toEqual([
      "pause", "skip", "reschedule", "plan_length", "recipe_mix", "support_callback",
      "slide", "package_edit", "address", "support_contact", "retention_discount",
    ]);
  });

  it.each([
    { action: "skip_next_cycle" },
    { action: "slide_next_cycle", newNextCycleAt: "2030-05-01T10:00:00Z" },
  ])("parses optional attribution on $action", fields => {
    for (const attribution of [{}, { survey }, { saveOffer }, { survey, saveOffer }]) {
      const input = { ...identity, ...fields, ...attribution };
      expect(customerSubscriptionActionSchema.parse(input)).toEqual(input);
    }
    expect(customerSubscriptionActionSchema.safeParse({
      ...identity, ...fields, saveOffer: { ...saveOffer, kind: "invalid" },
    }).success).toBe(false);
  });

  it("keeps omitted and explicit indefinite pause forms", () => {
    const pause = { ...identity, action: "pause" };
    expect(customerSubscriptionActionSchema.parse(pause)).toEqual(pause);
    expect(customerSubscriptionActionSchema.parse({ ...pause, pausePreset: "indefinite" }))
      .toEqual({ ...pause, pausePreset: "indefinite" });
  });

  it.each(MANAGED_RETENTION_OFFER_KINDS)("validates %s attribution", kind => {
    const request = { ...identity, action: "skip_next_cycle", saveOffer: { ...saveOffer, kind } };
    expect(customerSubscriptionActionSchema.parse(request)).toEqual(request);
  });

  it.each(MANAGED_DATED_PAUSE_PRESETS)("sets %s and accepts preset-free extension", pausePreset => {
    const edit = { ...identity, action: "set_pause_resume_date" };
    const set = { ...edit, mode: "set", pausePreset };
    const extend = { ...edit, mode: "extend" };
    expect(customerSubscriptionActionSchema.parse(set)).toEqual(set);
    expect(customerSubscriptionActionSchema.parse(extend)).toEqual(extend);
  });

  it.each([
    { mode: "set" }, { mode: "set", pausePreset: "indefinite" }, { mode: "extend", pausePreset: undefined },
    { mode: "extend", pausePreset: null }, { mode: "extend", pausePreset: "2_weeks" }, { mode: "change" },
  ])("rejects mismatched date edit input %j", fields => {
    expect(customerSubscriptionActionSchema.safeParse({ ...identity, action: "set_pause_resume_date", ...fields }).success)
      .toBe(false);
  });

  it("parses the distinct date-edit action and replayed receipt", () => {
    const request = { ...identity, action: "set_pause_resume_date", mode: "set", pausePreset: "2_months" };
    expect(customerSubscriptionActionSchema.parse(request)).toEqual(request);
    expect(customerSubscriptionPreviewRequestSchema.safeParse({ subscriptionAction: request }).success).toBe(false);
    const result = {
      contractVersion: "customer.self_service.v1",
      subscriptionAction: {
        subscriptionId, action: request.action, status: "replayed", subscriptionStatus: "active",
        nextCycleAt: "2030-06-01T10:00:00Z", templateVersion: 1,
        eventId: "00000000-0000-4000-8000-000000000002",
      },
    };
    expect(customerSubscriptionActionResponseSchema.parse(result)).toEqual(result);
  });
});
