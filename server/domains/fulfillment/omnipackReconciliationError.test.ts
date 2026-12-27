import { describe, expect, it } from "vitest";
import {
  isOmnipackReconciliationManualReviewError,
  omnipackReconciliationWriteError,
} from "./omnipackReconciliationError.js";

describe("OmniPack reconciliation errors", () => {
  it("allows only whitelisted state conflicts into manual review", () => {
    const stateConflict = omnipackReconciliationWriteError("provider_stock_consumed", {
      code: "22023",
      message: "commerce_fulfillment_provider_stock_consumed_requires_label",
    });
    const invalidInput = omnipackReconciliationWriteError("provider_stock_consumed", {
      code: "22023",
      message: "commerce_fulfillment_provider_stock_consumed_invalid_input",
    });
    const unknown = omnipackReconciliationWriteError("provider_stock_consumed", {
      code: "XX000",
      message: "raw provider payload must not propagate",
    });

    expect(isOmnipackReconciliationManualReviewError(stateConflict)).toBe(true);
    expect(isOmnipackReconciliationManualReviewError(invalidInput)).toBe(false);
    expect(isOmnipackReconciliationManualReviewError(unknown)).toBe(false);
    expect(unknown.message).not.toContain("raw provider payload");

    for (const [operation, message, expectedManual] of [
      ["tracking_reference", "tracking_reference_owned_by_another_order", true],
      ["tracking_reference", "tracking_reference_owned_by_another_parcel", true],
      ["tracking_reference", "commerce_fulfillment_tracking_ref_conflict", true],
      ["tracking_event", "commerce_fulfillment_tracking_after_delivered_forbidden", true],
      ["tracking_event", "commerce_fulfillment_tracking_before_handoff_forbidden", false],
      ["dispatch_ref_lookup", "omnipack_dispatch_ref_ambiguous_parcel", true],
    ] as const) {
      const classified = omnipackReconciliationWriteError(operation, { code: "22023", message });
      expect(classified.domainReason).toBe(message);
      expect(isOmnipackReconciliationManualReviewError(classified)).toBe(expectedManual);
    }
  });
});
