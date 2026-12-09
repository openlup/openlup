import { describe, expect, it } from "vitest";
import { parseDeliveryAlignmentAdmissionResponse } from "./callSubscriptionDeliveryAlignmentAdmission.js";

describe("parseDeliveryAlignmentAdmissionResponse", () => {
  it("rejects RPC failures and malformed responses", () => {
    expect(() => parseDeliveryAlignmentAdmissionResponse(null, { message: "db unavailable" }))
      .toThrow("subscription_delivery_alignment_admission_failed: db unavailable");
    expect(() => parseDeliveryAlignmentAdmissionResponse({ allowed: true }, null))
      .toThrow("subscription_delivery_alignment_admission_invalid_response");
  });
});
