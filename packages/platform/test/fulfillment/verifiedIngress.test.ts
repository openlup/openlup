import { expect, it, vi } from "vitest";
import { verifyAndNormalizeFulfillmentObservation as run } from "../../src/fulfillment/index.js";
import { at, ingressFixture, observation } from "./fixtures.js";

it("drops and counts distinct refused tracking numbers before ingress persistence and tracking effects", async () => {
  const value = observation();
  value.trackingRefs = ["invalid number", "invalid/number"].map(trackingNumber => ({
    trackingNumber, carrierRef: null, serviceRef: null, publicUrl: null,
  }));
  const f = ingressFixture(value);
  const recordTrackingReference = vi.spyOn(f.input.lifecycle.effects, "recordTrackingReference");
  for (let attempt = 0; attempt < 2; attempt++) {
    expect(await run(f.input)).toMatchObject({ kind: "processed", trackingRefs: 0,
      observation: { trackingRefs: [], diagnostics: { redactedFieldCount: 2 } } });
  }
  expect(f.inbound.get(value.eventKey)).toMatchObject({ trackingRefs: [], diagnostics: { redactedFieldCount: 2 } });
  expect(recordTrackingReference).not.toHaveBeenCalled();
});

it("authenticates before parse, keeps first receipt on redelivery and settles processing idempotently (G7/G17)", async () => {
  const f = ingressFixture();
  expect(await run({ ...f.input, enabled: false })).toMatchObject({ kind: "refused", refusal: { reason: "disabled" } });
  expect(f.trace).toEqual([]);
  expect(await run({ ...f.input, verification: { ...f.input.verification, headers: {} } })).toMatchObject({ kind: "refused", refusal: { reason: "untrusted" } });
  expect(f.trace).toEqual(["auth"]); f.trace.length = 0;
  expect(await run(f.input)).toMatchObject({ kind: "processed", replayed: false, trackingRefs: 1 });
  expect(f.trace).toEqual(["auth", "parse", "ingest", "find", "ack", "status", "stock", "handoff:false", "tracking", "invoice", "processed"]);
  const effects = [...f.durableEffects];
  f.setObservation({ ...observation(), firstReceivedAt: "2026-10-21T13:00:00.000Z" });
  expect(await run(f.input)).toMatchObject({ replayed: true, trackingRefs: 0 });
  expect(f.inbound.get(observation().eventKey)!.firstReceivedAt).toBe(at);
  expect(f.durableEffects).toEqual(effects);
  await f.input.localPersistence.markProcessed(observation().eventKey, { status: "processed" });
  await f.input.localPersistence.markProcessed(observation().eventKey, { status: "processed" });
  expect(f.processed.size).toBe(1);
  const laterA = observation("in_transit", "2026-10-21T14:00:00Z"), b = observation("delivered", "2026-10-21T13:00:00Z");
  expect(new Set([observation().eventKey, b.eventKey, laterA.eventKey]).size).toBe(3);
  expect(observation("in_transit", null).fact.occurredAt).toBeNull();
  expect(observation("in_transit", null).eventKey).toBe(observation("in_transit", null).eventKey);
});

it("retains contention, failed annotation, recovery receipt and superseding handover boundaries (F3)", async () => {
  const f = ingressFixture(observation("packed")); f.failStock(true); f.failAnnotation(true);
  await expect(run(f.input)).rejects.toBe(f.stockBusy);
  expect(f.trace).toContain("annotate"); expect(f.processed.size).toBe(0);
  expect(f.durableEffects).not.toContain("handoff");
  f.failAnnotation(false);
  await expect(run(f.input)).rejects.toBe(f.stockBusy);
  expect(f.inbound.get(observation("packed").eventKey)?.diagnostics?.annotation).toBe("recorded");
  expect(f.processed.size).toBe(0);
  f.failStock(false);
  const recovered = observation("packed"); recovered.diagnostics = { recoveredPickedReceipt: { receiptRef: "receipt-a", closed: true } };
  f.setObservation(recovered);
  const result = await run(f.input);
  expect(result.kind !== "refused" && result.observation.diagnostics?.recoveredPickedReceipt).toEqual({ receiptRef: "receipt-a", closed: true });
  expect(f.durableEffects.filter(x => x === "stock")).toHaveLength(1);
  const terminal = ingressFixture(observation("delivered"));
  terminal.input.lifecycle.effects.markHandedOver = async () => { throw new Error("superseded"); };
  terminal.input.lifecycle.classifyFailure = () => "state_conflict";
  expect(await run(terminal.input)).toMatchObject({ kind: "superseded" });
  expect(terminal.trace).not.toContain("tracking"); expect(terminal.processed.size).toBe(1);

  const nonHandover = ingressFixture(observation("packed"));
  nonHandover.input.lifecycle.effects.markProviderStockConsumed = async () => { throw Object.assign(new Error("superseded"), { reason: "already_cancelled" }); };
  nonHandover.input.lifecycle.classifyFailure = () => "state_conflict";
  expect(await run(nonHandover.input)).toMatchObject({ kind: "superseded", supersededCause: "already_cancelled" });
  expect(nonHandover.trace).not.toContain("handoff:false");
  expect(nonHandover.trace).not.toContain("tracking");
  expect(nonHandover.processed.size).toBe(1);
});


it("retries missing external references before acceptance and effects; either reference permits processing", async () => {
  for (const [observedRef, dispatchRef] of [[null, null], ["  ", "\t"], ["observed-a", null], [null, " dispatch-a "]] as const) {
    const value = observation(); value.correlation.externalRef = observedRef;
    const f = ingressFixture(value);
    f.input.lifecycle.findDispatchRef = async () => {
      f.trace.push("find");
      return { orderRef: "order-a", fulfillmentRef: "fulfillment-a", dispatchRef: "dispatch-created", externalRef: dispatchRef };
    };
    if (!(observedRef?.trim() || dispatchRef?.trim())) {
      await expect(run(f.input)).rejects.toThrow(TypeError);
      await expect(run(f.input)).rejects.toThrow("fulfillment_dispatch_acceptance_external_ref_missing");
      expect(f.trace).toEqual(["auth", "parse", "ingest", "find", "auth", "parse", "ingest", "find"]);
      expect(f.durableEffects).toEqual([]);
      expect(f.processed.size).toBe(0);
      expect(f.inbound.size).toBe(1); // Receipt remains available for provider retry.
    } else {
      expect(await run(f.input)).toMatchObject({ kind: "processed" });
      expect(f.trace).toContain("ack"); expect(f.trace).toContain("status");
      expect(f.processed.size).toBe(1);
    }
  }
});

it("uses the first verified delivery envelope before accounting and finalization without counting tracking", async () => {
  const value = observation("delivered");
  value.trackingRefs = [];
  const f = ingressFixture(value);
  const persist = f.input.localPersistence.recordObservation;
  f.input.localPersistence.recordObservation = async input => {
    const result = await persist(input);
    return { ...result, observation: f.inbound.get(input.eventKey)! };
  };
  const recordDelivery = vi.fn(async () => { f.trace.push("delivery"); return { readBack: true }; });
  f.input.lifecycle.recordDeliveryWithoutTracking = recordDelivery;

  expect(await run(f.input)).toMatchObject({ kind: "processed", deliveryReadBack: true, trackingRefs: 0, trackingReadBacks: 0 });
  expect(f.trace).toEqual(["auth", "parse", "ingest", "find", "ack", "status", "stock", "handoff:true", "delivery", "invoice", "processed"]);
  const laterReceipt = new Date(Date.parse(at) + 3_600_000).toISOString();
  f.setObservation({ ...observation("delivered"), firstReceivedAt: laterReceipt });
  expect(await run(f.input)).toMatchObject({ kind: "processed", replayed: true, deliveryReadBack: true, trackingRefs: 0 });
  expect(recordDelivery).toHaveBeenNthCalledWith(2, expect.objectContaining({ fulfillmentRef: "fulfillment-a" }),
    expect.objectContaining({ firstReceivedAt: at, trackingRefs: [] }));
  expect(f.durableEffects.filter(effect => effect === "invoice")).toHaveLength(1);
});

it("leaves a failed delivery commit unfinished and permits accounting when proof is unavailable", async () => {
  const value = observation("delivered");
  value.trackingRefs = [];
  const f = ingressFixture(value);
  const persist = f.input.localPersistence.recordObservation;
  f.input.localPersistence.recordObservation = async input => ({ ...await persist(input), observation: f.inbound.get(input.eventKey)! });
  const recordDelivery = vi.fn<NonNullable<typeof f.input.lifecycle.recordDeliveryWithoutTracking>>()
    .mockRejectedValueOnce(new Error("delivery_store_unavailable")).mockResolvedValueOnce({ readBack: false });
  f.input.lifecycle.recordDeliveryWithoutTracking = recordDelivery;

  await expect(run(f.input)).rejects.toThrow("delivery_store_unavailable");
  expect(f.processed.size).toBe(0);
  expect(f.trace).not.toContain("invoice");
  const result = await run(f.input);
  expect(result).toMatchObject({ kind: "processed", replayed: true, trackingRefs: 0, trackingReadBacks: 0 });
  expect(result).not.toHaveProperty("deliveryReadBack");
  expect(recordDelivery).toHaveBeenCalledTimes(2);
  expect(f.trace.slice(-2)).toEqual(["invoice", "processed"]);
});

it("keeps replay evidence-only when the host cannot return the first envelope", async () => {
  const value = observation("delivered");
  value.trackingRefs = [];
  const f = ingressFixture(value);
  const persist = f.input.localPersistence.recordObservation;
  f.input.localPersistence.recordObservation = async input => ({ ...await persist(input), replayed: true });
  const recordDelivery = vi.fn(async () => ({ readBack: true }));
  f.input.lifecycle.recordDeliveryWithoutTracking = recordDelivery;

  const result = await run(f.input);
  expect(result).toMatchObject({ kind: "processed", replayed: true, trackingRefs: 0 });
  expect(result).not.toHaveProperty("deliveryReadBack");
  expect(recordDelivery).not.toHaveBeenCalled();
});

it.each(["present", "redacted", "rejected", "polling"] as const)("does not apply the optional delivery effect with %s tracking evidence", async kind => {
  const value = observation("delivered");
  if (kind === "redacted") value.trackingRefs = [{ ...value.trackingRefs[0]!, trackingNumber: "invalid/number" }];
  if (kind === "rejected" || kind === "polling") value.trackingRefs = [];
  if (kind === "rejected") value.diagnostics = { admission: { rejectedTrackingRefs: 1, rejectedTrackingUrls: 0 } };
  if (kind === "polling") value.fact = { ...value.fact, provenance: { source: "provider_reconciliation", authority: "provider_asserted" } };
  const f = ingressFixture(value);
  const recordDelivery = vi.fn(async () => ({ readBack: true }));
  f.input.lifecycle.recordDeliveryWithoutTracking = recordDelivery;

  expect(await run(f.input)).toMatchObject({ kind: "processed", trackingRefs: kind === "present" ? 1 : 0 });
  expect(recordDelivery).not.toHaveBeenCalled();
});
