import { CUSTOMER_FULFILLMENT_STEPS } from "../src/commerce-status/index.js";
import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { FULFILLMENT_STATUS_MAP, FULFILLMENT_STATUS_EFFECTS, CANONICAL_LOCAL_FULFILLMENT_STATUSES, CUSTOMER_STEP_SEQUENCE, canonicalStatusToken, customerStepFromSignals, phaseIndexForStep, stepForToken, stepLabelKey, timelineLabelForStep, trackingPhaseKeyForStep, stepUsesTruckIcon } from "../src/fulfillment/index.js";

describe("contributed status canon (W1)", () => {
  it("preserves the donor canonical projection bytes after removing private trace columns", () => {
    const projection = FULFILLMENT_STATUS_MAP.stages.map(({ customerStep, rank, phaseIndex, onTrack, localStatus, omsFulfillmentStatus, orderStatus, aliasTokens, effects }) => ({ customerStep, rank, phaseIndex, onTrack, localStatus, omsFulfillmentStatus, orderStatus, aliasTokens, effects }));
    expect(CUSTOMER_FULFILLMENT_STEPS).toEqual(projection.map(stage => stage.customerStep));
    expect(createHash("sha256").update(JSON.stringify(projection)).digest("hex")).toBe("93ec11a68d386d2a742a2925154482766cd30380382b5836903b8039fe602023");
    expect(CANONICAL_LOCAL_FULFILLMENT_STATUSES).toEqual(["provider_received", "picking", "packed", "in_transit", "delivered", "exception", "cancelled"]);
  });
  it("resolves every donor token and retains conservative fallback and rank decisions", () => {
    for (const stage of FULFILLMENT_STATUS_MAP.stages) {
      for (const token of [...stage.localStatus, ...stage.omsFulfillmentStatus, ...stage.orderStatus, ...stage.aliasTokens]) expect(stepForToken(token)).toBe(stage.customerStep);
    }
    expect(canonicalStatusToken("  Label-Created  ")).toBe("label_created");
    expect(stepForToken("future_unknown")).toBeNull();
    expect(stepForToken("future_deliver_event")).toBe("delivered"); // display fallback only, never arrival evidence
    expect(customerStepFromSignals(["label_created", "picking"])).toBe("packing");
    expect(customerStepFromSignals(["returned_to_sender", "delivered"])).toBe("delivered");
    expect(customerStepFromSignals([null, undefined, "unknown"])).toBe("paid");
  });
  it("keeps off-track phases and host label bytes separate from arrival proof", () => {
    expect(CUSTOMER_STEP_SEQUENCE).toEqual(["paid", "accepted", "packing", "transit", "delivered"]);
    for (const stage of FULFILLMENT_STATUS_MAP.stages) {
      expect(phaseIndexForStep(stage.customerStep)).toBe(stage.phaseIndex);
      expect(stepLabelKey(stage.customerStep)).toBe(stage.stepLabelKey);
      expect(timelineLabelForStep(stage.customerStep)).toBe(stage.timelineLabel);
      expect(trackingPhaseKeyForStep(stage.customerStep)).toBe(stage.trackingPhaseKey);
      expect(stepUsesTruckIcon(stage.customerStep)).toBe(["transit", "delivered"].includes(stage.customerStep));
    }
    expect(phaseIndexForStep("exception")).toBe(1);
    expect(phaseIndexForStep("cancelled")).toBe(0);
  });
});


it("prefers canonical packed while retaining every historical packing alias", () => {
  expect(CANONICAL_LOCAL_FULFILLMENT_STATUSES).toContain("packed");
  expect(stepForToken("packed")).toBe("packing");
  for (const alias of ["picked", "in_fulfillment", "ready_for_packing", "awaiting_courier", "ready_for_pickup"]) {
    expect(stepForToken(alias)).toBe(stepForToken("packed"));
  }
  for (const stage of FULFILLMENT_STATUS_MAP.stages) expect(stage).not.toHaveProperty("providers");
});

it("publishes machine-readable FULFILLMENT_STATUS_EFFECTS covering every canonical status without UI prose", () => {
  expect(Object.keys(FULFILLMENT_STATUS_EFFECTS).sort()).toEqual([...CANONICAL_LOCAL_FULFILLMENT_STATUSES].sort());
  expect(FULFILLMENT_STATUS_EFFECTS.picking).toMatchObject({ stockEffect: "reserved", consumesStock: false, handsOver: false, offTrack: false });
  expect(FULFILLMENT_STATUS_EFFECTS.packed).toMatchObject({ stockEffect: "consumed", consumesStock: true, handsOver: false, offTrack: false });
  expect(FULFILLMENT_STATUS_EFFECTS.in_transit).toMatchObject({ consumesStock: true, handsOver: true, suppressDispatchedNotification: false, trackingStatus: "in_transit", offTrack: false });
  expect(FULFILLMENT_STATUS_EFFECTS.delivered).toMatchObject({ consumesStock: true, handsOver: true, suppressDispatchedNotification: true, trackingStatus: "delivered", offTrack: false });
  expect(FULFILLMENT_STATUS_EFFECTS.exception).toMatchObject({ stockEffect: "held", consumesStock: false, handsOver: false, offTrack: true });
  expect(FULFILLMENT_STATUS_EFFECTS.cancelled).toMatchObject({ stockEffect: "released", consumesStock: false, handsOver: false, offTrack: true });
});
