import { describe, expect, it } from "vitest";
import {
  OmnipackFulfillmentLockTimeoutError,
  OmnipackFulfillmentStateConflict,
  type OmnipackWebhookEvidence,
  type OmnipackWebhookRouteEvent,
} from "./omnipackWebhookContracts.js";

describe("OmniPack webhook contracts", () => {
  it("exposes a typed conflict that preserves a safe machine-readable reason", () => {
    const error = new OmnipackFulfillmentStateConflict("tracking_reference_owned_by_another_order", "23505");

    expect(error).toBeInstanceOf(Error);
    expect(error).toBeInstanceOf(OmnipackFulfillmentStateConflict);
    expect(error.name).toBe("OmnipackFulfillmentStateConflict");
    expect(error.message).toBe("tracking_reference_owned_by_another_order");
    expect(error.reason).toBe("tracking_reference_owned_by_another_order");
    expect(error.code).toBe("23505");
  });

  it("exposes a retryable 55P03 lock-timeout error preserving the operation", () => {
    const error = new OmnipackFulfillmentLockTimeoutError("omnipack_webhook_handoff_write_failed", "lock_timeout");

    expect(error).toBeInstanceOf(Error);
    expect(error).toBeInstanceOf(OmnipackFulfillmentLockTimeoutError);
    expect(error.name).toBe("OmnipackFulfillmentLockTimeoutError");
    expect(error.code).toBe("55P03");
    expect(error.retryable).toBe(true);
    expect(error.operation).toBe("omnipack_webhook_handoff_write_failed");
    expect(error.reason).toBe("lock_timeout");
  });

  it("keeps route events and provider evidence structurally distinct", () => {
    const routeEvents: OmnipackWebhookRouteEvent[] = [
      "shipment.accepted",
      "order.processing_started",
      "order.picked",
      "order.shipped",
      "order.delivered",
    ];
    const evidence: OmnipackWebhookEvidence = {
      provider: "omnipack",
      event: "DELIVERED",
      providerOrderId: "provider-order-1",
      orderNumber: "OPENLUP-1",
      fulfilmentNumber: "fulfilment-1",
      occurredAt: "2026-07-15T13:45:07.000Z",
      trackingNumbers: ["620999680488324432743247"],
      shippingMethods: ["INPOST_COURIER_STANDARD"],
    };

    expect(routeEvents).toHaveLength(5);
    expect(evidence.provider).toBe("omnipack");
    expect(evidence.trackingNumbers).toEqual(["620999680488324432743247"]);
  });
});
