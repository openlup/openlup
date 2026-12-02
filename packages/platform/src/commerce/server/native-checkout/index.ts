import { MAX_CADENCE_DAYS } from "@openlup/core/subscription";
import { z } from "zod";
import type { PromotionRow } from "@openlup/core/promo";
import { selectAcquisitionTerms, assertAcquisitionTermsCapability, AcquisitionTermsError, resolvedAcquisitionTermsSchema,
  createCommerceQuoteSchemas, quoteDiscountSchema, catalogFactsProvenanceSchema, COMMERCE_CONTRACT_VERSION, OFFER_POLICY_V2,
  type CreateQuoteResponse, type AcquisitionFinancialPolicy, type CommerceQuoteDiscount } from "../../../pricing/index.js";
import type { CatalogFactsProvenance, CommerceCurrency, CommerceMoney, CommerceQuotePricingComponent, CommerceCodeRejection, CommerceQuoteContext } from "../../../pricing/contracts/index.js";
import { createPostgresQuoteCustomerEligibility } from "../../../promotions/index.js";
import { commerceIdempotencyKeySchema } from "../../contractPrimitives.js";
import type { OrderDraftSummary } from "../../contracts/order.js";
import { CommerceOrderDraftConflictError, CommerceOrderDraftInvalidResponseError, CommerceOrderDraftPersistenceError } from "../../errors.js";
import { CommerceOrderDraftPriceChangedError, CommerceOrderDraftUnsupportedMoneyError } from "../../orderDraftErrors.js";
import { catalogAdmissionRefusal } from "../catalogAdmissionRefusal.js";
import { catalogAdmissionRefusalMessage } from "../catalogAdmissionRefusalMessage.js";
import { isMixedVatOrderDiscount } from "../mixedVatOrderDiscount.js";

export interface NativeCheckoutQuery {
  query(text: string, values?: unknown[]): Promise<{ rows: Record<string, unknown>[] }>;
}

/**
 * Tax breakdown for a tax-exclusive quote line (`included: false`).
 * @experimental
 */
export interface ExclusiveTaxBreakdown {
  included: false;
  country: string;
  category: string;
  vatRateBps: number;
  legalBasis: string;
  netAmount: CommerceMoney;
  vatAmount: CommerceMoney;
  grossAmount: CommerceMoney;
}

/**
 * Quote line for a tax-exclusive commerce quote.
 * @experimental
 */
export interface ExclusiveQuoteLine {
  sku: string;
  productSlug: string;
  quantity: number;
  unitPriceGross: CommerceMoney;
  lineSubtotalGross: CommerceMoney;
  tax: ExclusiveTaxBreakdown;
  pricingComponents?: CommerceQuotePricingComponent[];
  catalogFacts?: CatalogFactsProvenance;
}

/**
 * Tax-exclusive commerce quote (`taxIncluded: false`) accepted by native checkout persistence.
 * @experimental
 */
export interface ExclusiveCommerceQuote {
  currency: CommerceCurrency;
  taxIncluded: false;
  lines: ExclusiveQuoteLine[];
  discounts: CommerceQuoteDiscount[];
  codeRejections?: CommerceCodeRejection[];
  pricingComponents?: CommerceQuotePricingComponent[];
  context?: CommerceQuoteContext & { taxCalculationId?: string; [key: string]: unknown };
  subtotalGross: CommerceMoney;
  discountTotalGross: CommerceMoney;
  shippingGross?: CommerceMoney;
  shippingDiscountGross?: CommerceMoney;
  totalGross: CommerceMoney;
  netTotal: CommerceMoney;
  taxTotal: CommerceMoney;
}

/**
 * Tax-exclusive quote response accepted by native checkout persistence.
 * @experimental
 */
export interface CreateExclusiveQuoteResponse {
  contractVersion: typeof COMMERCE_CONTRACT_VERSION;
  quote: ExclusiveCommerceQuote;
}

/**
 * Quote snapshot accepted by native checkout draft persistence (tax-inclusive or tax-exclusive).
 * @experimental
 */
export type NativeCheckoutQuoteSnapshot = CreateQuoteResponse | CreateExclusiveQuoteResponse;

export interface NativeCheckoutDraftRequest {
  idempotencyKey: string;
  quoteSnapshot: CreateQuoteResponse;
}

export interface NativeCheckoutDraftResponse {
  contractVersion: typeof COMMERCE_CONTRACT_VERSION;
  orderDraft: OrderDraftSummary<CreateQuoteResponse["quote"], typeof COMMERCE_CONTRACT_VERSION>;
}

/**
 * Tax-exclusive native checkout draft request (`taxIncluded: false`).
 * @experimental
 */
export interface NativeCheckoutExclusiveDraftRequest {
  idempotencyKey: string;
  quoteSnapshot: CreateExclusiveQuoteResponse;
}

/**
 * Tax-exclusive native checkout draft response (`taxIncluded: false`).
 * @experimental
 */
export interface NativeCheckoutExclusiveDraftResponse {
  contractVersion: typeof COMMERCE_CONTRACT_VERSION;
  orderDraft: OrderDraftSummary<CreateExclusiveQuoteResponse["quote"], typeof COMMERCE_CONTRACT_VERSION>;
}

const currencySchema = z.string().regex(/^[A-Z]{3}$/);
const contextSchema = z.object({
  mode: z.enum(["one_time", "subscription"]),
  cadenceDays: z.number().int().positive().max(2_147_483_647).nullable().optional(),
  promoCodes: z.array(z.string().trim().min(1).max(80)).max(20).default([]),
  taxCalculationId: z.guid().optional(),
}).passthrough();
const { createQuoteResponseSchema, quotePricingComponentSchema, quoteCodeRejectionSchema } = createCommerceQuoteSchemas({
  currencySchema,
  productSlugSchema: z.string().trim().min(1),
  contextSchema,
  allowMixedVatRates: true,
});
const exclusiveMoneySchema = z.object({ amountMinor: z.number().int().min(0), currency: currencySchema });
const exclusiveTaxBreakdownSchema = z.object({
  included: z.literal(false),
  country: z.string().regex(/^[A-Z]{2}$/),
  category: z.string().trim().min(1).max(80),
  vatRateBps: z.number().int().min(0).max(10_000),
  legalBasis: z.string().trim().min(1).max(200),
  netAmount: exclusiveMoneySchema,
  vatAmount: exclusiveMoneySchema,
  grossAmount: exclusiveMoneySchema,
}).refine(
  (tax) => tax.netAmount.currency === tax.vatAmount.currency
    && tax.vatAmount.currency === tax.grossAmount.currency
    && tax.netAmount.amountMinor + tax.vatAmount.amountMinor === tax.grossAmount.amountMinor,
  { message: "exclusive tax breakdown must balance" },
);
const exclusiveQuoteLineSchema = z.object({
  sku: z.string().trim().min(1).max(80),
  productSlug: z.string().trim().min(1),
  quantity: z.number().int().min(1).max(99),
  unitPriceGross: exclusiveMoneySchema,
  lineSubtotalGross: exclusiveMoneySchema,
  tax: exclusiveTaxBreakdownSchema,
  pricingComponents: z.array(quotePricingComponentSchema).optional(),
  catalogFacts: catalogFactsProvenanceSchema.optional(),
}).refine(
  (line) => line.unitPriceGross.currency === line.lineSubtotalGross.currency
    && line.lineSubtotalGross.currency === line.tax.grossAmount.currency
    && line.unitPriceGross.amountMinor * line.quantity === line.lineSubtotalGross.amountMinor,
  { message: "exclusive quote line subtotal must match unit price and quantity" },
);
const exclusiveQuoteResponseSchema = z.object({
  contractVersion: z.literal(COMMERCE_CONTRACT_VERSION),
  quote: z.object({
    currency: currencySchema,
    taxIncluded: z.literal(false),
    lines: z.array(exclusiveQuoteLineSchema).min(1).max(50),
    discounts: z.array(quoteDiscountSchema).max(20),
    codeRejections: z.array(quoteCodeRejectionSchema).max(20).optional(),
    pricingComponents: z.array(quotePricingComponentSchema).optional(),
    context: contextSchema.optional(),
    subtotalGross: exclusiveMoneySchema,
    discountTotalGross: exclusiveMoneySchema,
    shippingGross: exclusiveMoneySchema.optional(),
    shippingDiscountGross: exclusiveMoneySchema.optional(),
    totalGross: exclusiveMoneySchema,
    netTotal: exclusiveMoneySchema,
    taxTotal: exclusiveMoneySchema,
  }).refine((quote) => {
    const subtotal = quote.lines.reduce((acc, line) => acc + line.lineSubtotalGross.amountMinor, 0);
    const discountTotal = quote.discountTotalGross.amountMinor;
    const orderDiscountSum = quote.discounts
      .filter((discount) => discount.appliesTo !== "shipping")
      .reduce((acc, discount) => acc + discount.amountOffMinor, 0);
    const shippingDiscountSum = quote.discounts
      .filter((discount) => discount.appliesTo === "shipping")
      .reduce((acc, discount) => acc + discount.amountOffMinor, 0);
    const shippingGross = quote.shippingGross?.amountMinor ?? 0;
    const shippingDiscount = quote.shippingDiscountGross?.amountMinor ?? 0;
    const currencies = [
      ...quote.lines.flatMap((line) => [line.unitPriceGross.currency, line.lineSubtotalGross.currency, line.tax.netAmount.currency, line.tax.vatAmount.currency, line.tax.grossAmount.currency]),
      quote.subtotalGross.currency,
      quote.discountTotalGross.currency,
      ...(quote.shippingGross ? [quote.shippingGross.currency] : []),
      ...(quote.shippingDiscountGross ? [quote.shippingDiscountGross.currency] : []),
      quote.totalGross.currency,
      quote.netTotal.currency,
      quote.taxTotal.currency,
    ];
    return currencies.every((c) => c === quote.currency)
      && quote.subtotalGross.amountMinor === subtotal
      && discountTotal >= 0
      && discountTotal <= subtotal
      && orderDiscountSum === discountTotal
      && shippingGross >= 0
      && shippingDiscount >= 0
      && shippingDiscount <= shippingGross
      && shippingDiscountSum === shippingDiscount
      && quote.netTotal.amountMinor === subtotal - discountTotal + shippingGross - shippingDiscount
      && quote.taxTotal.amountMinor >= 0
      && quote.totalGross.amountMinor === quote.netTotal.amountMinor + quote.taxTotal.amountMinor;
  }, { message: "exclusive quote totals must balance" }),
}).strict();
const anyQuoteResponseSchema = z.union([createQuoteResponseSchema, exclusiveQuoteResponseSchema]);
const requestSchema = z.object({
  idempotencyKey: commerceIdempotencyKeySchema,
  quoteSnapshot: anyQuoteResponseSchema,
}).strict();
const exclusiveRequestSchema = z.object({
  idempotencyKey: commerceIdempotencyKeySchema,
  quoteSnapshot: exclusiveQuoteResponseSchema,
}).strict();
const clientIdSchema = z.guid().nullable();
const responseSchema = z.object({
  contractVersion: z.literal(COMMERCE_CONTRACT_VERSION),
  orderDraft: z.object({
    orderId: z.string().regex(/^order_[0-9a-f-]{36}$/),
    status: z.literal("draft"),
    paymentStatus: z.literal("not_started"),
    idempotencyKey: commerceIdempotencyKeySchema,
    quoteSnapshot: anyQuoteResponseSchema,
    replayed: z.boolean(),
  }),
});
const exclusiveResponseSchema = z.object({
  contractVersion: z.literal(COMMERCE_CONTRACT_VERSION),
  orderDraft: z.object({
    orderId: z.string().regex(/^order_[0-9a-f-]{36}$/),
    status: z.literal("draft"),
    paymentStatus: z.literal("not_started"),
    idempotencyKey: commerceIdempotencyKeySchema,
    quoteSnapshot: exclusiveQuoteResponseSchema,
    replayed: z.boolean(),
  }),
});

/**
 * qualified-v2 order persistence only. Bind a restricted runtime executor;
 * supply the server-produced quote and route-authorized client out of band.
 * Changed requests refuse without superseding or dispatching a payment.
 */
export function createPostgresNativeCheckoutPersistence(
  executor: NativeCheckoutQuery,
): {
  createOrderDraft(
    request: NativeCheckoutDraftRequest,
    options?: { clientId?: string | null },
  ): Promise<NativeCheckoutDraftResponse>;
  /** @experimental */
  createExclusiveOrderDraft(
    request: NativeCheckoutExclusiveDraftRequest,
    options?: { clientId?: string | null },
  ): Promise<NativeCheckoutExclusiveDraftResponse>;
} {
  return nativeCheckoutPersistence(executor);
}

function nativeCheckoutPersistence(executor: NativeCheckoutQuery,
  checkAcquisition?: (input: z.infer<typeof requestSchema>, clientId: string | null) => Promise<void>) {
  async function persistOrderDraft(
    input: z.infer<typeof requestSchema>,
    options?: { clientId?: string | null },
  ): Promise<unknown> {
      const clientId = clientIdSchema.parse(options?.clientId ?? null);
      const { quote } = input.quoteSnapshot;
      // The promoted draft writer would store this quote with different money; refuse before any read or write.
      if (isMixedVatOrderDiscount(quote)) throw new CommerceOrderDraftUnsupportedMoneyError("mixed_vat_order_discount_unsupported");
      const draft = {
        contractVersion: COMMERCE_CONTRACT_VERSION,
        source: "commerce.order_draft.bff.v0",
        status: "draft",
        paymentStatus: "not_started",
        currency: quote.currency,
        taxIncluded: quote.taxIncluded,
        lines: quote.lines,
        discounts: quote.discounts,
        context: quote.context,
        totals: {
          subtotalGross: quote.subtotalGross,
          discountTotalGross: quote.discountTotalGross,
          shippingGross: quote.shippingGross,
          shippingDiscountGross: quote.shippingDiscountGross,
          totalGross: quote.totalGross,
          netTotal: quote.netTotal,
          taxTotal: quote.taxTotal,
        },
      };
      let response: unknown;
      try {
        // The writer authenticates original receipts against the exact snapshots and owner.
        const prior = await executor.query("SELECT 1 FROM public.commerce_order_draft_receipts WHERE idempotency_key=$1", [input.idempotencyKey]);
        if (!prior.rows.length) {
          const cadenceDays = quote.context?.cadenceDays;
          if (typeof cadenceDays === "number" && cadenceDays > MAX_CADENCE_DAYS) {
            throw new CommerceOrderDraftPersistenceError(
              `Choose a subscription cadence from 1..${MAX_CADENCE_DAYS} days for a new order draft`,
              { reason: "cadence_limit_exceeded", cadenceDays, maximumCadenceDays: MAX_CADENCE_DAYS });
          }
          await checkAcquisition?.(input, clientId);
        }
        // Serialize JSON explicitly: pg treats an unencoded JS array as a
        // PostgreSQL array, not JSON. No gateway or driver coercion is assumed.
        const result = await executor.query(`SELECT public.commerce_create_promoted_order_draft_with_outbox(
          $1::text, $2::jsonb, $3::jsonb, $4::uuid) AS response`,
        [input.idempotencyKey, JSON.stringify(input.quoteSnapshot), JSON.stringify(draft), clientId]);
        response = result.rows[0]?.response;
      } catch (error) {
        if (error instanceof CommerceOrderDraftPersistenceError || error instanceof AcquisitionTermsError
          || (error instanceof Error && error.message === "acquisition_terms_changed")) throw error;
        const reason = catalogAdmissionRefusal(error);
        if (reason) throw new CommerceOrderDraftPersistenceError(catalogAdmissionRefusalMessage(reason), { reason });
        const { code, message } = (error && typeof error === "object" ? error : {}) as { code?: string; message?: string };
        if (code === "23505" || code === "40001") {
          throw new CommerceOrderDraftConflictError(undefined, { code });
        }
        if (message?.includes("commerce_order_draft_catalog_price_changed")) {
          throw new CommerceOrderDraftPriceChangedError("Commerce catalog price changed", { code });
        }
        if (message?.includes("commerce_promoted_net_shipping_unsupported")) {
          throw new CommerceOrderDraftUnsupportedMoneyError("net_shipping_unsupported");
        }
        if (message?.includes("commerce_promotion_line_allocation_unsupported")) {
          throw new CommerceOrderDraftUnsupportedMoneyError("line_promotion_unsupported");
        }
        if (message?.includes("commerce_zero_payable_order_unsupported")) {
          throw new CommerceOrderDraftUnsupportedMoneyError("zero_payable_unsupported");
        }
        throw new CommerceOrderDraftPersistenceError(undefined, { code });
      }
      return response;
  }
  async function createOrderDraft(
    request: NativeCheckoutDraftRequest,
    options?: { clientId?: string | null },
  ): Promise<NativeCheckoutDraftResponse> {
    const input = requestSchema.parse(request);
    const response = await persistOrderDraft(input, options);
    const parsed = responseSchema.safeParse(response);
    if (!parsed.success) throw new CommerceOrderDraftInvalidResponseError();
    return parsed.data as NativeCheckoutDraftResponse;
  }
  async function createExclusiveOrderDraft(
    request: NativeCheckoutExclusiveDraftRequest,
    options?: { clientId?: string | null },
  ): Promise<NativeCheckoutExclusiveDraftResponse> {
    const input = exclusiveRequestSchema.parse(request);
    const response = await persistOrderDraft(input, options);
    const parsed = exclusiveResponseSchema.safeParse(response);
    if (!parsed.success) throw new CommerceOrderDraftInvalidResponseError();
    return parsed.data as NativeCheckoutExclusiveDraftResponse;
  }
  return { createOrderDraft, createExclusiveOrderDraft };
}

export interface NativeAcquisitionCheckoutPool {
  connect(): Promise<NativeCheckoutQuery & { release(): void }>;
}
export interface NativeAcquisitionCheckoutOptions {
  regionCode: string;
  financialPolicy: AcquisitionFinancialPolicy<PromotionRow>;
  /** Host-owned semantic labels, in addition to the saved family IDs. */
  isAcquisitionDiscount(discount: CommerceQuoteDiscount): boolean;
}

/** Server-produced quotes only. Owns one READ COMMITTED transaction through draft
 * commit; host authorization and quote acceptance precede this boundary. */
export function createPostgresAcquisitionCheckoutPersistence(pool: NativeAcquisitionCheckoutPool, options: NativeAcquisitionCheckoutOptions): {
  createOrderDraft(
    request: NativeCheckoutDraftRequest,
    identity?: { clientId?: string | null },
  ): Promise<NativeCheckoutDraftResponse>;
  /** @experimental */
  createExclusiveOrderDraft(
    request: NativeCheckoutExclusiveDraftRequest,
    identity?: { clientId?: string | null },
  ): Promise<NativeCheckoutExclusiveDraftResponse>;
} {
  const runInTransaction = async <T>(
    idempotencyKey: string,
    execute: (persistence: ReturnType<typeof nativeCheckoutPersistence>) => Promise<T>,
  ): Promise<T> => {
      const db = await pool.connect();
      let discard = false;
      try {
        await db.query("BEGIN ISOLATION LEVEL READ COMMITTED");
        const key = commerceIdempotencyKeySchema.parse(idempotencyKey);
        await db.query("SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended($1::text, 0))", [key]);
        const persistence = nativeCheckoutPersistence(db, async (input, clientId) => {
          const context = input.quoteSnapshot.quote.context;
          if (context?.mode !== "subscription") return;
          const policy = options.financialPolicy;
          const read = async () => (await db.query('SELECT promotion_id,definition,active FROM public.commerce_promotion_definitions ORDER BY promotion_id COLLATE "C"')).rows;
          const scoped = (row: Record<string, unknown>) => {
            const definition = row.definition as PromotionRow;
            return policy.facts(definition).regionCodes.includes(options.regionCode)
              && (policy.facts(definition).metadataPresent || policy.classify(definition).canonicalRow);
          };
          const before = (await read()).filter(scoped);
          if (before.length > 0) {
            await db.query(
              'WITH ordered AS MATERIALIZED (SELECT promotion_id FROM unnest($1::text[]) AS ids(promotion_id) ORDER BY promotion_id COLLATE "C") SELECT locked.* FROM ordered CROSS JOIN LATERAL public.commerce_promotion_lock_definition(ordered.promotion_id) AS locked',
              [before.map(row => row.promotion_id)],
            );
          }
          const current = (await read()).filter(scoped);
          const changed = () => { throw new Error("acquisition_terms_changed"); };
          if (JSON.stringify(current.map(row => row.promotion_id)) !== JSON.stringify(before.map(row => row.promotion_id))) changed();
          const { discounts } = input.quoteSnapshot.quote;
          const candidate = context.acquisitionTerms;
          type StarterMarker = { delivery2?: { discountBps?: unknown } };
          const renewalTerms = context.starterRenewalTerms as { starterPack?: unknown } | null | undefined;
          const starterMarkers = ([context.starterPack, renewalTerms?.starterPack] as (StarterMarker | null | undefined)[])
            .filter(marker => marker != null);
          const hasStarterMarker = starterMarkers.length > 0;
          const hasGrant = discounts.some(discount => options.isAcquisitionDiscount(discount)
            || current.some(row => row.promotion_id === discount.promotionId));
          const paid = await createPostgresQuoteCustomerEligibility(db).hasPaidSubscription(clientId);
          const configured = current.some(row => policy.facts(row.definition as PromotionRow).metadataPresent);
          if (!(candidate === undefined && (!hasStarterMarker && !hasGrant && paid || !configured))) {
            const now = (await db.query("SELECT clock_timestamp()::text AS instant")).rows[0]!.instant;
            const rows = current.map(row => ({ ...(row.definition as PromotionRow),
              status: row.active ? (row.definition as PromotionRow).status : "paused" }));
            const selected = selectAcquisitionTerms(rows, String(now), options.regionCode, policy);
            if (!selected && configured) {
              throw new AcquisitionTermsError("acquisition_terms_not_effective");
            }
            if (selected) {
              const pricing = context.pricingPolicy as { offerPolicyVersion?: unknown; promotionEngineVersion?: unknown } | undefined;
              assertAcquisitionTermsCapability(selected, context.acquisitionCapability, pricing?.promotionEngineVersion);
              if (selected.kind === "v2_standalone" && pricing?.offerPolicyVersion !== OFFER_POLICY_V2) changed();
              if (!(candidate === undefined && selected.kind === "legacy_pair")) {
                const parsed = resolvedAcquisitionTermsSchema.safeParse(candidate);
                if (!parsed.success) changed();
                else if (Object.entries(selected.terms).some(([key, value]) => parsed.data[key as keyof typeof parsed.data] !== value)) changed();
              }
              if (starterMarkers.some(marker => marker.delivery2?.discountBps !== selected.terms.delivery2DiscountBps)) changed();
            } else if (candidate !== undefined || hasStarterMarker || hasGrant) changed();
          }
        });
        const result = await execute(persistence);
        await db.query("COMMIT");
        return result;
      } catch (error) {
        try {
          await db.query("ROLLBACK");
        } catch {
          discard = true;
        }
        throw error;
      } finally {
        (db.release as (err?: Error | boolean) => void)(discard);
      }
  }
  return {
    createOrderDraft(request, identity) {
      return runInTransaction(request.idempotencyKey, (persistence) => persistence.createOrderDraft(request, identity));
    },
    createExclusiveOrderDraft(request, identity) {
      return runInTransaction(request.idempotencyKey, (persistence) => persistence.createExclusiveOrderDraft(request, identity));
    },
  };
}

export interface NativeCheckoutOrderRow {
  id: string;
  client_id: string;
  status: string;
  total_amount_minor: number | string;
  currency_code: string;
  metadata: Record<string, unknown>;
  created_at: string | Date;
  recreated_from_order_id: string | null;
}

export interface NativeCheckoutOrderItemRow {
  id: string;
  sku_id: string;
  quantity: number;
}

export interface NativeCheckoutPriorDraftOrderRow {
  id: string;
  status: string;
  total_amount_minor: number | string;
  currency_code: string;
  snapshot: unknown;
  completed: boolean;
}

export interface NativeCheckoutSettlementIntentRow {
  id: string;
  status: string;
  external_ref: string | null;
}

export interface PostgresNativeCheckoutHostPort {
  readOrder(orderId: string): Promise<NativeCheckoutOrderRow | null>;
  readOrderItems(orderId: string): Promise<NativeCheckoutOrderItemRow[]>;
  readPriorDraftOrder(input: {
    idempotencyKey: string;
    clientId: string | null;
    email: string;
    channelKey: string;
  }): Promise<NativeCheckoutPriorDraftOrderRow | null>;
  openSettlementIntent(input: {
    idempotencyKey: string;
    orderId: string;
    channelKey: string;
    amountMinor: number;
    currency: string;
    metadataJson?: string;
    now: string;
  }): Promise<void>;
  readSettlementIntent(input: {
    orderId: string;
    channelKey: string;
  }): Promise<NativeCheckoutSettlementIntentRow | null>;
  readClientEmail(input: {
    clientId: string;
    principalId: string;
  }): Promise<string | null>;
  isInitialCheckoutOrder(orderId: string): Promise<boolean>;
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/**
 * Additive PostgreSQL host port for native checkout order reads, settlement
 * intent lifecycle, client email lookup, and initial-order recurring fence.
 */
export function createPostgresNativeCheckoutHostPort(
  executor: NativeCheckoutQuery,
): PostgresNativeCheckoutHostPort {
  return {
    async readOrder(orderId) {
      if (!UUID_PATTERN.test(orderId)) return null;
      const row = (await executor.query(
        `SELECT id,client_id,status,total_amount_minor,currency_code,metadata,created_at,recreated_from_order_id
         FROM public.commerce_orders WHERE id=$1`,
        [orderId],
      )).rows[0];
      return (row as unknown as NativeCheckoutOrderRow | undefined) ?? null;
    },
    async readOrderItems(orderId) {
      const result = await executor.query(
        "SELECT id,sku_id,quantity FROM public.commerce_order_items WHERE order_id=$1 ORDER BY line_ordinal",
        [orderId],
      );
      return result.rows as unknown as NativeCheckoutOrderItemRow[];
    },
    async readPriorDraftOrder(input) {
      const row = (await executor.query(
        `SELECT o.id,o.status,o.total_amount_minor,o.currency_code,o.metadata->'quoteSnapshot' AS snapshot,
           EXISTS(SELECT 1 FROM public.commerce_settlement_intents i WHERE i.order_id=o.id AND i.channel_key=$4) AS completed
         FROM public.commerce_order_draft_receipts r
         JOIN public.commerce_orders o ON o.id=r.order_id
         JOIN public.clients c ON c.id=o.client_id
         WHERE r.idempotency_key=$1 AND ($2::uuid IS NOT NULL AND c.id=$2 OR $2::uuid IS NULL AND lower(btrim(c.email))=$3)`,
        [input.idempotencyKey, input.clientId, input.email, input.channelKey],
      )).rows[0];
      return (row as unknown as NativeCheckoutPriorDraftOrderRow | undefined) ?? null;
    },
    async openSettlementIntent(input) {
      await executor.query(
        "SELECT public.commerce_open_settlement_intent($1,$2::uuid,$3,$4::bigint,$5,$6::jsonb,$7::timestamptz)",
        [
          input.idempotencyKey,
          input.orderId,
          input.channelKey,
          input.amountMinor,
          input.currency,
          input.metadataJson ?? "{}",
          input.now,
        ],
      );
    },
    async readSettlementIntent(input) {
      const row = (await executor.query(
        "SELECT id,status,external_ref FROM public.commerce_settlement_intents WHERE order_id=$1 AND channel_key=$2",
        [input.orderId, input.channelKey],
      )).rows[0];
      return (row as unknown as NativeCheckoutSettlementIntentRow | undefined) ?? null;
    },
    async readClientEmail(input) {
      const row = (await executor.query(
        "SELECT email FROM public.clients WHERE id=$1 AND principal_id=$2",
        [input.clientId, input.principalId],
      )).rows[0];
      return typeof row?.email === "string" ? row.email : null;
    },
    async isInitialCheckoutOrder(orderId) {
      if (!UUID_PATTERN.test(orderId)) return false;
      const row = (await executor.query(
        `SELECT NOT (
           EXISTS (SELECT 1 FROM public.subscription_cycles cycle
             JOIN public.subscription_renewal_operations operation ON operation.id=cycle.renewal_operation_id
             WHERE cycle.id=orders.subscription_cycle_id)
           OR EXISTS (SELECT 1 FROM public.subscription_retry_obligations obligation
             WHERE obligation.order_id=orders.id OR obligation.cycle_id=orders.subscription_cycle_id)
           OR EXISTS (SELECT 1 FROM public.subscription_dunning_cases cases
             WHERE cases.cycle_id=orders.subscription_cycle_id)
         ) AS initial_checkout FROM public.commerce_orders orders WHERE orders.id=$1::uuid`,
        [orderId],
      )).rows[0];
      return row?.initial_checkout === true;
    },
  };
}
