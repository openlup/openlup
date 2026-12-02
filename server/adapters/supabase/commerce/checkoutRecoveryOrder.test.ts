import { assert, describe, expect, it, vi } from "vitest";
import type { CatalogProduct } from "../../../../src/domains/catalog/types.js";
import { CHECKOUT_CONTRACT_VERSION, checkoutResponseSchema } from "../../../../src/domains/commerce/checkoutContracts.js";
import {
  createOrderDraftRequestSchema, createOrderDraftResponseSchema, createQuoteResponseSchema,
  publicCreateQuoteBatchResponseSchema, publicCreateQuoteResponseSchema,
} from "../../../../src/domains/commerce/contracts.js";
import { parseCommerceOrderDraftCreatedOutboxEvent } from "../../../../src/domains/commerce/outboxEventContracts.js";
import { orderDraftSnapshotSchema } from "../../../../src/domains/commerce/orderDraftSnapshotContracts.js";
import type { CommerceCheckoutRuntimePort } from "../../../../src/domains/commerce/runtimePorts.js";
import { readSettlementProfile } from "../../../../src/lib/currency/platformCurrency.js";
import type { CommerceQuoteCatalogItem } from "../../../domains/commerce/commerceQuoteCatalogReadPort.js";
import { createDbBackedCommerceQuotePort } from "../../../domains/commerce/dbBackedCommerceQuotePort.js";
import { createDbBackedCommerceQuoteSnapshotVerifier } from "../../../domains/commerce/dbBackedCommerceQuoteSnapshotVerifier.js";
import { createExpiredCheckoutRecoveryService } from "../../../domains/commerce/expiredCheckoutRecoveryService.js";
import { createOrderDraftRpcArgs } from "../../../domains/commerce/orderDraftRpcPayload.js";
import {
  createSupabaseCheckoutRecoveryOrderPort,
  type CheckoutRecoveryOrderSupabaseClient,
} from "./checkoutRecoveryOrder.js";

const ORDER_ID = "11111111-1111-4111-8111-111111111111";
const INTENT_ID = "22222222-2222-4222-8222-222222222222";

type Row = Record<string, unknown>;

function fakeClient(opts: {
  order?: Row | null;
  orderError?: string;
  items?: Row[];
  itemError?: string;
  intents?: Row[];
  intentError?: string;
  attempt?: Row | null;
}): CheckoutRecoveryOrderSupabaseClient {
  function builder(table: string) {
    const rows = table === "commerce_order_items" ? opts.items ?? [itemRow()] : [];
    const rowsError = table === "commerce_order_items" ? opts.itemError : undefined;
    const chain = {
      select: () => chain,
      eq: () => chain,
      order: () => chain,
      then: <TResult1 = unknown, TResult2 = never>(
        onfulfilled?: ((value: unknown) => TResult1 | PromiseLike<TResult1>) | null,
        onrejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null,
      ) => Promise.resolve(
        rowsError
          ? { data: null, error: { message: rowsError } }
          : { data: rows, error: null },
      ).then(onfulfilled, onrejected),
      maybeSingle: async () =>
        table === "commerce_payment_attempts"
          ? { data: opts.attempt ?? null, error: null }
          : opts.orderError
          ? { data: null, error: { message: opts.orderError } }
          : { data: opts.order ?? null, error: null },
      limit: async () =>
        opts.intentError
          ? { data: null, error: { message: opts.intentError } }
          : { data: opts.intents ?? [], error: null },
    };
    void table;
    return chain as never;
  }
  return { from: <T>(table: string) => builder(table) as T };
}

function itemRow(overrides: Row = {}): Row {
  return {
    id: "33333333-3333-4333-8333-333333333333",
    quantity: 1,
    unit_price_cents: 14900,
    total_cents: 14900,
    discount_allocated_cents: 0,
    effective_total_cents: 14900,
    effective_net_cents: 13796,
    vat_rate_bps: 800,
    ...overrides,
  };
}

function orderRow(overrides: Row = {}): Row {
  return {
    id: ORDER_ID,
    order_number: "OPENLUP-11111111",
    status: "pending_payment",
    currency: "PLN",
    subtotal_cents: 14900,
    discount_cents: 0,
    shipping_cents: 0,
    shipping_discount_cents: 0,
    tax_cents: 1104,
    total_cents: 14900,
    created_at: "2026-06-25T10:00:00.000Z",
    metadata: { petName: "Lidka", cadenceDays: 30 },
    mode: "subscription_cycle",
    subscription_id: "sub-1",
    ...overrides,
  };
}

function intentRow(overrides: Row = {}): Row {
  return {
    id: INTENT_ID,
    status: "failed",
    subscription_cycle_id: "cycle-1",
    updated_at: "2026-06-25T10:05:00.000Z",
    ...overrides,
  };
}

describe("supabase checkout-recovery order port (W4)", () => {
  it("round-trips an opt-in mixed quote through public, draft, checkout, outbox and expired-order recovery", async () => {
    const now = "2040-06-25T10:00:00.000Z";
    const settlementProfile = readSettlementProfile({});
    const taxProfile = settlementProfile.fiscalProfile;
    const higherTaxProfile = { ...taxProfile, vatRateBps: 2300 };
    const resolveLineTaxProfile = vi.fn((item: CommerceQuoteCatalogItem) =>
      item.variantId === "variant-b" ? higherTaxProfile : taxProfile,
    );
    const request = {
      mode: "one_time" as const, promoCodes: [],
      lines: [
        { sku: "MIXED-A", variantId: "variant-a", quantity: 1 },
        { sku: "MIXED-B", variantId: "variant-b", quantity: 1 },
      ],
    };
    const product = {
      slug: "mixed-vat", primarySku: { variantId: "variant-a" },
      variants: [{ sku: "MIXED-A", variantId: "variant-a" }, { sku: "MIXED-B", variantId: "variant-b" }],
    } as CatalogProduct;
    const quotePort = createDbBackedCommerceQuotePort({
      catalogReadPort: {
        listProducts: async () => [product], getProductBySlug: async () => null, listAllergens: async () => [],
      },
      pricingResolverPort: {
        resolvePrice: async (query) => ({
          variantId: query.variantId, mode: query.mode, matchedMinQty: 1,
          unitPriceMinor: 3000, amountKind: "gross", priceListId: "list-mixed",
          priceEntryId: "price-mixed", resolvedAt: now,
        }),
      },
      commerceSettingsPort: { getShippingFlatMinor: async () => 1490 },
      settlementProfile,
      supportedTaxProfiles: [taxProfile, higherTaxProfile],
      resolveLineTaxProfile,
      now: () => now,
    });
    const quoted = await quotePort.createQuote(request);
    expect(quoted.quote.lines.map(({ tax }) => tax.vatRateBps)).toEqual([800, 2300]);
    expect(quoted.quote.netTotal.amountMinor).toBe(6513);

    const verifier = createDbBackedCommerceQuoteSnapshotVerifier(quotePort);
    await expect(verifier.verifyQuoteSnapshot(createQuoteResponseSchema.parse(quoted))).resolves.toEqual(quoted);
    const quoteSnapshot = publicCreateQuoteResponseSchema.parse(JSON.parse(JSON.stringify(quoted)));
    expect(publicCreateQuoteBatchResponseSchema.parse({
      contractVersion: quoted.contractVersion, quotes: [quoteSnapshot.quote],
    }).quotes).toEqual([quoteSnapshot.quote]);

    const draftRequest = createOrderDraftRequestSchema.parse({ idempotencyKey: "mixed-vat-order-01", quoteSnapshot });
    const args = createOrderDraftRpcArgs(draftRequest);
    const tampered = structuredClone(args.p_order_draft_snapshot);
    tampered.totals.netTotal.amountMinor += 1;
    tampered.totals.taxTotal.amountMinor -= 1;
    expect(orderDraftSnapshotSchema.safeParse(tampered).success).toBe(false);
    const draft = createOrderDraftResponseSchema.parse({
      contractVersion: quoted.contractVersion,
      orderDraft: {
        ...draftRequest, orderId: `order_${ORDER_ID}`, status: "draft", paymentStatus: "not_started", replayed: true,
      },
    });
    expect(draft.orderDraft.quoteSnapshot).toEqual(quoteSnapshot);
    expect(draft.orderDraft.replayed).toBe(true);

    const checkout = { contractVersion: CHECKOUT_CONTRACT_VERSION, checkoutKind: "one_time", authoritativeQuote: quoteSnapshot };
    expect(checkoutResponseSchema.parse({
      ...checkout, status: "processing", orderId: ORDER_ID, orderRef: `order_${ORDER_ID}`,
    }).authoritativeQuote).toEqual(quoteSnapshot);
    expect(checkoutResponseSchema.parse({
      ...checkout, status: "price_changed", priceChanged: true, expectedQuote: { totalGross: quoted.quote.totalGross },
    }).authoritativeQuote).toEqual(quoteSnapshot);

    const event = parseCommerceOrderDraftCreatedOutboxEvent({
      id: INTENT_ID, created_at: now, available_at: now,
      processed_at: null, aggregate_type: "commerce_order", aggregate_id: ORDER_ID,
      event_type: "commerce.order_draft.created", idempotency_key: draftRequest.idempotencyKey,
      status: "pending", attempts: 0, error: null, metadata: {},
      payload: {
        orderId: `order_${ORDER_ID}`, orderUuid: ORDER_ID, quoteSnapshot,
        orderDraftSnapshot: args.p_order_draft_snapshot,
      },
    });
    const recoveryOrderPort = createSupabaseCheckoutRecoveryOrderPort(fakeClient({
      order: orderRow({
        status: "expired", mode: "one_time", subscription_id: null,
        client_id: "44444444-4444-4444-8444-444444444444", shipping_address_id: "55555555-5555-4555-8555-555555555555",
        created_at: now,
        subtotal_cents: 6000, shipping_cents: 1490, total_cents: 7490, tax_cents: 977,
        metadata: { paymentStatus: "expired", source: "commerce.reservation_sweep.v0", quoteSnapshot: event.payload.quoteSnapshot },
      }),
      items: [
        itemRow({ unit_price_cents: 3000, total_cents: 3000, effective_total_cents: 3000, effective_net_cents: 2778 }),
        itemRow({ unit_price_cents: 3000, total_cents: 3000, effective_total_cents: 3000, effective_net_cents: 2439, vat_rate_bps: 2300 }),
      ],
    }));
    const expiredOrder = await recoveryOrderPort.getRecoveryOrder({ orderId: ORDER_ID });
    assert(expiredOrder);
    expect(expiredOrder).toMatchObject({ quoteSnapshot, technicallyExpired: true, totalMinor: 7490 });
    const replacementOrderId = "66666666-6666-4666-8666-666666666666";
    const paymentProvider = "hidden_rehearsal";
    const startRuntime = vi.fn<CommerceCheckoutRuntimePort["startRuntime"]>().mockImplementation(async (input) => ({
      contractVersion: quoted.contractVersion,
      runtime: {
        orderId: replacementOrderId, orderRef: `order_${replacementOrderId}`, mode: input.mode,
        clientId: input.clientId, petId: null, shippingAddressId: input.shippingAddressId,
        total: input.orderDraft.quoteSnapshot.quote.totalGross, finalizedReplayed: false, reservations: [],
        payment: {
          provider: paymentProvider, status: "processing", paymentId: INTENT_ID,
          paymentIntentId: INTENT_ID, paymentAttemptId: null, attemptStatus: null,
        },
        readiness: {
          omsEligibility: { allowed: false, reason: "order_not_paid" },
          fulfillmentCreate: { allowed: false, reason: "order_not_paid", omsReason: "order_not_paid" },
        },
        nextAction: { kind: "await_hidden_payment_result", provider: paymentProvider },
      },
    }));
    const recovery = createExpiredCheckoutRecoveryService({
      quotePort,
      orderDraftPort: { createOrderDraft: vi.fn().mockResolvedValue({
        ...draft, orderDraft: { ...draft.orderDraft, orderId: `order_${replacementOrderId}` },
      }) },
      recoveryPort: { prepareReplacement: vi.fn().mockResolvedValue({ replacementOrderId, replayed: false }) },
      runtimePort: { startRuntime, applyPaymentResult: vi.fn() },
      paymentSafetyPort: { verifyPriorPayment: vi.fn().mockResolvedValue("safe") },
      compensationPort: { releaseOrderReservations: vi.fn(), cancelAbandonedOrder: vi.fn(), cancelUnstartedPromotionOrder: vi.fn() },
    });
    await expect(recovery.recreate({ order: expiredOrder, clientId: expiredOrder.clientId, paymentProvider }))
      .resolves.toMatchObject({ orderId: replacementOrderId, status: "paid" });
    expect(startRuntime.mock.calls[0]?.[0].orderDraft.quoteSnapshot).toMatchObject(quoteSnapshot);
    expect(resolveLineTaxProfile.mock.calls).toEqual([
      [expect.objectContaining({ variantId: "variant-a" })], [expect.objectContaining({ variantId: "variant-b" })],
      [expect.objectContaining({ variantId: "variant-a" })], [expect.objectContaining({ variantId: "variant-b" })],
      [expect.objectContaining({ variantId: "variant-a" })], [expect.objectContaining({ variantId: "variant-b" })],
    ]);

    const discounted = structuredClone(quoteSnapshot);
    discounted.quote.discounts.push({
      promotionId: "mixed-discount", label: "Discount", appliesTo: "order_total", amountOffMinor: 1, reasonCode: "promo:test",
    });
    discounted.quote.discountTotalGross.amountMinor = 1;
    discounted.quote.totalGross.amountMinor -= 1;
    discounted.quote.taxTotal.amountMinor -= 1;
    expect(createOrderDraftRequestSchema.safeParse({ ...draftRequest, quoteSnapshot: discounted }).success).toBe(false);
  });

  it("returns null when the order is missing", async () => {
    const port = createSupabaseCheckoutRecoveryOrderPort(fakeClient({ order: null }));
    expect(await port.getRecoveryOrder({ orderId: ORDER_ID })).toBeNull();
  });

  it("throws when the order read errors", async () => {
    const port = createSupabaseCheckoutRecoveryOrderPort(fakeClient({ orderError: "boom" }));
    await expect(port.getRecoveryOrder({ orderId: ORDER_ID })).rejects.toThrow(/commerce_orders/);
  });

  it("fails closed before recovery payment when frozen header money is unreconciled", async () => {
    const port = createSupabaseCheckoutRecoveryOrderPort(
      fakeClient({
        order: orderRow({
          subtotal_cents: 10_000,
          discount_cents: 1_000,
          total_cents: 10_000,
        }),
        intents: [intentRow()],
      }),
    );

    await expect(port.getRecoveryOrder({ orderId: ORDER_ID })).rejects.toThrow(
      "checkout_recovery_order_money_unreconciled:header_equation_mismatch",
    );
  });

  it("fails closed before reading the intent when an item canonical trio is missing", async () => {
    const port = createSupabaseCheckoutRecoveryOrderPort(
      fakeClient({
        order: orderRow(),
        items: [itemRow({ effective_total_cents: null })],
        intentError: "intent must not be read",
      }),
    );

    await expect(port.getRecoveryOrder({ orderId: ORDER_ID })).rejects.toThrow(
      /checkout_recovery_order_money_unreconciled:missing_item_canonical_money/,
    );
  });

  it("reads a subscription order + its newest open intent", async () => {
    const port = createSupabaseCheckoutRecoveryOrderPort(
      fakeClient({ order: orderRow(), intents: [intentRow()] }),
    );
    const snap = await port.getRecoveryOrder({ orderId: ORDER_ID });
    expect(snap).toMatchObject({
      orderId: ORDER_ID,
      mode: "subscription_cycle",
      totalMinor: 14900,
      currency: "PLN",
      petName: "Lidka",
      cadenceDays: 30,
      paymentIntentId: INTENT_ID,
      paymentIntentStatus: "failed",
      subscriptionCycleId: "cycle-1",
    });
  });

  it("classifies a non-subscription order as one_time_order", async () => {
    const port = createSupabaseCheckoutRecoveryOrderPort(
      fakeClient({
        order: orderRow({ mode: "one_time", subscription_id: null }),
        intents: [intentRow({ subscription_cycle_id: null })],
      }),
    );
    const snap = await port.getRecoveryOrder({ orderId: ORDER_ID });
    expect(snap?.mode).toBe("one_time_order");
  });

  it("yields no intent when the newest intent is terminal (swept order)", async () => {
    const port = createSupabaseCheckoutRecoveryOrderPort(
      fakeClient({ order: orderRow(), intents: [intentRow({ status: "expired" })] }),
    );
    const snap = await port.getRecoveryOrder({ orderId: ORDER_ID });
    expect(snap?.paymentIntentId).toBeNull();
    expect(snap?.paymentIntentStatus).toBeNull();
  });

  it("marks pending_payment orders with expired payment metadata as technically expired", async () => {
    const port = createSupabaseCheckoutRecoveryOrderPort(
      fakeClient({
        order: orderRow({
          status: "pending_payment",
          metadata: { paymentStatus: "expired", failureReason: "simulator_expired" },
        }),
        intents: [intentRow()],
      }),
    );
    const snap = await port.getRecoveryOrder({ orderId: ORDER_ID });
    expect(snap?.status).toBe("pending_payment");
    expect(snap?.technicallyExpired).toBe(true);
  });

  it("retains terminal provider evidence for the pre-recreation PSP readback", async () => {
    const port = createSupabaseCheckoutRecoveryOrderPort(fakeClient({
      order: orderRow(),
      intents: [intentRow({
        status: "expired",
        active_attempt_id: "44444444-4444-4444-8444-444444444444",
        provider_payment_id: "pi_expired",
      })],
      attempt: {
        id: "44444444-4444-4444-8444-444444444444",
        provider: "stripe",
        provider_attempt_id: "pi_expired",
      },
    }));

    expect((await port.getRecoveryOrder({ orderId: ORDER_ID }))?.priorPaymentEvidence).toEqual({
      paymentIntentId: INTENT_ID,
      paymentAttemptId: "44444444-4444-4444-8444-444444444444",
      provider: "stripe",
      providerPaymentId: "pi_expired",
      idempotencyKey: undefined,
      retryRequestId: null,
    });
  });

  it("reads the buyer contact from the finalized invoiceBuyerSnapshot (for the re-pay payer)", async () => {
    const port = createSupabaseCheckoutRecoveryOrderPort(
      fakeClient({
        order: orderRow({
          metadata: {
            petName: "Lidka",
            runtimeFinalize: { invoiceBuyerSnapshot: { email: "anna@example.com", name: "Anna Kowalska" } },
          },
        }),
        intents: [intentRow()],
      }),
    );
    const snap = await port.getRecoveryOrder({ orderId: ORDER_ID });
    expect(snap?.customerEmail).toBe("anna@example.com");
    expect(snap?.customerName).toBe("Anna Kowalska");
    expect(snap?.invoiceBuyerSnapshot).toEqual({ email: "anna@example.com", name: "Anna Kowalska" });
  });

  it("falls back to a top-level invoiceBuyerSnapshot and nulls when absent", async () => {
    const withFlat = createSupabaseCheckoutRecoveryOrderPort(
      fakeClient({
        order: orderRow({ metadata: { invoiceBuyerSnapshot: { email: "b@example.com", name: "Bo" } } }),
        intents: [intentRow()],
      }),
    );
    expect((await withFlat.getRecoveryOrder({ orderId: ORDER_ID }))?.customerEmail).toBe("b@example.com");

    const without = createSupabaseCheckoutRecoveryOrderPort(
      fakeClient({ order: orderRow({ metadata: {} }), intents: [intentRow()] }),
    );
    const snap = await without.getRecoveryOrder({ orderId: ORDER_ID });
    expect(snap?.customerEmail).toBeNull();
    expect(snap?.customerName).toBeNull();
  });
});
