import type { PromotionRow } from "@openlup/core/promo";
import { COMMERCE_CONTRACT_VERSION, type CreateQuoteResponse, type AcquisitionFinancialPolicy, type CommerceQuoteDiscount } from "../../../pricing/index.js";
import type { CatalogFactsProvenance, CommerceCurrency, CommerceMoney, CommerceQuotePricingComponent, CommerceCodeRejection, CommerceQuoteContext } from "../../../pricing/contracts/index.js";
import type { OrderDraftSummary } from "../../contracts/order.js";
import { acquisitionCheckoutPersistence } from "./_acquisitionPersistence.js";
import { nativeCheckoutPersistence } from "./_checkoutPersistence.js";
import { nativeCheckoutHostPort } from "./_hostPort.js";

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

export interface NativeAcquisitionCheckoutPool {
  connect(): Promise<NativeCheckoutQuery & { release(): void }>;
}
export interface NativeAcquisitionCheckoutOptions {
  regionCode: string;
  financialPolicy: AcquisitionFinancialPolicy<PromotionRow>;
  /** @experimental Trusted definition evaluated for a single one-time discount. Checked only for new drafts. */
  expectedOneTimePromotion?: PromotionRow;
  /** @experimental Require a plain purchase, optionally acknowledging one retired inactive row. */
  requireNoAcquisition?: { promotionId: string; retiredVersion?: string };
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
  return acquisitionCheckoutPersistence(pool, options, (db, check) => nativeCheckoutPersistence(db, check));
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

/**
 * Additive PostgreSQL host port for native checkout order reads, settlement
 * intent lifecycle, client email lookup, and initial-order recurring fence.
 */
export function createPostgresNativeCheckoutHostPort(
  executor: NativeCheckoutQuery,
): PostgresNativeCheckoutHostPort {
  return nativeCheckoutHostPort(executor);
}
