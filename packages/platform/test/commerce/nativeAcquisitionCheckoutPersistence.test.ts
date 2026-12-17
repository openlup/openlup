import type { PromotionRow } from "@openlup/core/promo";
import { describe, expect, it, vi } from "vitest";
import { ACQUISITION_TERMS_CAPABILITY } from "../../src/pricing/index.js";
import {
  createPostgresAcquisitionCheckoutPersistence,
  type NativeAcquisitionCheckoutOptions,
  type NativeAcquisitionCheckoutPool,
  type NativeCheckoutDraftRequest,
} from "../../src/commerce/server/native-checkout/index.js";

const ORDER_ID = "order_11111111-1111-4111-8111-111111111111";
const CLIENT_ID = "22222222-2222-4222-8222-222222222222";
const CURRENCY = "XXX";

const policy: NativeAcquisitionCheckoutOptions["financialPolicy"] = {
  facts: row => ({
    id: row.id,
    active: row.status === "active",
    regionCodes: row.region_availability,
    validFrom: row.valid_from,
    validTo: row.valid_to,
    mirrorOf: null,
    metadataPresent: Object.hasOwn(row.applies_to_payload, "acquisitionTerms"),
    metadata: row.applies_to_payload.acquisitionTerms,
  }),
  classify: row => ({
    baselineLegacy: false,
    target: row.eligibility.first_subscription_purchase === true,
    canonicalRow: row.eligibility.first_subscription_purchase === true,
    unconfiguredLegacyEligible: false,
  }),
  validateMetadata: () => {},
  pairMatches: () => false,
  initialDiscountBps: row => row.discount_value * 100,
  unconfiguredTerms: () => { throw new Error("unexpected unconfigured terms"); },
};

function makePromotionRow(
  id: string,
  status: "active" | "paused" = "active",
): { promotion_id: string; definition: PromotionRow; active: boolean } {
  return {
    promotion_id: id,
    active: status === "active",
    definition: {
      id,
      name: `Acquisition ${id}`,
      code: null,
      status,
      trigger_type: "automatic",
      discount_type: "percentage",
      discount_value: 20,
      applies_to_kind: "order_total",
      applies_to_payload: {
        cart_mode: "subscription",
        acquisitionTerms: {
          schemaVersion: "subscription-acquisition.v1",
          revision: "unit-acquisition-v1",
          delivery2DiscountBps: 1000,
        },
      },
      eligibility: { first_subscription_purchase: true },
      stacking_rule: "exclusive",
      valid_from: "2020-01-01T00:00:00.000Z",
      valid_to: null,
      region_availability: ["ZZ"],
      redemption_limit_global: null,
      redemption_limit_per_customer: 1,
    },
  };
}

function makeSubscriptionRequest(): NativeCheckoutDraftRequest {
  const money = (amountMinor: number) => ({ amountMinor, currency: CURRENCY });
  const gross = money(10_000);
  const zero = money(0);
  return {
    idempotencyKey: "draft-unit-0001",
    quoteSnapshot: {
      contractVersion: "commerce.v0",
      quote: {
        currency: CURRENCY,
        taxIncluded: true,
        context: {
          mode: "subscription",
          cadenceDays: 30,
          promoCodes: [],
          pricingPolicy: {
            offerPolicyVersion: "commerce.offer-policy.v2",
            promotionEngineVersion: "promotion-engine.v2",
          },
          acquisitionCapability: ACQUISITION_TERMS_CAPABILITY,
          acquisitionTerms: {
            schemaVersion: "subscription-acquisition.v1",
            revision: "unit-acquisition-v1",
            initialDiscountBps: 2000,
            delivery2DiscountBps: 1000,
            effectiveFrom: "2020-01-01T00:00:00.000Z",
            effectiveTo: null,
            sourcePromotionId: "promo-a",
          },
        },
        lines: [{
          sku: "SKU-UNIT-1",
          productSlug: "sku-unit-1",
          quantity: 1,
          unitPriceGross: gross,
          lineSubtotalGross: gross,
          tax: {
            included: true,
            country: "ZZ",
            category: "standard",
            legalBasis: "Unit",
            vatRateBps: 0,
            netAmount: gross,
            vatAmount: zero,
            grossAmount: gross,
          },
        }],
        discounts: [],
        subtotalGross: gross,
        discountTotalGross: zero,
        shippingGross: zero,
        shippingDiscountGross: zero,
        totalGross: gross,
        netTotal: gross,
        taxTotal: zero,
      },
    },
  };
}

function createStubPool(options: {
  promotions?: Array<{ promotion_id: string; definition: PromotionRow; active: boolean }>;
  failOn?: string;
  failRollback?: boolean;
}) {
  const queries: Array<{ text: string; values?: unknown[] }> = [];
  const release = vi.fn();
  const request = makeSubscriptionRequest();
  const pool: NativeAcquisitionCheckoutPool = {
    async connect() {
      return {
        async query(text: string, values?: unknown[]) {
          queries.push({ text, values });
          if (options.failRollback && text === "ROLLBACK") {
            throw new Error("rollback failed");
          }
          if (options.failOn && text.includes(options.failOn)) {
            throw new Error(`boom on ${options.failOn}`);
          }
          if (text.includes("commerce_order_draft_receipts")) return { rows: [] };
          if (text.includes("FROM public.commerce_promotion_definitions")) return { rows: options.promotions ?? [] };
          if (text.includes("commerce_promotion_lock_definition")) return { rows: [] };
          if (text.includes("commerce_promotion_paid_order_counts")) return { rows: [{ result: false }] };
          if (text.includes("clock_timestamp")) return { rows: [{ instant: "2026-06-01T00:00:00.000Z" }] };
          if (text.includes("commerce_create_promoted_order_draft_with_outbox")) {
            return {
              rows: [{
                response: {
                  contractVersion: "commerce.v0",
                  orderDraft: {
                    orderId: ORDER_ID,
                    status: "draft",
                    paymentStatus: "not_started",
                    idempotencyKey: request.idempotencyKey,
                    quoteSnapshot: request.quoteSnapshot,
                    replayed: false,
                  },
                },
              }],
            };
          }
          return { rows: [] };
        },
        release,
      };
    },
  };
  return { pool, queries, release, request };
}

describe("createPostgresAcquisitionCheckoutPersistence", () => {
  it("releases with discard=false when ROLLBACK succeeds and discard=true when ROLLBACK rejects", async () => {
    const ok = createStubPool({ failOn: "pg_advisory_xact_lock", failRollback: false });
    const okPersistence = createPostgresAcquisitionCheckoutPersistence(ok.pool, {
      regionCode: "ZZ",
      financialPolicy: policy,
      isAcquisitionDiscount: () => false,
    });
    await expect(okPersistence.createOrderDraft(ok.request, { clientId: CLIENT_ID }))
      .rejects.toThrow("boom on pg_advisory_xact_lock");
    expect(ok.queries.at(-1)?.text).toBe("ROLLBACK");
    expect(ok.release).toHaveBeenCalledOnce();
    expect(ok.release).toHaveBeenCalledWith(false);

    const poisoned = createStubPool({ failOn: "pg_advisory_xact_lock", failRollback: true });
    const poisonedPersistence = createPostgresAcquisitionCheckoutPersistence(poisoned.pool, {
      regionCode: "ZZ",
      financialPolicy: policy,
      isAcquisitionDiscount: () => false,
    });
    await expect(poisonedPersistence.createOrderDraft(poisoned.request, { clientId: CLIENT_ID }))
      .rejects.toThrow("boom on pg_advisory_xact_lock");
    expect(poisoned.queries.at(-1)?.text).toBe("ROLLBACK");
    expect(poisoned.release).toHaveBeenCalledOnce();
    expect(poisoned.release).toHaveBeenCalledWith(true);
  });

  it("orders promotion reads with COLLATE \"C\" and protects an empty scope without row locks", async () => {
    const stub = createStubPool({ promotions: [] });
    const request = makeSubscriptionRequest();
    delete (request.quoteSnapshot.quote.context as Record<string, unknown>).acquisitionTerms;
    const persistence = createPostgresAcquisitionCheckoutPersistence(stub.pool, {
      regionCode: "ZZ",
      financialPolicy: policy,
      isAcquisitionDiscount: () => false,
    });

    await expect(persistence.createOrderDraft(request, { clientId: CLIENT_ID }))
      .resolves.toMatchObject({ orderDraft: { orderId: ORDER_ID } });

    const reads = stub.queries.filter(q => q.text.includes("FROM public.commerce_promotion_definitions"));
    expect(reads).toHaveLength(2);
    const guard = stub.queries.findIndex(q => q.text.includes("commerce_lock_promotion_scope"));
    expect(guard).toBeGreaterThan(stub.queries.indexOf(reads[0]!));
    expect(guard).toBeLessThan(stub.queries.indexOf(reads[1]!));
    for (const read of reads) {
      expect(read.text).toContain('ORDER BY promotion_id COLLATE "C"');
    }
    const locks = stub.queries.filter(q => q.text.includes("commerce_promotion_lock_definition"));
    expect(locks).toHaveLength(0);
    expect(stub.release).toHaveBeenCalledOnce();
    expect(stub.release).toHaveBeenCalledWith(false);
  });

  it("locks ordinary discounts before protecting the campaign set and rolls back on helper failure", async () => {
    const stub = createStubPool({ promotions: [makePromotionRow("promo-a")], failOn: "commerce_lock_promotion_scope" });
    const port = createPostgresAcquisitionCheckoutPersistence(stub.pool, {
      regionCode: "ZZ", financialPolicy: policy, isAcquisitionDiscount: () => false,
    });
    const request = makeSubscriptionRequest();
    const discount = { promotionId: "ordinary", appliesTo: "order_total" as const, amountOffMinor: 5, reasonCode: "ordinary" };
    Object.assign(request.quoteSnapshot.quote, {
      discounts: [discount, { ...discount, promotionId: "promo-a" }],
      discountTotalGross: { amountMinor: 10, currency: CURRENCY },
      totalGross: { amountMinor: 9990, currency: CURRENCY },
      netTotal: { amountMinor: 9990, currency: CURRENCY },
    });
    await expect(port.createOrderDraft(request, { clientId: CLIENT_ID })).rejects.toMatchObject({
      name: "CommerceOrderDraftPersistenceError",
    });
    expect(stub.queries.find(q => q.text.includes("commerce_promotion_lock_definition"))?.values)
      .toEqual([["promo-a", "ordinary"]]);
    expect(stub.queries.at(-2)?.text).toContain("commerce_lock_promotion_scope");
    expect(stub.queries.at(-1)?.text).toBe("ROLLBACK");
  });

  it("batches promotion locks into a single COLLATE \"C\" query for 1 and multiple promotions", async () => {
    const single = createStubPool({ promotions: [makePromotionRow("promo-a")] });
    const singlePersistence = createPostgresAcquisitionCheckoutPersistence(single.pool, {
      regionCode: "ZZ",
      financialPolicy: policy,
      isAcquisitionDiscount: () => false,
    });
    await expect(singlePersistence.createOrderDraft(single.request, { clientId: CLIENT_ID }))
      .resolves.toMatchObject({ orderDraft: { orderId: ORDER_ID } });
    const singleLocks = single.queries.filter(q => q.text.includes("commerce_promotion_lock_definition"));
    expect(singleLocks).toHaveLength(1);
    expect(singleLocks[0]?.text).toContain('ORDER BY promotion_id COLLATE "C"');
    expect(singleLocks[0]?.values).toEqual([["promo-a"]]);

    const multi = createStubPool({
      promotions: [
        makePromotionRow("promo-A", "paused"),
        makePromotionRow("promo-a", "active"),
        makePromotionRow("promo-b", "paused"),
      ],
    });
    const multiPersistence = createPostgresAcquisitionCheckoutPersistence(multi.pool, {
      regionCode: "ZZ",
      financialPolicy: policy,
      isAcquisitionDiscount: () => false,
    });
    await expect(multiPersistence.createOrderDraft(multi.request, { clientId: CLIENT_ID }))
      .resolves.toMatchObject({ orderDraft: { orderId: ORDER_ID } });
    const multiLocks = multi.queries.filter(q => q.text.includes("commerce_promotion_lock_definition"));
    expect(multiLocks).toHaveLength(1);
    expect(multiLocks[0]?.text).toContain('ORDER BY promotion_id COLLATE "C"');
    expect(multiLocks[0]?.text).toContain("unnest($1::text[])");
    expect(multiLocks[0]?.values).toEqual([["promo-A", "promo-a", "promo-b"]]);
    expect(multi.release).toHaveBeenCalledOnce();
    expect(multi.release).toHaveBeenCalledWith(false);
  });
});
