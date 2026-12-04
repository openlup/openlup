import { describe, expect, expectTypeOf, it } from "vitest";
import * as contracts from "../../src/subscriptions/contracts/index.js";
import type {
  ManagedDatedPausePreset,
  ManagedPauseResumeDateAction,
  ManagedRetentionOfferKind,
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
