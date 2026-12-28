import { describe, expect, it, vi } from "vitest";
import { NativeRenewalCadenceError } from "../../src/subscriptions/nativeRenewalCadence.js";
import { createPostgresRenewalStore } from "../../src/subscriptions/postgresRenewalStore.js";
import { withNativeDeliveryAlignmentRenewalAdmission } from "../../src/subscriptions/postgresDeliveryAlignmentStore.js";
import { createNativeRetryDriver } from "../../src/subscriptions/nativeRetryDriver.js";
import { createNativeRenewalCodec } from "../../src/subscriptions/nativeRenewalCodec.js";
import { graduateNativeRenewal, nativeRenewalPrice, nativeRenewalTermsSchema } from "../../src/subscriptions/nativeRenewalTerms.js";
import { resolveThresholdShipping, summarizeThresholdShipping } from "../../src/shipping/thresholdPolicy.js";
import { mapInvoiceClaimToProviderSnapshot } from "../../src/invoicing/snapshot.js";
import type { RenewalRetainedTerms, RenewalTaxPostingSnapshot } from "../../src/subscriptions/contracts/renewal.js";

const at = "2026-01-01T00:00:00.123456Z";
const sub = "abcdef01-2345-4678-9abc-def012345678", client = "abcdef02-2345-4678-9abc-def012345678";
const shipping = { version: "shipping-threshold.v1", currency: "XXX", flatMinor: 640, freeThresholdMinor: 7300 } as const;
const line = (unitAmountMinor: number) => ({ lineOrdinal: 1, sku: "SYNTHETIC-REFILL", quantity: 1, unitAmountMinor });
function terms(discount = 1800): RenewalRetainedTerms {
  return { version: "native.renewal-terms.v1", shippingTerms: shipping, minimumPayableMinor: 55, normalCadenceDays: [10, 20, 30],
    starterPack: { schemaVersion: "1", basisTemplateVersion: 1, starterIntervalDays: 7,
      delivery2: { discountBps: 2500, discountMinor: discount, basisSubtotalMinor: 9000 },
      graduation: { cadenceDays: 20, lines: [{ sku: "SYNTHETIC-REFILL", qty: 2, sortOrder: 0, isAddon: false,
        quoteLine: { unitPriceGross: { amountMinor: 6000 }, lineSubtotalGross: { amountMinor: 12000 } } }] } } };
}
function row(retained?: RenewalRetainedTerms, subtotal = 9000) {
  return { subscription_id: sub, client_id: client, cadence_days: 7, template_version: 1, scheduled_at: at,
    currency_code: "XXX", stock_source_key: "synthetic-stock", settlement_channel_key: "sandbox", authorization_ref: "synthetic-authorization",
    payer_account_ref: null, unattended_charge_authorized_at: at, next_cycle_number: 1, paid_cycle_count: 1,
    activation_cycle_id: "abcdef03-2345-4678-9abc-def012345678", activation_cycle_paid: true, delivery_admission: "allowed",
    purchase_facts: { templateId: "synthetic-template", shippingAmountMinor: 0, acquisitionRef: null,
      ...(retained ? { renewalTerms: retained } : {}) }, lines: [line(subtotal)] };
}

describe("retained renewal pricing characterization", () => {
  it("retains historical integer cadences, quantities and template versions", () => {
    const marker = nativeRenewalTermsSchema.shape.starterPack.unwrap();
    for (const schema of [nativeRenewalTermsSchema.shape.normalCadenceDays.unwrap().element,
      marker.shape.starterIntervalDays, marker.shape.graduation.shape.cadenceDays]) {
      for (const days of [1, 3660, 3661, 2_147_483_647]) expect(schema.parse(days)).toBe(days);
      for (const days of [0, 1.5, 2_147_483_648]) expect(schema.safeParse(days).success).toBe(false);
    }
    const retained = terms(); retained.starterPack!.basisTemplateVersion = 10_000;
    retained.linePricing = [{ sku: "BULK", quantity: 10_000, unitAmountMinor: 1, isAddon: false, quoteLine: {} }];
    expect(nativeRenewalTermsSchema.parse(retained)).toMatchObject({ linePricing: [{ quantity: 10_000 }], starterPack: { basisTemplateVersion: 10_000 } });
  });

  it("reads historical due/frozen cadences but refuses fresh execution with an actionable typed reason", () => {
    const codec = createNativeRenewalCodec(), schedule = { subscriptionId: sub, scheduledAt: at, scheduledInstant: Date.parse(at) };
    for (const days of [1, 3660, 3661, 2_147_483_647]) {
      const current = { ...row(), cadence_days: days };
      expect(codec.due(current).cadenceDays).toBe(days);
      const snapshot = codec.freeze(row(), schedule); snapshot.templateSnapshot.cadenceDays = days;
      snapshot.frozenFingerprint = codec.fingerprint(snapshot);
      expect(codec.decode(codec.encode(snapshot))).toEqual(snapshot);
      if (days <= 3660) expect(codec.freeze(current, schedule).templateSnapshot.cadenceDays).toBe(days);
      else {
        expect(() => codec.freeze(current, schedule)).toThrow(NativeRenewalCadenceError);
        expect(() => codec.freeze(current, schedule)).toThrow('choose a cadence from 1..3660');
      }
    }
    expect(() => codec.due({ ...row(), cadence_days: 0 })).toThrow();
  });
  it("reads a stored historical renewal operation before fresh snapshot admission", async () => {
    const codec = createNativeRenewalCodec(), schedule = { subscriptionId: sub, scheduledAt: at, scheduledInstant: Date.parse(at) };
    const snapshot = codec.freeze(row(), schedule); snapshot.templateSnapshot.cadenceDays = 3661;
    snapshot.frozenFingerprint = codec.fingerprint(snapshot);
    const wire = codec.encode(snapshot), queries: string[] = [];
    const store = createPostgresRenewalStore({query:async sql=>{queries.push(sql);return {rows:[{cycle_snapshot:wire}]};}},codec);
    expect(await store.buildCycleSnapshots(schedule)).toEqual(snapshot);
    expect(queries).toHaveLength(1); expect(queries[0]).toContain("SELECT cycle_snapshot");
  });
  it("admits an old frozen claim only when a durable operation exists, preserving SQL conflicts", async () => {
    const codec = createNativeRenewalCodec(), schedule = { subscriptionId: sub, scheduledAt: at, scheduledInstant: Date.parse(at) };
    const snapshot = codec.freeze(row(), schedule); snapshot.templateSnapshot.cadenceDays = 3661;
    snapshot.frozenFingerprint = codec.fingerprint(snapshot);
    const stored = {cycleSnapshot:codec.encode(snapshot)}, queries: string[] = [];
    let exists = false, conflict = false;
    const store = createPostgresRenewalStore({query:async sql=>{
      queries.push(sql);
      if(sql.includes('subscription_read_renewal'))return {rows:[{response:exists?stored:null}]};
      if(conflict)throw new Error('subscription_renewal_fingerprint_conflict');
      return {rows:[{response:stored}]};
    }},codec);
    const input = {snapshot,workerId:'synthetic-worker',now:at};
    await expect(store.claimDue(input)).rejects.toBeInstanceOf(NativeRenewalCadenceError);
    expect(queries).toHaveLength(1); exists=true;
    expect((await store.claimDue(input)).cycleSnapshot).toEqual(snapshot);
    expect(queries.at(-1)).toContain('subscription_claim_due_renewal');
    conflict=true;
    await expect(store.claimDue(input)).rejects.toThrow('subscription_renewal_fingerprint_conflict');
  });
  it("refuses fresh graduation above the execution limit before any writes", async () => {
    const retained = terms(); retained.normalCadenceDays = [3661]; retained.starterPack!.graduation.cadenceDays = 3661;
    const query = async () => { throw new Error("unexpected database work"); };
    await expect(graduateNativeRenewal({query}, { ...row(retained), paid_cycle_count: 2, next_cycle_number: 2 }))
      .rejects.toMatchObject({name:'NativeRenewalCadenceError',reason:'cadence_limit_exceeded',cadenceDays:3661,maximumCadenceDays:3660});
  });
  it.each([7299, 7300, 7301])("agrees with threshold shipping after discounts leave %i", product => {
    const current = row(terms(9000 - product));
    const price = nativeRenewalPrice(current, current.lines, 2);
    const fee = resolveThresholdShipping(shipping, product).grossMinor;
    expect(price).toMatchObject({ productSubtotalAmountMinor: 9000, discountAmountMinor: 9000 - product,
      shippingAmountMinor: fee, totalAmountMinor: product + fee, shippingTerms: shipping });
    const display = { productPayableMinor: product, totalMinor: price.totalAmountMinor, shippingGrossMinor: fee,
      shippingDiscountMinor: 0, terms: shipping };
    expect(summarizeThresholdShipping(display)).toMatchObject({ shippingIsFree: product >= 7300,
      remainingMinor: product < 7300 ? 7300 - product : 0 });
    expect(summarizeThresholdShipping({ ...display, stale: true }).remainingMinor).toBe(0);
    const invoice = mapInvoiceClaimToProviderSnapshot({ orderRef: "synthetic-renewal", issueDate: "2026-01-01", sellDate: "2026-01-01",
      currency: "XXX", seller: {}, buyerSnapshot: { name: "Synthetic buyer" }, documentKind: "receipt", governmentClearanceRequired: false,
      payment: {}, linesSnapshot: [{ name: "Refill", quantity: 1, unitGrossMinor: 9000, totalGrossMinor: 9000, vatRate: "0" }],
      totalGrossMinor: product + fee, totalNetMinor: product + fee,
      orderMoney: { subtotalCents: 9000, discountCents: 9000 - product, totalCents: product + fee } },
    { defaultBuyerLabel: "Buyer", defaultLineLabel: "Product", deliveryLabel: "Delivery", defaultTaxRate: "0" });
    expect(invoice.lines.reduce((sum, item) => sum + item.totalGrossMinor, 0)).toBe(price.totalAmountMinor);
    expect(invoice.chargedTotalGrossMinor).toBe(price.totalAmountMinor);
  });

  it("keeps frozen delivery-two money after a template bump or list-price change", () => {
    const retained = terms();
    retained.linePricing = [{ sku: "SYNTHETIC-REFILL", quantity: 1, unitAmountMinor: 9000, isAddon: false,
      quoteLine: { pricingComponents: [{ componentType: "base_unit", amountMinor: 12000 }] } }];
    const current = { ...row(retained), template_version: 3 };
    expect(nativeRenewalPrice(current, current.lines, 2)).toMatchObject({ discountAmountMinor: 1800, totalAmountMinor: 7840 });
  });

  it("uses the saved list target for changed lines and the saved fallback only without complete evidence", () => {
    const retained = terms();
    retained.linePricing = [{ sku: "SYNTHETIC-REFILL", quantity: 1, unitAmountMinor: 10000, isAddon: false,
      quoteLine: { pricingComponents: [{ componentType: "base_unit", amountMinor: 12001 }] } }];
    const current = row(retained, 10000);
    expect(nativeRenewalPrice(current, current.lines, 2).discountAmountMinor).toBe(999);
    retained.linePricing = [];
    expect(nativeRenewalPrice(current, current.lines, 2).discountAmountMinor).toBe(2500);
    const tiny = row(retained, 50);
    expect(nativeRenewalPrice(tiny, tiny.lines, 2).discountAmountMinor).toBe(0);
    expect(nativeRenewalPrice(current, current.lines, 3).discountAmountMinor).toBe(0);
  });

  it("computes delivery-two discounts in exact integers beyond float precision", () => {
    const large = (unitAmountMinor: number, discountBps: number, list?: number) => {
      const retained = terms();
      retained.starterPack!.delivery2 = { discountBps, discountMinor: 1, basisSubtotalMinor: 10_000 };
      retained.linePricing = list === undefined ? [] : [{ sku: "SYNTHETIC-REFILL", quantity: 1, unitAmountMinor, isAddon: false,
        quoteLine: { pricingComponents: [{ componentType: "base_unit", amountMinor: list }] } }];
      const current = row(retained, unitAmountMinor);
      return nativeRenewalPrice(current, current.lines, 2).discountAmountMinor;
    };
    // Reference integer results: subtotal - ceil(list × (10 000 - bps) / 10 000), and round(subtotal × bps / 10 000).
    expect(large(1_275_605_109_999, 1, 1_275_605_109_999)).toBe(127_560_510);
    expect(large(16_361_442_052_567, 7388)).toBe(12_087_833_388_436);
  });

  it("retains old wire bytes and accepts uppercase schedule UUIDs by value", () => {
    const codec = createNativeRenewalCodec(), current = row();
    const schedule = { subscriptionId: sub.toUpperCase(), scheduledAt: at, scheduledInstant: Date.parse(at) };
    const old = codec.freeze(current, schedule), wire = codec.encode(old);
    expect(old.frozenRevision).toBe("native.purchase-renewal.v1");
    expect(codec.encode(codec.decode(wire))).toEqual(wire);
    const next = codec.freeze(row(terms()), schedule);
    expect(next).toMatchObject({ subscriptionId: sub, frozenRevision: "native.purchase-renewal.v2",
      pricingSnapshot: { totalAmountMinor: 7840 }, orderSnapshot: { shippingQuoteRef: { kind: "retained_shipping" } } });
    expect(codec.decode(codec.encode(next))).toEqual(next);
    const damaged = { ...next, pricingSnapshot: { ...next.pricingSnapshot, totalAmountMinor: 1 } };
    damaged.frozenFingerprint = codec.fingerprint(damaged);
    expect(() => codec.encode(damaged)).toThrow("snapshot_inconsistent");
  });

  it("refuses damaged terms instead of treating them as an ordinary or free renewal", () => {
    expect(() => nativeRenewalTermsSchema.parse({ ...terms(), shippingTerms: null })).toThrow();
    expect(() => nativeRenewalTermsSchema.parse({ ...terms(), normalCadenceDays: [10] })).toThrow();
    expect(() => nativeRenewalTermsSchema.parse({ ...terms(), minimumPayableMinor: 8000 })).toThrow();
    expect(() => nativeRenewalPrice(row({ ...terms(), shippingTerms: { ...shipping, currency: "YYY" } }), [line(9000)], 2)).toThrow("currency_mismatch");
  });

  it("keeps the zero-shipping marker when only acquisition terms were added", () => {
    const retained = terms(); delete retained.shippingTerms;
    const codec = createNativeRenewalCodec(), schedule = { subscriptionId: sub, scheduledAt: at, scheduledInstant: Date.parse(at) };
    const snapshot = codec.freeze(row(retained), schedule);
    expect(snapshot.pricingSnapshot).toMatchObject({ discountAmountMinor: 1800, totalAmountMinor: 7200, shippingAmountMinor: 0 });
    expect(snapshot.orderSnapshot.shippingQuoteRef).toBeNull();
    const bound = codec.withDestination!(snapshot, "abcdef04-2345-4678-9abc-def012345678");
    expect(bound.orderSnapshot.shippingQuoteRef).toEqual({ kind: "zero_shipping", shippingAmountMinor: 0 });
    expect(codec.decode(codec.encode(bound))).toEqual(bound);
  });

  it("uses lightweight SQL for mandate/delivery admission, single snapshot load in buildCycleSnapshots, and skips alignment query when statically blocked", async () => {
    const codec = createNativeRenewalCodec(), schedule = { subscriptionId: sub, scheduledAt: at, scheduledInstant: Date.parse(at), occurredAt: at };
    const queries: string[] = [];
    const executor = {
      query: vi.fn(async (sql: string) => {
        queries.push(sql);
        if (sql.includes("FROM public.subscription_renewal_operations")) return { rows: [] };
        if (sql.includes("FOR UPDATE")) return { rows: [{ id: sub }] };
        if (sql.includes("subscription_renewal_purchase_terms")) return { rows: [row(terms())] };
        if (sql.includes("t.authorization_ref") && !sql.includes("subscription_renewal_purchase_terms")) {
          return { rows: [{ authorization_ref: "auth-1", unattended_charge_authorized_at: at, method_authorized: true }] };
        }
        if (sql.includes("t.delivery_admission")) {
          return { rows: [{ delivery_admission: "blocked", delivery_block_reason: "manual_hold" }] };
        }
        throw new Error(`unexpected SQL: ${sql}`);
      }),
    };
    const store = createPostgresRenewalStore(executor, codec, work => work(executor));

    // buildCycleSnapshots with withTransaction enters tx directly and reads SNAPSHOT_SQL once (not twice)
    const frozen = await store.buildCycleSnapshots(schedule);
    expect(frozen.frozenRevision).toBe("native.purchase-renewal.v2");
    expect(queries.filter(q => q.includes("subscription_renewal_purchase_terms"))).toHaveLength(1);

    // readMandateEvidence uses lightweight query without SNAPSHOT_SQL
    queries.length = 0;
    expect(await store.readMandateEvidence(schedule)).toEqual({ authorized: true, authorizationRef: "auth-1", authorizedAt: at });
    expect(queries).toHaveLength(1);
    expect(queries[0]).not.toContain("subscription_renewal_purchase_terms");

    // admitDeliveryAlignment on raw store uses lightweight 2-column SQL
    queries.length = 0;
    expect(await store.admitDeliveryAlignment(schedule)).toEqual({ allowed: false, state: "static", reason: "manual_hold", deferred: false });
    expect(queries).toHaveLength(1);
    expect(queries[0]).not.toContain("subscription_renewal_purchase_terms");

    // withNativeDeliveryAlignmentRenewalAdmission short-circuits static block before existing_cycle query
    queries.length = 0;
    const aligned = withNativeDeliveryAlignmentRenewalAdmission(store, executor, () => at);
    expect(await aligned.admitDeliveryAlignment(schedule)).toEqual({ allowed: false, state: "static", reason: "manual_hold", deferred: false });
    expect(queries).toHaveLength(1);
    expect(queries[0]).not.toContain("existing_cycle");
  });

  it("preserves canonical fingerprint and wire parity even when string fields contain key-like markers", () => {
    const codec = createNativeRenewalCodec(), schedule = { subscriptionId: sub, scheduledAt: at, scheduledInstant: Date.parse(at) };
    const tricky = { ...row(terms()), authorization_ref: 'auth,"frozenRevision":"spoof"' };
    const snapshot = codec.freeze(tricky, schedule);
    const wire = codec.encode(snapshot);
    expect(wire.authorizationRef).toBe('auth,"frozenRevision":"spoof"');
    expect(wire.frozenRevision).toBe("native.purchase-renewal.v2");
    expect(codec.decode(wire)).toEqual(snapshot);
    const bound = codec.withDestination!(snapshot, "abcdef04-2345-4678-9abc-def012345678");
    expect(codec.decode(codec.encode(bound))).toEqual(bound);
  });

  it.each([
    { payment: { status: "pending" }, reason: "provider_pending" },
    { payment: { reason: "provider_capture_manual_review", disposition: "ambiguous" }, reason: "provider_capture_manual_review" },
    { payment: { amountMinor: 4 }, reason: "provider_money_mismatch" },
    { payment: { amountMinor: null, reason: "provider_money_mismatch", disposition: "ambiguous" }, reason: "provider_money_mismatch" },
    { payment: null, reason: "prepared_receipt_missing" },
    { payment: { status: "unknown" }, reason: "provider_attempt_missing" },
  ] as const)("returns opt-in retry diagnostics for $reason without dispatch", async ({ payment, reason }) => {
    const codec = createNativeRenewalCodec();
    const snapshot = codec.freeze(row(), { subscriptionId: sub, scheduledAt: at, scheduledInstant: Date.parse(at) });
    expect(snapshot.cycle.status).toBe("correlated");
    const wire = codec.encode(snapshot);
    const preparation = { obligationId: sub, attemptSequence: 1, settlementIntentId: client };
    const executor = { query: vi.fn(async (sql: string, _args?: unknown[]) => {
      if (sql.includes("to_regprocedure")) return { rows: [{ installed: true }] };
      if (sql.includes("subscription_retry_read(")) return { rows: [{ response: {
        renewal_operation_id: sub, state: "prepared", attempt_sequence: 1, settlement_intent_id: client,
        cycle_snapshot: wire, logical_cycle_number: snapshot.cycle.logicalCycleNumber, operation_fingerprint: "fingerprint",
      } }] };
      if (sql.includes("SELECT public.subscription_retry_job_claim_readback(")) return { rows: [{ deadline: at }] };
      return { rows: [{ id: sub, renewal_operation_id: sub, state: "prepared", attempt_sequence: 1, cycle_snapshot: wire,
        ...(payment ? { preparation, prepare_key: "prepared-attempt" } : {}) }] };
    }) };
    const execute = vi.fn();
    const makeDriver = (restricted = false) => createNativeRetryDriver({ executor, population: "synthetic",
      ...(restricted ? { freshOperationIds: new Set<string>() } : {}),
      withTransaction: work => work(executor), decode: codec.decode,
      readFrozenMandate: async () => { throw new Error("not expected"); },
      retryInput: () => { throw new Error("not expected"); }, validateInput: () => {},
      payments: { execute, async readOutcome() {
        if (reason === "provider_attempt_missing") throw new Error("payment_control_result_active_attempt_not_found");
        return {
          status: "succeeded", disposition: "observed", operationId: sub, eventKey: "event",
          requestFingerprint: "fingerprint", verifiedEvidenceRef: "evidence", externalAttemptRef: "attempt",
          occurredAt: at, observedAt: at, firstRecordedAt: at, amountMinor: snapshot.pricingSnapshot.totalAmountMinor,
          currency: snapshot.pricingSnapshot.currency, reason: "raw_provider_detail", ...payment,
        };
      } }, failureTemplate: "failure", recoveredTemplate: "recovery", recoveryPath: null,
      classifyFailure: () => "temporary",
    });
    const driver = makeDriver();
    const status = payment && reason !== "provider_attempt_missing" ? "awaiting_provider" : "error";
    expect(await driver.run(at, 1)).toEqual([{ operationId: sub, status }]);
    const claimCall = executor.query.mock.calls.findIndex(([sql]) => sql.includes("SELECT public.subscription_retry_job_claim_readback("));
    const storeRead = executor.query.mock.calls.findIndex(([sql]) => sql.includes("subscription_retry_read("));
    expect(claimCall).toBeGreaterThanOrEqual(0);
    expect(claimCall).toBeLessThan(storeRead);
    expect(executor.query.mock.calls[claimCall]?.[1]).toEqual([sub, 1, at]);
    expect(await driver.run(at, 1, { diagnostics: true })).toEqual([{ operationId: sub, status, reason }]);
    expect(await makeDriver(true).run(at, 1)).toEqual([{ operationId: sub, status }]);
    expect(execute).not.toHaveBeenCalled();
  });

  it.each(["hard_do_not_retry", "mandate_dead", "sca_required", "fix_and_retry_customer_action", "indeterminate", "unknown", null])(
    "does not dispatch %s on a predecessor without retry admission", async failureClass => {
      const codec = createNativeRenewalCodec();
      const snapshot = codec.freeze(row(), { subscriptionId: sub, scheduledAt: at, scheduledInstant: Date.parse(at) });
      const wire = codec.encode(snapshot);
      const waiting = { renewal_operation_id: sub, state: "waiting", attempt_sequence: 0, cycle_snapshot: wire,
        logical_cycle_number: snapshot.cycle.logicalCycleNumber, next_retry_at: at, failure_class: failureClass,
        failure_reason: failureClass ? "declined" : "provider_webhook_failed" };
      const executor = { query: vi.fn(async (sql: string, _args?: unknown[]) => {
        if (sql.includes("to_regprocedure")) return { rows: [{ installed: true, decision_installed: false }] };
        if (sql.includes("subscription_retry_read(")) return { rows: [{ response: waiting }] };
        return { rows: [waiting] };
      }) };
      const execute = vi.fn(), readFrozenMandate = vi.fn();
      const makeDriver = (restricted = false) => createNativeRetryDriver({ executor, withTransaction: work => work(executor), decode: codec.decode,
        ...(restricted ? { freshOperationIds: new Set([client]) } : {}),
        readFrozenMandate, retryInput: () => { throw new Error("not expected"); }, validateInput: () => {},
        payments: { execute, readOutcome: vi.fn() }, failureTemplate: "failure", recoveredTemplate: "recovery",
        recoveryPath: null, classifyFailure: () => "temporary" });
      expect(await makeDriver().run(at, 1)).toEqual([]);
      expect(await makeDriver(true).run(at, 1)).toEqual([]);
      const refill = executor.query.mock.calls.find(([sql]) => sql.includes("o.renewal_operation_id=ANY($6::uuid[])"));
      expect(refill?.[1]?.[5]).toEqual([client]);
      expect(readFrozenMandate).not.toHaveBeenCalled();
      expect(execute).not.toHaveBeenCalled();
    });

  it("rechecks a predecessor after upgrade and reports only a confirmed escalation with its SQL time", async () => {
    const codec = createNativeRenewalCodec();
    const snapshot = codec.freeze(row(), { subscriptionId: sub, scheduledAt: at, scheduledInstant: Date.parse(at) });
    const prepared = {
      id: sub, renewal_operation_id: sub, state: "prepared", attempt_sequence: 1, settlement_intent_id: client,
      updated_at: "2025-12-31T23:40:00Z", cycle_snapshot: codec.encode(snapshot),
      logical_cycle_number: snapshot.cycle.logicalCycleNumber, operation_fingerprint: "fingerprint",
    };
    let installed = false;
    let recorded: string | null = null;
    const executor = { query: async (sql: string) => {
      if (sql.includes("to_regprocedure")) return { rows: [{ installed: !sql.includes("subscription_retry_job_escalate_prepared") || installed }] };
      if (sql.includes("subscription_retry_job_escalate_prepared(")) return { rows: [{ escalated_at: recorded }] };
      if (sql.includes("subscription_retry_job_claim_readback(")) return { rows: [{ deadline: at }] };
      if (sql.includes("subscription_retry_read(")) return { rows: [{ response: prepared }] };
      if (sql.includes("subscription_retry_job_candidates(")) return { rows: [prepared] };
      throw new Error("unexpected retry query");
    } };
    const alert = vi.fn(), execute = vi.fn();
    const driver = createNativeRetryDriver({ executor, decode: codec.decode, withTransaction: work => work(executor),
      onPreparedEscalation: alert, payments: { execute, readOutcome: vi.fn() },
      readFrozenMandate: vi.fn(), retryInput: vi.fn(), validateInput: vi.fn(), classifyFailure: vi.fn(),
      failureTemplate: "failure", recoveredTemplate: "recovery", recoveryPath: null,
    });
    const run = () => driver.run(at, 1, { diagnostics: true });
    const escalated = [{ operationId: sub, status: "prepared_timeout_escalated", reason: "prepared_timeout_escalated" }];
    expect(await run()).toEqual(escalated);
    expect(alert).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ escalatedAt: at }));
    alert.mockClear();

    installed = true;
    expect(await run()).toEqual([{ operationId: sub, status: "error", reason: "prepared_receipt_missing" }]);
    expect(alert).not.toHaveBeenCalled();

    recorded = new Date(Date.parse(at) - 877).toISOString();
    expect(await run()).toEqual(escalated);
    expect(alert).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ escalatedAt: recorded, reason: "prepared_receipt_missing" }));
    expect(execute).not.toHaveBeenCalled();
  });

  it("leases an unreadable prepared gross row so the next row can reconcile at limit one", async () => {
    const codec = createNativeRenewalCodec();
    const snapshot = codec.freeze(row(), { subscriptionId: sub, scheduledAt: at, scheduledInstant: Date.parse(at) });
    const good = { id: client, renewal_operation_id: client, state: "prepared", attempt_sequence: 1,
      settlement_intent_id: client, logical_cycle_number: snapshot.cycle.logicalCycleNumber,
      cycle_snapshot: codec.encode(snapshot), prepare_key: "prepared", failure_propagation_pending: false,
      preparation: { obligationId: client, attemptSequence: 1, settlementIntentId: client } };
    const leases: unknown[] = [];
    const executor = { query: async (sql: string, values?: unknown[]) => {
      if (sql.includes("to_regprocedure")) return { rows: [{ installed: true, decision_installed: true }] };
      if (sql.includes("subscription_retry_job_candidates(")) return { rows: [leases.length ? good :
        { ...good, id: sub, renewal_operation_id: sub, cycle_snapshot: { ...good.cycle_snapshot, corrupt: true } }] };
      if (sql.includes("subscription_retry_job_claim_readback(")) {
        leases.push(values?.[0]);
        return { rows: [{ deadline: at }] };
      }
      if (sql.includes("subscription_retry_read(")) return { rows: [{ response: good }] };
      throw new Error("unexpected retry write");
    } };
    const readOutcome = vi.fn().mockResolvedValue({ status: "pending", disposition: "ambiguous" });
    const driver = createNativeRetryDriver({ executor, withTransaction: work => work(executor),
      decode: wire => {
        if (wire.corrupt) throw new Error("subscription_renewal_fingerprint_mismatch");
        return snapshot;
      },
      readFrozenMandate: vi.fn(), retryInput: vi.fn(), validateInput: vi.fn(), classifyFailure: vi.fn(),
      payments: { execute: vi.fn(), readOutcome }, failureTemplate: "failure", recoveredTemplate: "recovery", recoveryPath: null,
    });
    await driver.run(at, 1);
    await driver.run(at, 1);
    expect(leases).toEqual([sub, client]);
    expect(readOutcome).toHaveBeenCalledOnce();
  });

  it.each(["winner", "lost", "replay", "expired", "replaced", "terminal"])("refills a blocked slot with a fresh sale and passes only the committed lease (%s)", async state => {
    const codec = createNativeRenewalCodec(), digest = "a".repeat(64);
    const snapshot = codec.freeze(row(), { subscriptionId: sub, scheduledAt: at, scheduledInstant: Date.parse(at) });
    const key = "sale-retry:" + sub, deadline = "2040-03-01T10:00:00.123456Z";
    const sale = { id: sub, renewal_operation_id: sub, state: "waiting", attempt_sequence: 0,
      settlement_intent_id: client, order_id: sub, logical_cycle_number: snapshot.cycle.logicalCycleNumber,
      failure_propagation_pending: false, next_retry_at: at, cycle_snapshot: codec.encode(snapshot),
      failure_class: "soft_retryable", operation_fingerprint: "fingerprint" };
    const order: string[] = [];
    let lastMandateRead = false;
    const executor = { query: vi.fn(async (sql: string, args?: unknown[]) => {
      if (sql.includes("to_regprocedure")) return { rows: [{ installed: true, decision_installed: true, sale_installed: true }] };
      if (sql.includes("subscription_retry_job_candidates(")) return { rows: [{ ...sale, id: client, renewal_operation_id: client }] };
      if (sql.includes("jsonb_build_object('step','bound','policy',$6::text)") && args?.[5] === digest) return { rows: [sale] };
      if (sql.includes("subscription_retry_read(")) return { rows: [{ response: order.length
        ? { ...sale, state: "prepared", attempt_sequence: 1 } : sale }] };
      if (sql.includes("subscription_method_uses_recorded_refs")) return { rows: [{ method_ref: "pm" }] };
      if (sql.includes("subscription_retry_prepare(")) {
        order.push("prepare");
        return { rows: [{ response: { execute: state !== "replay", replayed: state === "replay", obligationId: sub,
          attemptSequence: 1, settlementIntentId: client } }] };
      }
      if (sql.includes("subscription_retry_job_claim_readback(") && sql.includes("clock_timestamp()")) return { rows: [{ deadline }] };
      if (sql.includes("subscription_retry_job_current_deadline(") && args?.[2] === deadline) {
        expect(args.slice(0, 2)).toEqual([sub, 1]);
        const expired = state === "expired" && sql.includes("clock_timestamp() < $3::timestamptz");
        const terminal = state === "terminal" && sql.includes("state='prepared'") && sql.includes("attempt_sequence=$2");
        const superseded = lastMandateRead && (state === "replaced" || expired || terminal);
        return { rows: [{ owned: state !== "lost" && !superseded }] };
      }
      throw new Error("unexpected command");
    }) };
    const input = { paymentIntentId: client, orderRef: sub, orderId: sub, paymentMethodRef: "pm", clientId: client,
      amountMinor: snapshot.pricingSnapshot.totalAmountMinor, currency: snapshot.pricingSnapshot.currency, mode: "test",
      requestFingerprint: "fingerprint", executionIdempotencyKey: key, externalIdempotencyKey: key,
      cycleIdempotencyKey: sub, flow: "off_session_payment", payer: null, recurringModel: null, customerRef: "buyer" };
    const execute = vi.fn(), send = vi.fn(async () => {
      order.push("sent");
      return { status: "pending" as const, externalAttemptRef: null };
    });
    const driver = createNativeRetryDriver({ executor, withTransaction: async work => {
      const result = await work(executor);
      order.push("commit");
      return result;
    }, freshOperationIds: new Set([sub]), saleRetry: { digest, execute: send },
      decode: () => ({ ...snapshot, pricingSnapshot: { ...snapshot.pricingSnapshot, pricingMode: "net_fixed" } }),
      readFrozenMandate: async () => {
        lastMandateRead = order.includes("commit");
        return { authorized: true, authorizationRef: snapshot.authorizationRef, paymentMethodRef: "pm" };
      },
      retryInput: () => input, validateInput: vi.fn(), classifyFailure: vi.fn(),
      payments: { execute, readOutcome: vi.fn().mockResolvedValue({ status: "pending", disposition: "ambiguous" }) },
      failureTemplate: "failure", recoveredTemplate: "recovery", recoveryPath: null,
    });
    const results = await driver.run(at, 1);
    expect(results).not.toContainEqual(expect.objectContaining({ status: "error" }));
    expect(order).toEqual(state === "winner" ? ["prepare", "commit", "sent"] : ["prepare", "commit"]);
    expect(send.mock.calls).toEqual(state === "winner" ? [[input, deadline]] : []);
    expect(execute).not.toHaveBeenCalled();
  });

  it.each(["default", "missing-set", "invalid", "predecessor", "prepared"])(
    "keeps prepared net sales readback-only with driver profile %s", async state => {
      const digest = "d".repeat(64), codec = createNativeRenewalCodec();
      const snapshot = codec.freeze(row(), { subscriptionId: sub, scheduledAt: at, scheduledInstant: Date.parse(at) });
      const prepared = {
        id: sub, renewal_operation_id: sub, state: "prepared", attempt_sequence: 1, settlement_intent_id: client,
        failure_propagation_pending: false, cycle_snapshot: { ...codec.encode(snapshot), pricingSnapshot: { ...snapshot.pricingSnapshot, pricingMode: "net_fixed" } },
        prepare_key: "sale-retry:" + sub,
        preparation: { obligationId: sub, attemptSequence: 1, settlementIntentId: client },
        logical_cycle_number: snapshot.cycle.logicalCycleNumber, operation_fingerprint: "fingerprint",
      };
      const population = state === "prepared" ? "sale-retry:" + digest : "native";
      const executor = { query: vi.fn(async (sql: string, _args?: unknown[]) => {
        if (sql.includes("to_regprocedure")) return { rows: [{
          installed: true, decision_installed: true, sale_installed: state !== "predecessor",
        }] };
        if (sql.includes("subscription_retry_job_candidates(")) return { rows: [prepared] };
        if (sql.includes("subscription_retry_job_claim_readback(")) return { rows: [{ deadline: at }] };
        if (sql.includes("subscription_retry_read(")) return { rows: [{ response: prepared }] };
        throw new Error("unexpected retry write");
      }) };
      const execute = vi.fn(), readOutcome = vi.fn(async () => ({
        status: "failed" as const, disposition: "observed" as const, operationId: sub, eventKey: "event",
        requestFingerprint: "fingerprint", verifiedEvidenceRef: "evidence", externalAttemptRef: "attempt",
        occurredAt: at, observedAt: at, firstRecordedAt: at, amountMinor: snapshot.pricingSnapshot.totalAmountMinor,
        currency: snapshot.pricingSnapshot.currency, reason: "declined",
      }));
      const driver = createNativeRetryDriver({ executor, withTransaction: work => work(executor),
        decode: () => ({ ...snapshot, pricingSnapshot: { ...snapshot.pricingSnapshot, pricingMode: "net_fixed" } }),
        ...(state === "missing-set" ? {} : { freshOperationIds: new Set<string>() }),
        ...(state === "default" ? {} : { saleRetry: { digest: state === "invalid" ? "x" : digest, execute } }),
        readFrozenMandate: vi.fn(), retryInput: vi.fn(), validateInput: vi.fn(), classifyFailure: vi.fn(),
        payments: { execute, readOutcome }, failureTemplate: "failure", recoveredTemplate: "recovery", recoveryPath: null,
      });
      const results = await driver.run(at, 1, { diagnostics: true });
      expect(executor.query.mock.calls[1]?.[1]).toEqual([at, 1, population]);
      expect(results).toEqual(state === "prepared"
        ? [{ operationId: sub, status: "awaiting_provider", reason: "recovery_requires_review" }] : []);
      expect(readOutcome).toHaveBeenCalledTimes(state === "prepared" ? 1 : 0);
      expect(execute).not.toHaveBeenCalled();
      expect(executor.query.mock.calls).toHaveLength(state === "prepared" ? 5 : 2);
    });

  it("skips propagateFailure transaction in retry driver when failure_propagation_pending is false and runs it when true", async () => {
    const codec = createNativeRenewalCodec(), schedule = { subscriptionId: sub, scheduledAt: at, scheduledInstant: Date.parse(at) };
    const snapshot = codec.freeze(row(), schedule);
    const wire = codec.encode(snapshot);
    const makeDriver = (pending: boolean, restricted = false, addedMeanwhile = false, removedDuringProbe = false, current = false) => {
      const withTransaction = vi.fn(), freshOperationIds = new Set<string>(removedDuringProbe ? ["op-1"] : []);
      const transaction = {
        query: async (sql: string) => {
          if (sql.includes("subscription_retry_read")) return { rows: [{ response: null }] };
          if (sql.includes("subscription_retry_apply_failure")) return { rows: [{ response: { state: "recovered", cycle_snapshot: wire } }] };
          if (sql.includes("case_advanced")) return { rows: [{ replayed: true, case_advanced: true }] };
          return { rows: [] };
        },
      };
      const driver = createNativeRetryDriver({
        ...(restricted ? { freshOperationIds } : {}),
        executor: {
          query: vi.fn(async (sql: string) => {
            if (sql.includes("to_regprocedure")) { if (removedDuringProbe) freshOperationIds.delete("op-1"); return { rows: [{ installed: true, decision_installed: current }] }; }
            if (sql.includes("SELECT * FROM public.subscription_retry_job_candidates(")) {
              if (addedMeanwhile) freshOperationIds.add("op-1");
              return { rows: [{
                renewal_operation_id: "op-1",
                cycle_snapshot: wire,
                failure_key: "f-1",
                failure_input: { attemptSequence: 1, logicalCycleNumber: 2, occurredAt: at, failureClass: "temporary", reason: "declined", externalRef: "ext-1", evidenceKey: "ev-1", firstRecordedAt: at },
                failure_propagation_pending: pending,
              }] };
            }
            if (sql.includes("subscription_retry_read")) return { rows: [{ response: restricted ? {
              state: "waiting", cycle_snapshot: wire, logical_cycle_number: snapshot.cycle.logicalCycleNumber, next_retry_at: at,
            } : null }] };
            throw new Error(`unexpected SQL: ${sql}`);
          }),
        },
        withTransaction(work) { withTransaction(); return work(transaction); }, decode: codec.decode,
        readFrozenMandate: async () => ({ authorized: true, authorizationRef: "synthetic-authorization", paymentMethodRef: "pm-1" }),
        retryInput: () => { throw new Error("not expected"); },
        validateInput: () => {},
        payments: { execute: async () => { throw new Error("not expected"); }, readOutcome: async () => { throw new Error("not expected"); } },
        failureTemplate: "dunning",
        recoveredTemplate: "recovered",
        recoveryPath: null,
        classifyFailure: () => "temporary",
      });
      return { driver, withTransaction, freshOperationIds };
    };
    const skipped = makeDriver(false);
    expect(await skipped.driver.run(at, 10)).toEqual([]);
    expect(skipped.withTransaction).not.toHaveBeenCalled();

    const propagated = makeDriver(true);
    expect(await propagated.driver.run(at, 10)).toEqual([]);
    expect(propagated.withTransaction).toHaveBeenCalledOnce();

    const restricted = makeDriver(true, true);
    expect(await restricted.driver.run(at, 10)).toEqual([]);
    expect(restricted.withTransaction).toHaveBeenCalledOnce();

    // An operation that is added during the selection is not charged before the next run.
    const added = makeDriver(true, true, true);
    expect(await added.driver.run(at, 10)).toEqual([]);
    expect(added.withTransaction).toHaveBeenCalledOnce();
    // Neither is one that is added right after the call, once the driver knows the schema.
    const right = makeDriver(true, true, false, false, true);
    await right.driver.run(at, 10);
    const late = right.driver.run(at, 10);
    right.freshOperationIds.add("op-1");
    expect(await late).toEqual([]);
    expect(right.withTransaction).toHaveBeenCalledTimes(2);
    const removed = makeDriver(true, true, false, true);
    expect(await removed.driver.run(at, 10)).toEqual([]);
  });

  it("round-trips taxPostingSnapshot through nativeRenewalCodec on net_fixed snapshots and refuses it on non-net_fixed or untaxed snapshots", () => {
    const codec = createNativeRenewalCodec();
    const schedule = { subscriptionId: sub, scheduledAt: at, scheduledInstant: Date.parse(at) };
    const digest = "a".repeat(64);
    const taxPostingSnapshot: RenewalTaxPostingSnapshot = {
      scope: { adapter: "tax-provider", adapterVersion: "2026-01", accountRef: "acct_tax_fixture", mode: "test" },
      calculationRef: "taxcalc_renewal_1",
      evidenceDigest: digest,
      taxDate: "2026-01-01T00:00:00.000Z",
      calculatedAt: "2026-01-01T00:00:00.000Z",
      expiresAt: "2026-01-01T01:00:00.000Z",
      currency: "XXX",
      payableMinor: 8480,
      reportable: true,
      lines: [
        { lineKey: "line-1", originalPositionRef: "taxli_1", taxClass: "txcd_general", netMinor: 7200, taxMinor: 600 },
      ],
      shipping: { originalPositionRef: "taxship_1", taxClass: "txcd_shipping", netMinor: 640, taxMinor: 40 },
    };
    const netFixedRetained: RenewalRetainedTerms = { ...terms(), pricingMode: "net_fixed" };
    const netFixedSnapshot = codec.freeze(row(netFixedRetained), schedule);
    const taxed = codec.withTax!(netFixedSnapshot, {
      taxAmountMinor: 640,
      taxCalculationRef: "taxcalc_renewal_1",
      taxCalculationExpiresAt: "2026-01-01T01:00:00.000Z",
      taxEvidenceDigest: digest,
      taxPostingSnapshot,
    });
    expect(taxed.pricingSnapshot.taxPostingSnapshot).toEqual(taxPostingSnapshot);
    expect(taxed.pricingSnapshot.totalAmountMinor).toBe(8480);
    const wire = codec.encode(taxed);
    expect(codec.decode(wire)).toEqual(taxed);

    // Also round-trips when shipping is null.
    const noShippingPosting: RenewalTaxPostingSnapshot = { ...taxPostingSnapshot, shipping: null };
    const taxedNoShipping = codec.withTax!(netFixedSnapshot, {
      taxAmountMinor: 600,
      taxCalculationRef: "taxcalc_renewal_1",
      taxCalculationExpiresAt: "2026-01-01T01:00:00.000Z",
      taxEvidenceDigest: digest,
      taxPostingSnapshot: noShippingPosting,
    });
    expect(codec.decode(codec.encode(taxedNoShipping))).toEqual(taxedNoShipping);

    // Refused via withTax on gross_fixed and legacy snapshots.
    const grossFixedSnapshot = codec.freeze(row({ ...terms(), pricingMode: "gross_fixed" }), schedule);
    expect(() => codec.withTax!(grossFixedSnapshot, {
      taxAmountMinor: 640,
      taxCalculationRef: "taxcalc_renewal_1",
      taxCalculationExpiresAt: "2026-01-01T01:00:00.000Z",
      taxEvidenceDigest: digest,
      taxPostingSnapshot,
    })).toThrow("subscription_renewal_tax_requires_net_fixed");

    // Refused during validation when taxPostingSnapshot is present without dynamic tax or on gross_fixed.
    const untaxedWithPosting = {
      ...netFixedSnapshot,
      pricingSnapshot: { ...netFixedSnapshot.pricingSnapshot, taxPostingSnapshot },
    };
    untaxedWithPosting.frozenFingerprint = codec.fingerprint(untaxedWithPosting);
    expect(() => codec.encode(untaxedWithPosting)).toThrow("subscription_renewal_snapshot_inconsistent");

    const grossWithPosting = {
      ...grossFixedSnapshot,
      pricingSnapshot: { ...grossFixedSnapshot.pricingSnapshot, taxPostingSnapshot },
    };
    grossWithPosting.frozenFingerprint = codec.fingerprint(grossWithPosting);
    expect(() => codec.encode(grossWithPosting)).toThrow("subscription_renewal_snapshot_inconsistent");
  });

  it("graduates via UNNEST with bigint[] casts and skips addon insert when missingAddons is empty", async () => {
    const runGraduation = async (includeUnmaterializedAddon: boolean) => {
      const calls: Array<{ sql: string; values: readonly unknown[] | undefined }> = [];
      const largeUnit = 5_000_000_001;
      const largeAddon = 9_007_199_254_740_991;
      const retained: RenewalRetainedTerms = {
        version: "native.renewal-terms.v1",
        shippingTerms: shipping,
        minimumPayableMinor: 55,
        normalCadenceDays: [10, 20, 30],
        linePricing: includeUnmaterializedAddon
          ? [{ sku: "SYNTHETIC-ADDON", quantity: 2, unitAmountMinor: largeAddon, isAddon: true, quoteLine: {} }]
          : [],
        starterPack: {
          schemaVersion: "1",
          basisTemplateVersion: 1,
          starterIntervalDays: 7,
          delivery2: { discountBps: 2500, discountMinor: 1800, basisSubtotalMinor: 9000 },
          graduation: {
            cadenceDays: 20,
            lines: [
              { sku: "SYNTHETIC-B", qty: 1, sortOrder: 2, isAddon: false,
                quoteLine: { unitPriceGross: { amountMinor: largeUnit }, lineSubtotalGross: { amountMinor: largeUnit } } },
              { sku: "SYNTHETIC-A", qty: 3, sortOrder: 1, isAddon: false,
                quoteLine: { unitPriceGross: { amountMinor: 6000 }, lineSubtotalGross: { amountMinor: 18000 } } },
            ],
          },
        },
      };
      const baseRow = {
        ...row(retained),
        paid_cycle_count: 2,
        next_cycle_number: 2,
        activation_order_id: "abcdef05-2345-4678-9abc-def012345678",
        lines: includeUnmaterializedAddon
          ? [
              { lineOrdinal: 1, sku: "SYNTHETIC-REFILL", quantity: 1, unitAmountMinor: 9000 },
              { lineOrdinal: 2, sku: "SYNTHETIC-ADDON", quantity: 2, unitAmountMinor: largeAddon },
            ]
          : [{ lineOrdinal: 1, sku: "SYNTHETIC-REFILL", quantity: 1, unitAmountMinor: 9000 }],
      };
      const db = {
        query: vi.fn(async (sql: string, values?: readonly unknown[]) => {
          calls.push({ sql, values });
          if (sql.includes("FROM public.subscription_renewal_operations")) return { rows: [] };
          if (sql.includes("SELECT price_list_id,currency_code")) return { rows: [{ price_list_id: "pl-1", currency_code: "XXX" }] };
          if (sql.includes("FROM public.subscription_lines l")) return { rows: [] };
          if (sql.includes("FROM public.catalog_skus WHERE sku=ANY")) {
            const skus = values?.[0] as string[];
            return {
              rows: skus.map((sku, idx) => ({
                sku,
                id: `00000000-0000-4000-8000-${String(idx + 1).padStart(12, "0")}`,
              })),
            };
          }
          if (sql.includes("catalog_clear_template_acceptance")) return { rows: [{ installed: false }] };
          if (sql.includes("FROM public.subscription_events")) return { rows: [] };
          return { rows: [] };
        }),
      };
      expect(await graduateNativeRenewal(db, baseRow)).toBe(true);
      return calls;
    };

    const withoutAddons = await runGraduation(false);
    const subLineInsertsNoAddon = withoutAddons.filter(c => c.sql.includes("INSERT INTO public.subscription_lines"));
    expect(subLineInsertsNoAddon).toHaveLength(1);
    expect(subLineInsertsNoAddon[0]!.sql).toContain("unnest($2::uuid[],$3::int[],$4::int[],$5::boolean[],$6::bigint[])");
    expect(subLineInsertsNoAddon[0]!.values?.[5]).toEqual([5_000_000_001, 6000]);

    const termLineInsertsNoAddon = withoutAddons.filter(c => c.sql.includes("INSERT INTO public.subscription_renewal_term_lines"));
    expect(termLineInsertsNoAddon).toHaveLength(1);
    expect(termLineInsertsNoAddon[0]!.sql).toContain("unnest($2::int[],$3::text[],$4::int[],$5::bigint[])");
    expect(termLineInsertsNoAddon[0]!.values?.slice(1)).toEqual([
      [1, 2],
      ["SYNTHETIC-A", "SYNTHETIC-B"],
      [3, 1],
      [6000, 5_000_000_001],
    ]);

    const withAddons = await runGraduation(true);
    const subLineInsertsWithAddon = withAddons.filter(c => c.sql.includes("INSERT INTO public.subscription_lines"));
    expect(subLineInsertsWithAddon).toHaveLength(2);
    expect(subLineInsertsWithAddon[1]!.sql).toContain("unnest($2::uuid[],$3::int[],$4::int[],$5::bigint[])");
    expect(subLineInsertsWithAddon[1]!.values?.slice(2, 5)).toEqual([
      [2],
      [1],
      [9_007_199_254_740_991],
    ]);
  });
});
