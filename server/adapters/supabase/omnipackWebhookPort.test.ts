import { describe, expect, it, vi } from "vitest";
import {
  OmnipackFulfillmentLockTimeoutError,
  OmnipackFulfillmentStateConflict,
} from "../../domains/fulfillment/omnipackWebhookContracts.js";
import {
  createSupabaseOmnipackWebhookPort,
  type OmnipackWebhookSupabaseClient,
} from "./omnipackWebhookPort.js";

const PROVIDER = "omnipack";

describe("Supabase OmniPack webhook port", () => {
  it("replays existing inbound events before insert", async () => {
    const client = fakeClient({
      inboundExisting: { id: "evt-1" },
    });
    const port = createSupabaseOmnipackWebhookPort(client as unknown as OmnipackWebhookSupabaseClient);

    await expect(port.ingestInboundEvent({
      providerEventId: "order.shipped:openlup:FUL:now",
      eventType: "order.shipped",
      processingStatus: "received",
      payload: { sanitized: true },
      error: {},
    })).resolves.toEqual({ inboundProviderEventId: "evt-1", replayed: true });

    expect(client.calls.some((call) => call.table === "inbound_provider_events" && call.op === "insert")).toBe(false);
  });

  it("matches dispatch refs deterministically by indexed provider order id", async () => {
    const client = fakeClient({
      dispatchRef: {
        id: "ref-1",
        fulfillment_order_id: "ful-1",
        order_id: "order-1",
        provider_order_id: "provider-order-1",
      },
    });
    const port = createSupabaseOmnipackWebhookPort(client as unknown as OmnipackWebhookSupabaseClient);

    await expect(port.findDispatchRef({
      provider: PROVIDER,
      event: "order.shipped",
      providerOrderId: "provider-order-1",
      orderNumber: null,
      fulfilmentNumber: "FUL-1001",
      occurredAt: "2026-06-10T09:00:00+00:00",
      trackingNumbers: [],
      shippingMethods: [],
    })).resolves.toEqual({
      dispatchRefId: "ref-1",
      fulfillmentOrderId: "ful-1",
      orderId: "order-1",
      providerOrderId: "provider-order-1",
    });

    expect(client.calls).toContainEqual(expect.objectContaining({
      table: "omnipack_dispatch_refs",
      op: "select",
      filters: expect.objectContaining({
        provider_kind: PROVIDER,
        provider_order_id: "provider-order-1",
      }),
    }));
  });

  it("does not scan sanitized dispatch evidence when provider order id is missing", async () => {
    const client = fakeClient({
      dispatchRef: {
        id: "ref-1",
        fulfillment_order_id: "ful-1",
        order_id: "order-1",
        provider_order_id: "provider-order-1",
      },
    });
    const port = createSupabaseOmnipackWebhookPort(client as unknown as OmnipackWebhookSupabaseClient);

    await expect(port.findDispatchRef({
      provider: PROVIDER,
      event: "order.shipped",
      providerOrderId: null,
      orderNumber: null,
      fulfilmentNumber: "FUL-1001",
      occurredAt: "2026-06-10T09:00:00+00:00",
      trackingNumbers: [],
      shippingMethods: [],
    })).resolves.toBeNull();

    expect(client.calls.some((call) => call.table === "omnipack_dispatch_refs")).toBe(false);
  });

  it("classifies ambiguous multi-parcel dispatch refs as state conflicts", async () => {
    const client = fakeClient({
      orderRow: { id: "order-1" },
      dispatchRefs: [
        { id: "ref-2", fulfillment_order_id: "ful-2", order_id: "order-1", provider_order_id: "p-2" },
        { id: "ref-1", fulfillment_order_id: "ful-1", order_id: "order-1", provider_order_id: "p-1" },
      ],
    });
    const port = createSupabaseOmnipackWebhookPort(client as unknown as OmnipackWebhookSupabaseClient);

    await expect(port.findDispatchRef({
      provider: PROVIDER,
      event: "order.delivered",
      providerOrderId: null,
      orderNumber: "ORD-1",
      fulfilmentNumber: null,
      occurredAt: "2025-06-10T09:00:00+00:00",
      trackingNumbers: [],
      shippingMethods: [],
    })).rejects.toThrow(OmnipackFulfillmentStateConflict);
  });

  it("records status evidence through the service-role RPC", async () => {
    const client = fakeClient({
      rpcResult: { statusEvidenceId: "status-1", replayed: true },
    });
    const port = createSupabaseOmnipackWebhookPort(client as unknown as OmnipackWebhookSupabaseClient);

    await expect(port.recordStatusEvidence({
      idempotencyKey: "key-1",
      fulfillmentOrderId: "ful-1",
      dispatchRefId: "ref-1",
      providerStatus: "shipping",
      providerSubStatus: "order.shipped",
      localStatus: "in_transit",
      occurredAt: "2026-06-10T09:00:00+00:00",
      inboundProviderEventId: "evt-1",
      sanitizedPayload: { sanitized: true },
    })).resolves.toEqual({ statusEvidenceId: "status-1", replayed: true });

    expect(client.rpc).toHaveBeenCalledWith("omnipack_record_status_evidence", expect.objectContaining({
      p_idempotency_key: "key-1",
      p_fulfillment_order_id: "ful-1",
      p_dispatch_ref_id: "ref-1",
      p_provider_status: "shipping",
      p_evidence_kind: "webhook",
      p_inbound_provider_event_id: "evt-1",
    }));
  });

  it("upserts webhook tracking refs with carrier metadata and records tracking events", async () => {
    const client = fakeClient({
      trackingReadBack: {
        id: "ext-1",
        order_id: "order-1",
        fulfillment_order_id: "ful-1",
        provider_kind: PROVIDER,
        provider_tracking_id: "INPOST-TRACK-1001",
        tracking_url: "https://inpost.example/track/INPOST-TRACK-1001",
        carrier_kind: "inpost",
        service: "INPOST_PACZKOMAT",
        active: true,
      },
      rpcResult: { replayed: false },
    });
    const port = createSupabaseOmnipackWebhookPort(client as unknown as OmnipackWebhookSupabaseClient);

    await expect(port.recordTrackingReference({
      idempotencyKey: "tracking-key-1",
      orderId: "order-1",
      fulfillmentOrderId: "ful-1",
      trackingNumber: "INPOST-TRACK-1001",
      trackingUrl: "https://inpost.example/track/INPOST-TRACK-1001",
      carrierKind: "inpost",
      service: "INPOST_PACZKOMAT",
      status: "in_transit",
      rawEvent: { provider: PROVIDER },
    })).resolves.toEqual({ replayed: false, readBack: true });

    expect(client.calls).toContainEqual(expect.objectContaining({
      table: "shipment_external_refs",
      op: "upsert",
      values: expect.objectContaining({
        order_id: "order-1",
        // The reference names the parcel it belongs to, or an order carrying a replacement
        // cannot say which of its two tracking numbers is the current one.
        fulfillment_order_id: "ful-1",
        provider_kind: PROVIDER,
        provider_tracking_id: "INPOST-TRACK-1001",
        tracking_url: "https://inpost.example/track/INPOST-TRACK-1001",
        carrier_kind: "inpost",
        service: "INPOST_PACZKOMAT",
        active: true,
      }),
    }));
    expect(client.rpc).toHaveBeenCalledWith("commerce_fulfillment_record_tracking_event", expect.objectContaining({
      p_idempotency_key: "tracking-key-1",
      p_fulfillment_order_id: "ful-1",
      p_status: "in_transit",
      p_provider_tracking_id: "INPOST-TRACK-1001",
      p_metadata: { source: "omnipack_webhook" },
    }));
  });

  it("returns readBack false when readBack does not match fulfillment_order_id", async () => {
    const client = fakeClient({
      trackingReadBack: {
        id: "ext-2",
        order_id: "order-1",
        fulfillment_order_id: null,
        provider_kind: PROVIDER,
        provider_tracking_id: "TRK-UNATTRIBUTED",
        active: true,
      },
      rpcResult: { replayed: false },
    });
    const port = createSupabaseOmnipackWebhookPort(client as unknown as OmnipackWebhookSupabaseClient);

    await expect(port.recordTrackingReference({
      idempotencyKey: "tracking-key-2",
      orderId: "order-1",
      fulfillmentOrderId: "ful-1",
      trackingNumber: "TRK-UNATTRIBUTED",
      trackingUrl: null,
      carrierKind: null,
      service: null,
      status: "in_transit",
      rawEvent: {},
    })).resolves.toEqual({ replayed: false, readBack: false });
  });

  it("fails closed before upsert when an existing tracking ref belongs to another order or parcel", async () => {
    const crossOrderClient = fakeClient({
      trackingExisting: {
        id: "ext-other-order",
        order_id: "order-other",
        fulfillment_order_id: "ful-other",
        provider_kind: PROVIDER,
        provider_tracking_id: "TRK-COLLIDE",
        active: true,
      },
    });
    const crossOrderPort = createSupabaseOmnipackWebhookPort(
      crossOrderClient as unknown as OmnipackWebhookSupabaseClient,
    );

    const orderConflict = await crossOrderPort.recordTrackingReference({
      idempotencyKey: "k-1",
      orderId: "order-1",
      fulfillmentOrderId: "ful-1",
      trackingNumber: "TRK-COLLIDE",
      trackingUrl: null,
      carrierKind: null,
      service: null,
      status: "in_transit",
      rawEvent: {},
    }).catch((caught) => caught);

    expect(orderConflict).toBeInstanceOf(OmnipackFulfillmentStateConflict);
    expect((orderConflict as OmnipackFulfillmentStateConflict).reason).toBe(
      "tracking_reference_owned_by_another_order",
    );
    expect(crossOrderClient.calls.some((call) => call.op === "upsert")).toBe(false);
    expect(crossOrderClient.rpc).not.toHaveBeenCalled();

    const crossParcelClient = fakeClient({
      trackingExisting: {
        id: "ext-other-parcel",
        order_id: "order-1",
        fulfillment_order_id: "ful-original",
        provider_kind: PROVIDER,
        provider_tracking_id: "TRK-COLLIDE-PARCEL",
        active: true,
      },
    });
    const crossParcelPort = createSupabaseOmnipackWebhookPort(
      crossParcelClient as unknown as OmnipackWebhookSupabaseClient,
    );

    const parcelConflict = await crossParcelPort.recordTrackingReference({
      idempotencyKey: "k-2",
      orderId: "order-1",
      fulfillmentOrderId: "ful-replacement",
      trackingNumber: "TRK-COLLIDE-PARCEL",
      trackingUrl: null,
      carrierKind: null,
      service: null,
      status: "in_transit",
      rawEvent: {},
    }).catch((caught) => caught);

    expect(parcelConflict).toBeInstanceOf(OmnipackFulfillmentStateConflict);
    expect((parcelConflict as OmnipackFulfillmentStateConflict).reason).toBe(
      "tracking_reference_owned_by_another_parcel",
    );
    expect(crossParcelClient.calls.some((call) => call.op === "upsert")).toBe(false);
    expect(crossParcelClient.rpc).not.toHaveBeenCalled();
  });

  it("cleans up ONLY a newly inserted tracking ref when the tracking-event RPC refuses", async () => {
    const newRefClient = fakeClient({
      trackingExisting: null,
      rpcError: { code: "22023", message: "commerce_fulfillment_tracking_before_handoff_forbidden" },
    });
    const newRefPort = createSupabaseOmnipackWebhookPort(
      newRefClient as unknown as OmnipackWebhookSupabaseClient,
    );

    await expect(newRefPort.recordTrackingReference({
      idempotencyKey: "k-new",
      orderId: "order-1",
      fulfillmentOrderId: "ful-1",
      trackingNumber: "TRK-NEW",
      trackingUrl: null,
      carrierKind: null,
      service: null,
      status: "in_transit",
      rawEvent: {},
    })).rejects.toThrow("omnipack_webhook_tracking_event_write_failed:22023");

    expect(newRefClient.calls).toContainEqual(expect.objectContaining({
      table: "shipment_external_refs",
      op: "delete",
      filters: expect.objectContaining({
        provider_kind: PROVIDER,
        provider_tracking_id: "TRK-NEW",
        order_id: "order-1",
        fulfillment_order_id: "ful-1",
      }),
    }));

    const preExistingClient = fakeClient({
      trackingExisting: {
        id: "ext-existing",
        order_id: "order-1",
        fulfillment_order_id: "ful-1",
        provider_kind: PROVIDER,
        provider_tracking_id: "TRK-EXISTING",
        active: true,
      },
      rpcError: { code: "22023", message: "commerce_fulfillment_tracking_after_delivered_forbidden" },
    });
    const preExistingPort = createSupabaseOmnipackWebhookPort(
      preExistingClient as unknown as OmnipackWebhookSupabaseClient,
    );

    await expect(preExistingPort.recordTrackingReference({
      idempotencyKey: "k-existing",
      orderId: "order-1",
      fulfillmentOrderId: "ful-1",
      trackingNumber: "TRK-EXISTING",
      trackingUrl: null,
      carrierKind: null,
      service: null,
      status: "in_transit",
      rawEvent: {},
    })).rejects.toThrow(OmnipackFulfillmentStateConflict);

    expect(preExistingClient.calls.some((call) => call.op === "delete")).toBe(false);
    expect(preExistingClient.calls.some((call) => call.op === "update")).toBe(false);
  });

  it("falls back to soft deactivation when delete is denied with 42501 or throws, and rolls back reactivated inactive refs", async () => {
    const deniedClient = fakeClient({
      trackingExisting: null,
      deleteError: { code: "42501", message: "permission denied for table shipment_external_refs" },
      rpcError: { code: "22023", message: "commerce_fulfillment_tracking_before_handoff_forbidden" },
    });
    const deniedPort = createSupabaseOmnipackWebhookPort(
      deniedClient as unknown as OmnipackWebhookSupabaseClient,
    );

    await expect(deniedPort.recordTrackingReference({
      idempotencyKey: "k-denied",
      orderId: "order-1",
      fulfillmentOrderId: "ful-1",
      trackingNumber: "TRK-DENIED",
      trackingUrl: null,
      carrierKind: null,
      service: null,
      status: "in_transit",
      rawEvent: {},
    })).rejects.toThrow("omnipack_webhook_tracking_event_write_failed:22023");

    expect(deniedClient.calls).toContainEqual(expect.objectContaining({
      table: "shipment_external_refs",
      op: "update",
      values: { active: false },
      filters: expect.objectContaining({
        provider_kind: PROVIDER,
        provider_tracking_id: "TRK-DENIED",
        order_id: "order-1",
        fulfillment_order_id: "ful-1",
      }),
    }));

    const throwingClient = fakeClient({
      trackingExisting: null,
      deleteThrows: true,
      rpcError: { code: "22023", message: "commerce_fulfillment_tracking_after_delivered_forbidden" },
    });
    const throwingPort = createSupabaseOmnipackWebhookPort(
      throwingClient as unknown as OmnipackWebhookSupabaseClient,
    );

    await expect(throwingPort.recordTrackingReference({
      idempotencyKey: "k-throw",
      orderId: "order-1",
      fulfillmentOrderId: "ful-1",
      trackingNumber: "TRK-THROW",
      trackingUrl: null,
      carrierKind: null,
      service: null,
      status: "in_transit",
      rawEvent: {},
    })).rejects.toThrow(OmnipackFulfillmentStateConflict);

    expect(throwingClient.calls).toContainEqual(expect.objectContaining({
      table: "shipment_external_refs",
      op: "update",
      values: { active: false },
      filters: expect.objectContaining({
        provider_kind: PROVIDER,
        provider_tracking_id: "TRK-THROW",
        order_id: "order-1",
        fulfillment_order_id: "ful-1",
      }),
    }));

    const inactiveRetryClient = fakeClient({
      trackingExisting: {
        id: "ext-inactive",
        order_id: "order-1",
        fulfillment_order_id: "ful-1",
        provider_kind: PROVIDER,
        provider_tracking_id: "TRK-INACTIVE",
        active: false,
      },
      rpcError: { code: "22023", message: "commerce_fulfillment_tracking_before_handoff_forbidden" },
    });
    const inactiveRetryPort = createSupabaseOmnipackWebhookPort(
      inactiveRetryClient as unknown as OmnipackWebhookSupabaseClient,
    );

    await expect(inactiveRetryPort.recordTrackingReference({
      idempotencyKey: "k-inactive",
      orderId: "order-1",
      fulfillmentOrderId: "ful-1",
      trackingNumber: "TRK-INACTIVE",
      trackingUrl: null,
      carrierKind: null,
      service: null,
      status: "in_transit",
      rawEvent: {},
    })).rejects.toThrow("omnipack_webhook_tracking_event_write_failed:22023");

    expect(inactiveRetryClient.calls.some((call) => call.op === "delete")).toBe(false);
    expect(inactiveRetryClient.calls).toContainEqual(expect.objectContaining({
      table: "shipment_external_refs",
      op: "update",
      values: { active: false },
      filters: expect.objectContaining({
        provider_kind: PROVIDER,
        provider_tracking_id: "TRK-INACTIVE",
        order_id: "order-1",
        fulfillment_order_id: "ful-1",
      }),
    }));
  });

  it("queries active tracking witnesses scoped to the parcel", async () => {
    const client = fakeClient({
      trackingWitnessRows: [
        {
          provider_tracking_id: "TRK-WITNESS-1",
          tracking_url: "https://inpost.example/track/TRK-WITNESS-1",
          carrier_kind: "inpost",
          service: "INPOST_PACZKOMAT",
        },
        {
          provider_tracking_id: "TRK-WITNESS-1",
          tracking_url: "https://inpost.example/track/TRK-WITNESS-1",
          carrier_kind: "inpost",
          service: "INPOST_PACZKOMAT",
        },
      ],
    });
    const port = createSupabaseOmnipackWebhookPort(client as unknown as OmnipackWebhookSupabaseClient);

    await expect(port.findActiveTrackingWitness!({
      orderId: "order-1",
      fulfillmentOrderId: "ful-1",
    })).resolves.toEqual([{
      trackingNumber: "TRK-WITNESS-1",
      trackingUrl: "https://inpost.example/track/TRK-WITNESS-1",
      carrierKind: "inpost",
      service: "INPOST_PACZKOMAT",
    }]);

    expect(client.calls).toContainEqual(expect.objectContaining({
      table: "shipment_external_refs",
      op: "select",
      filters: {
        provider_kind: PROVIDER,
        order_id: "order-1",
        fulfillment_order_id: "ful-1",
        active: true,
      },
    }));
  });

  it("marks provider stock consumed through the finished-picking RPC without tracking writes", async () => {
    const client = fakeClient({ rpcResult: { status: "packed", replayed: false } });
    const port = createSupabaseOmnipackWebhookPort(client as unknown as OmnipackWebhookSupabaseClient);

    await expect(port.markProviderStockConsumed({
      idempotencyKey: "picked-key",
      fulfillmentOrderId: "ful-1",
    })).resolves.toEqual({ status: "packed", replayed: false });

    expect(client.rpc).toHaveBeenCalledWith("commerce_fulfillment_mark_provider_stock_consumed", expect.objectContaining({
      p_idempotency_key: "picked-key",
      p_fulfillment_order_id: "ful-1",
      p_metadata: { source: "omnipack_webhook", providerEvent: "finished_picking" },
    }));
    expect(client.calls.some((call) => call.table === "shipment_external_refs")).toBe(false);
  });

  it("classifies PostgreSQL 55P03 lock timeout across webhook RPCs as retryable lock-timeout errors", async () => {
    const handoffClient = fakeClient({
      rpcError: { code: "55P03", message: "canceling statement due to lock timeout" },
    });
    const handoffPort = createSupabaseOmnipackWebhookPort(handoffClient as unknown as OmnipackWebhookSupabaseClient);
    await expect(handoffPort.markHandedOver({
      idempotencyKey: "handoff-55p03",
      fulfillmentOrderId: "ful-1",
      suppressDispatched: false,
    })).rejects.toMatchObject({
      name: "OmnipackFulfillmentLockTimeoutError",
      code: "55P03",
      retryable: true,
      operation: "omnipack_webhook_handoff_write_failed",
      reason: "lock_timeout",
    });

    const stockClient = fakeClient({
      rpcError: { code: "55P03", message: "lock_not_available" },
    });
    const stockPort = createSupabaseOmnipackWebhookPort(stockClient as unknown as OmnipackWebhookSupabaseClient);
    await expect(stockPort.markProviderStockConsumed({
      idempotencyKey: "stock-55p03",
      fulfillmentOrderId: "ful-1",
    })).rejects.toMatchObject({
      name: "OmnipackFulfillmentLockTimeoutError",
      code: "55P03",
      retryable: true,
      operation: "omnipack_webhook_provider_stock_consumed_write_failed",
      reason: "lock_not_available",
    });

    const trackingClient = fakeClient({
      trackingExisting: null,
      rpcError: { code: "55P03", message: "canceling statement due to lock timeout" },
    });
    const trackingPort = createSupabaseOmnipackWebhookPort(trackingClient as unknown as OmnipackWebhookSupabaseClient);
    const trackingErr = await trackingPort.recordTrackingReference({
      idempotencyKey: "trk-55p03",
      orderId: "order-1",
      fulfillmentOrderId: "ful-1",
      trackingNumber: "TRK-55P03",
      trackingUrl: null,
      carrierKind: null,
      service: null,
      status: "in_transit",
      rawEvent: {},
    }).catch((caught) => caught);
    expect(trackingErr).toBeInstanceOf(OmnipackFulfillmentLockTimeoutError);
    expect(trackingErr).not.toBeInstanceOf(OmnipackFulfillmentStateConflict);
    expect(trackingErr).toMatchObject({
      code: "55P03",
      retryable: true,
      operation: "omnipack_webhook_tracking_event_write_failed",
      reason: "lock_timeout",
    });
    expect(trackingClient.calls).toContainEqual(expect.objectContaining({
      table: "shipment_external_refs",
      op: "delete",
      filters: expect.objectContaining({ provider_tracking_id: "TRK-55P03" }),
    }));

    const precedenceClient = fakeClient({
      rpcError: { code: "55P03", message: "tracking_after_delivered_forbidden" },
    });
    const precedencePort = createSupabaseOmnipackWebhookPort(precedenceClient as unknown as OmnipackWebhookSupabaseClient);
    await expect(precedencePort.markHandedOver({
      idempotencyKey: "handoff-55p03-precedence",
      fulfillmentOrderId: "ful-1",
      suppressDispatched: false,
    })).rejects.toBeInstanceOf(OmnipackFulfillmentLockTimeoutError);

    const ackClient = fakeClient({ rpcError: { code: "55P03", message: "lock_not_available" } });
    const ackPort = createSupabaseOmnipackWebhookPort(ackClient as unknown as OmnipackWebhookSupabaseClient);
    await expect(ackPort.acknowledgeDispatchAcceptance!({
      dispatchRefId: "ref-1",
      providerOrderId: "p-1",
      providerAttemptIdempotencyKey: "attempt-key-1",
      labelIdempotencyKey: "label-key-1",
      sanitizedProviderProof: {},
    })).rejects.toMatchObject({
      name: "OmnipackFulfillmentLockTimeoutError",
      code: "55P03",
      operation: "omnipack_webhook_dispatch_acknowledgement_failed",
    });

    const lookupClient = fakeClient({ dispatchRefError: { code: "55P03", message: "lock_not_available" } });
    const lookupPort = createSupabaseOmnipackWebhookPort(lookupClient as unknown as OmnipackWebhookSupabaseClient);
    await expect(lookupPort.findDispatchRef({
      provider: PROVIDER,
      event: "order.shipped",
      providerOrderId: "provider-order-1",
      orderNumber: null,
      fulfilmentNumber: null,
      occurredAt: null,
      trackingNumbers: [],
      shippingMethods: [],
    })).rejects.toMatchObject({
      name: "OmnipackFulfillmentLockTimeoutError",
      code: "55P03",
      operation: "omnipack_webhook_dispatch_ref_read_failed",
    });
  });

  it("maps correlation and 23505 conflicts deterministically without losing diagnostic context", async () => {
    const mismatchClient = fakeClient({
      dispatchRef: {
        id: "ref-1",
        fulfillment_order_id: "ful-1",
        order_id: "order-1",
        provider_order_id: "provider-order-1",
        commerce_fulfillment_orders: { sequence_no: 0 },
        commerce_orders: { order_number: "ORD-ACTUAL" },
      },
    });
    const mismatchPort = createSupabaseOmnipackWebhookPort(mismatchClient as unknown as OmnipackWebhookSupabaseClient);
    const dispatchConflict = await mismatchPort.findDispatchRef({
      provider: PROVIDER,
      event: "order.shipped",
      providerOrderId: "provider-order-1",
      orderNumber: "ORD-DIFFERENT",
      fulfilmentNumber: null,
      occurredAt: null,
      trackingNumbers: [],
      shippingMethods: [],
    }).catch((caught) => caught);
    expect(dispatchConflict).toBeInstanceOf(OmnipackFulfillmentStateConflict);
    expect((dispatchConflict as OmnipackFulfillmentStateConflict).reason).toBe(
      "omnipack_webhook_dispatch_ref_correlation_conflict",
    );

    const rpcConflictClient = fakeClient({
      rpcError: { code: "23505", message: "commerce_fulfillment_correlation_conflict" },
    });
    const rpcConflictPort = createSupabaseOmnipackWebhookPort(rpcConflictClient as unknown as OmnipackWebhookSupabaseClient);
    const handoffConflict = await rpcConflictPort.markHandedOver({
      idempotencyKey: "handoff-corr",
      fulfillmentOrderId: "ful-1",
      suppressDispatched: false,
    }).catch((caught) => caught);
    expect(handoffConflict).toBeInstanceOf(OmnipackFulfillmentStateConflict);
    expect(handoffConflict).toMatchObject({
      reason: "commerce_fulfillment_correlation_conflict",
      code: "23505",
    });

    const idempotencyConflictClient = fakeClient({
      trackingExisting: {
        id: "ext-1",
        order_id: "order-1",
        fulfillment_order_id: "ful-1",
        provider_kind: PROVIDER,
        provider_tracking_id: "TRK-1",
        active: true,
      },
      rpcError: { code: "23505", message: "commerce_fulfillment_tracking_idempotency_conflict" },
    });
    const idempotencyConflictPort = createSupabaseOmnipackWebhookPort(
      idempotencyConflictClient as unknown as OmnipackWebhookSupabaseClient,
    );
    await expect(idempotencyConflictPort.recordTrackingReference({
      idempotencyKey: "trk-idem",
      orderId: "order-1",
      fulfillmentOrderId: "ful-1",
      trackingNumber: "TRK-1",
      trackingUrl: null,
      carrierKind: null,
      service: null,
      status: "in_transit",
      rawEvent: {},
    })).rejects.toMatchObject({
      name: "OmnipackFulfillmentStateConflict",
      reason: "commerce_fulfillment_tracking_idempotency_conflict",
      code: "23505",
    });

    const bareUniqueClient = fakeClient({
      rpcError: { code: "23505", message: "duplicate key value violates unique constraint" },
    });
    const bareUniquePort = createSupabaseOmnipackWebhookPort(bareUniqueClient as unknown as OmnipackWebhookSupabaseClient);
    await expect(bareUniquePort.markProviderStockConsumed({
      idempotencyKey: "stock-23505",
      fulfillmentOrderId: "ful-1",
    })).rejects.toMatchObject({
      name: "OmnipackFulfillmentStateConflict",
      reason: "omnipack_webhook_provider_stock_consumed_write_failed_conflict:23505",
      code: "23505",
    });
  });
});

function fakeClient(options: {
  inboundExisting?: Record<string, unknown> | null;
  orderRow?: Record<string, unknown> | null;
  dispatchRef?: Record<string, unknown> | null;
  dispatchRefs?: Array<Record<string, unknown>>;
  dispatchRefError?: { code?: string; message?: string } | null;
  trackingExisting?: Record<string, unknown> | null;
  trackingReadBack?: Record<string, unknown> | null;
  trackingWitnessRows?: Array<Record<string, unknown>>;
  deleteError?: { code?: string; message?: string } | null;
  deleteThrows?: boolean;
  rpcResult?: Record<string, unknown>;
  rpcError?: { code?: string; message?: string } | null;
} = {}) {
  const calls: Array<{
    table: string;
    op: string;
    values?: Record<string, unknown>;
    filters?: Record<string, unknown>;
  }> = [];
  let upsertedRef: Record<string, unknown> | null = null;
  const client = {
    calls,
    from(table: string) {
      const state = {
        table,
        op: "select",
        values: undefined as Record<string, unknown> | undefined,
        filters: {} as Record<string, unknown>,
      };
      const builder = {
        select: vi.fn(() => builder),
        eq: vi.fn((column: string, value: unknown) => {
          state.filters[column] = value;
          return builder;
        }),
        order: vi.fn(() => builder),
        limit: vi.fn(() => {
          if (table === "omnipack_dispatch_refs") {
            throw new Error("dispatch_ref_scan_forbidden");
          }
          calls.push({ table, op: state.op, values: state.values, filters: state.filters });
          return Promise.resolve(result([]));
        }),
        insert: vi.fn((values: Record<string, unknown>) => {
          state.op = "insert";
          state.values = values;
          return builder;
        }),
        upsert: vi.fn((values: Record<string, unknown>) => {
          state.op = "upsert";
          state.values = values;
          if (table === "shipment_external_refs") {
            upsertedRef = { id: "ext-upserted", ...values };
          }
          return builder;
        }),
        update: vi.fn((values: Record<string, unknown>) => {
          state.op = "update";
          state.values = values;
          return builder;
        }),
        delete: vi.fn(() => {
          state.op = "delete";
          return builder;
        }),
        maybeSingle: vi.fn(() => {
          calls.push({ table, op: state.op, values: state.values, filters: state.filters });
          if (table === "inbound_provider_events" && state.op === "select") {
            return Promise.resolve(result(options.inboundExisting ?? null));
          }
          if (table === "inbound_provider_events" && state.op === "insert") {
            return Promise.resolve(result({ id: "evt-inserted" }));
          }
          if (table === "commerce_orders" && state.op === "select") {
            return Promise.resolve(result(options.orderRow ?? null));
          }
          if (table === "omnipack_dispatch_refs") {
            return Promise.resolve({ data: options.dispatchRef ?? null, error: options.dispatchRefError ?? null });
          }
          if (table === "shipment_external_refs" && state.op === "select") {
            if (upsertedRef) {
              return Promise.resolve(result(options.trackingReadBack ?? upsertedRef));
            }
            return Promise.resolve(result(options.trackingExisting ?? null));
          }
          if (table === "shipment_external_refs" && state.op === "upsert") {
            return Promise.resolve(result(options.trackingReadBack ?? upsertedRef));
          }
          return Promise.resolve(result({ id: "evt-updated" }));
        }),
        then(resolve: (value: unknown) => void, reject?: (reason?: unknown) => void) {
          calls.push({ table, op: state.op, values: state.values, filters: state.filters });
          if (table === "shipment_external_refs" && state.op === "delete") {
            if (options.deleteThrows) {
              reject?.(new Error("delete_transport_error"));
              return;
            }
            if (options.deleteError) {
              resolve({ data: null, error: options.deleteError });
              return;
            }
          }
          if (table === "omnipack_dispatch_refs" && state.op === "select") {
            const rows = options.dispatchRefs ?? (options.dispatchRef ? [options.dispatchRef] : []);
            resolve(result(rows));
            return;
          }
          if (table === "shipment_external_refs" && state.op === "select") {
            resolve(result(options.trackingWitnessRows ?? []));
            return;
          }
          resolve(result(null));
        },
      };
      return builder;
    },
    rpc: vi.fn(async () => ({
      data: options.rpcError ? null : (options.rpcResult ?? { statusEvidenceId: "status-1", replayed: false }),
      error: options.rpcError ?? null,
    })),
  };
  return client;
}

function result(data: unknown) {
  return { data, error: null };
}
