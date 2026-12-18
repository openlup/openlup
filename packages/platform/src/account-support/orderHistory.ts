import { currentParcelPerOrder, rowsForParcel } from "@openlup/core/fulfillment";
import {
  deriveOrderMoney,
  customerSafeEvidenceToken,
  customerStepForTerminalOrder,
  customerStepFromTimedSignals,
  resolveProviderExceptionRecovery
} from "../commerce/index.js";
import type {
  CanonicalOrderMoney,
  CanonicalOrderMoneyLine,
  OrderMoneyHeaderRow,
  OrderMoneyItemRow,
  ReleasedProviderExceptionHold,
  ResolvedProviderExceptionRecovery
} from "../commerce/contracts/index.js";
import { resolveDeliverySelectionEvidence, summarizeDeliverySelection } from "../shipping/index.js";
import type {
  AccountOrderSummary,
  AccountOrderDetailResponse,
  AccountOrderList,
  AccountOrderLine,
  AccountFulfillmentSummary,
  AccountInvoiceSummary,
  AccountInvoiceDocument
} from "./contracts/account.js";

export const CUSTOMER_ORDERS_CONTRACT_VERSION = "customer.orders.v2" as const;
export type CustomerOrderHistoryRow = Record<string, unknown>;
type Row = CustomerOrderHistoryRow;
type Tracking = Pick<AccountOrderSummary, "trackingReferences"
  | "trackingNumbers"
  | "trackingNumber"
  | "trackingUrl"
  | "carrierKind"
  | "service"
  | "trackingTimeline">;

export interface CustomerOrderCursorPageInput {
  limit?: number;
  cursor?: string | null;
  statusFilter?: string;
  hiddenStatuses?: readonly string[];
}

export interface CustomerOrderCursorPage extends AccountOrderList {
  nextCursor: string | null;
  totalCount: number;
}

export interface CustomerOrderHistoryReadStore {
  readCustomerOrders(clientId: string, hiddenStatuses: readonly string[], limit: number): Promise<Row[]>;
  readCustomerOrdersPage?(
    clientId: string,
    input: { hiddenStatuses: readonly string[]; limit: number; cursor?: { createdAt: string; id: string } | null; statusFilter?: string },
  ): Promise<{ rows: Row[]; nextCursor: string | null; totalCount: number }>;
  readPaidActivationGaps?(orderIds: string[]): Promise<Map<string, { orderId: string; paidAt: string | null }>>;
  readCustomerOrder(clientId: string, orderId: string): Promise<Row | null>;
  readOrderLines(orderId: string): Promise<Row[]>;
  readPaymentStatuses(orderIds: string[]): Promise<Map<string, string>>;
  readFulfillments(clientId: string, orderIds: string[]): Promise<Row[]>;
  readTracking(orderIds: string[]): Promise<Map<string, Row[]>>;
  readFulfillmentOperations(orderIds: string[]): Promise<Map<string, Row[]>>;
  readStatusEvidence(orderIds: string[]): Promise<Map<string, Row[]>>;
  readReleasedProviderExceptionHolds(orderIds: string[]): Promise<Map<string, ReleasedProviderExceptionHold[]>>;
  readReleasedProviderExceptionEvidence(holds: Map<string, ReleasedProviderExceptionHold[]>): Promise<Map<string, Row[]>>;
  readActiveHoldOrderIds(orderIds: string[]): Promise<Set<string>>;
  readInvoiceSummaries(
    orderIds: string[]
  ): Promise<
    Map<string, { invoice: AccountInvoiceSummary | null; invoiceDocuments: AccountInvoiceDocument[] }>
  >;
}

/** Catalogue/captured-label policy is injected in its entirety, including private extension keys. */
export interface CustomerOrderLinePresentationPort {
  display(row: Row): Pick<AccountOrderLine, "title" | "variantName" | "productSlug" | "displayLabel" | "accentColor">;
}

export interface CustomerOrderHistoryProjectionPort {
  automaticHoldSource: string;
  automaticReleaseSource: string;
  orderReference(orderId: string): string;
  fulfillmentEvidence(input: {
    trackingRefs: Row[];
    statusEvidenceRows: Row[];
    operationRows: Row[];
    recovery?: ResolvedProviderExceptionRecovery
  }): Tracking;
  presentation: CustomerOrderLinePresentationPort;
}

const UUID_CURSOR_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;

export function encodeCustomerOrderCursor(row: { createdAt: string; id: string }): string {
  return Buffer.from(JSON.stringify({ createdAt: row.createdAt, id: row.id }), "utf8").toString("base64url");
}

export function decodeCustomerOrderCursor(cursor: string | null | undefined): { createdAt: string; id: string } | null {
  if (!cursor || cursor.length > 256) return null;
  try {
    const parsed = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8")) as { createdAt?: unknown; id?: unknown };
    if (
      typeof parsed.createdAt !== "string"
      || !Number.isFinite(Date.parse(parsed.createdAt))
      || typeof parsed.id !== "string"
      || !UUID_CURSOR_RE.test(parsed.id)
    ) {
      return null;
    }
    return { createdAt: parsed.createdAt, id: parsed.id };
  } catch {
    return null;
  }
}

export async function readCustomerOrderSummaries(
  store: CustomerOrderHistoryReadStore,
  clientId: string,
  limit: number,
  projection: CustomerOrderHistoryProjectionPort
): Promise<AccountOrderList> {
  const rows = await store.readCustomerOrders(clientId, ["cancelled", "expired"], limit);
  const maps = await companions(store, clientId, rows.map(row => text(row.id)), projection);
  return {
    contractVersion: CUSTOMER_ORDERS_CONTRACT_VERSION,
    orders: rows.map(row => summary(row, maps, projection))
  };
}

// Native exclusive prices are net. Reconcile merchandise and shipping without
// embedded VAT, then add the captured tax once, including any shipping tax.
export function deriveCustomerOrderMoney(row: Row, lines?: Row[]) {
  const header = toOrderMoneyHeader(row), items = lines?.map(toOrderMoneyItem);
  if (typeof row.native_net_total_cents !== "number") {
    return deriveOrderMoney(header, items, lines ? undefined : () => {});
  }
  const net = row.native_net_total_cents;
  const money = deriveOrderMoney({ ...header, tax_cents: 0, total_cents: net },
    items?.map(item => ({ ...item, vat_rate_bps: 0 })), () => {});
  if (!money.reconciled || net + header.tax_cents !== header.total_cents) {
    throw new Error("native_account_order_money_mismatch");
  }
  return { ...money, total: header.total_cents, tax: header.tax_cents };
}

export async function readCustomerOrderSummariesPage(
  store: CustomerOrderHistoryReadStore,
  clientId: string,
  input: CustomerOrderCursorPageInput,
  projection: CustomerOrderHistoryProjectionPort,
): Promise<CustomerOrderCursorPage> {
  const rawLimit = input.limit ?? 20;
  const limit = Number.isInteger(rawLimit) && rawLimit >= 1 ? Math.min(rawLimit, 50) : 20;
  const hiddenStatuses = input.hiddenStatuses ?? ["cancelled", "expired"];
  const decoded = input.cursor ? decodeCustomerOrderCursor(input.cursor) : null;
  if (input.cursor && !decoded) {
    throw new Error("native_account_order_cursor_invalid");
  }
  const page = store.readCustomerOrdersPage
    ? await store.readCustomerOrdersPage(clientId, {
        hiddenStatuses,
        limit,
        cursor: decoded,
        ...(input.statusFilter !== undefined ? { statusFilter: input.statusFilter } : {}),
      })
    : (() => {
        throw new Error("native_account_order_pagination_unsupported");
      })();
  const maps = await companions(store, clientId, page.rows.map(row => text(row.id)), projection);
  return {
    contractVersion: CUSTOMER_ORDERS_CONTRACT_VERSION,
    orders: page.rows.map(row => summary(row, maps, projection)),
    nextCursor: page.nextCursor,
    totalCount: page.totalCount,
  };
}

export async function readCustomerOrderDetail(
  store: CustomerOrderHistoryReadStore,
  clientId: string,
  orderId: string,
  projection: CustomerOrderHistoryProjectionPort
): Promise<AccountOrderDetailResponse | null> {
  const row = await store.readCustomerOrder(clientId, orderId);
  if (!row) return null;
  const [lines, maps, gaps] = await Promise.all([
    store.readOrderLines(orderId),
    companions(store, clientId, [orderId], projection),
    store.readPaidActivationGaps ? store.readPaidActivationGaps([orderId]) : Promise.resolve(new Map()),
  ]);
  const money = deriveCustomerOrderMoney(row, lines);
  const gap = gaps.get(orderId);
  return {
    contractVersion: CUSTOMER_ORDERS_CONTRACT_VERSION,
    order: {
      ...summary(row, maps, projection, money),
      subtotal: customerOrderMoney(money.subtotal, money.currency),
      discount: customerOrderMoney(money.productDiscount, money.currency),
      shipping: customerOrderMoney(money.shippingEffective, money.currency),
      tax: customerOrderMoney(money.tax, money.currency),
      lines: mapCustomerOrderLines(lines, money.lines, money.currency, projection.presentation),
      fulfillment: maps.fulfillment.get(orderId) ?? null,
      ...(gap ? { paidActivationGaps: [gap] } : {}),
    }
  };
}

async function companions(
  store: CustomerOrderHistoryReadStore,
  clientId: string,
  ids: string[],
  projection: CustomerOrderHistoryProjectionPort
) {
  const [payments, parcels, tracking, operations, evidence, holds, active, invoices] = await Promise.all([
    store.readPaymentStatuses(ids),
    store.readFulfillments(clientId, ids),
    store.readTracking(ids),
    store.readFulfillmentOperations(ids),
    store.readStatusEvidence(ids),
    store.readReleasedProviderExceptionHolds(ids),
    store.readActiveHoldOrderIds(ids),
    store.readInvoiceSummaries(ids),
  ]);
  const released = await store.readReleasedProviderExceptionEvidence(holds);
  for (const [id, rows] of released) {
    const known = new Set((evidence.get(id) ?? []).map(row => text(row.id)));
    evidence.set(id, [...(evidence.get(id) ?? []), ...rows.filter(row => !known.has(text(row.id)))]);
  }
  const recovery = new Map<string, ResolvedProviderExceptionRecovery>();
  for (const parcel of parcels) {
    const id = text(parcel.order_id);
    if (!id) continue;
    recovery.set(
      id,
      resolveProviderExceptionRecovery({
        fulfillmentOrderId: nullableText(parcel.id),
        releasedHolds: holds.get(id) ?? [],
        automaticHoldSource: projection.automaticHoldSource,
        automaticReleaseSource: projection.automaticReleaseSource,
        statusEvidence: (evidence.get(id) ?? []).map(row => ({
          id: nullableText(row.id),
          fulfillmentOrderId: nullableText(row.fulfillment_order_id),
          providerStatus: nullableText(row.provider_status),
          localStatus: nullableText(row.local_status),
          token: customerSafeEvidenceToken(nullableText(row.local_status), nullableText(row.provider_status)),
          occurredAt: nullableText(row.occurred_at)
        }))
      })
    );
  }
  const readTracking = (id: string, parcelId: string | null) => projection.fulfillmentEvidence({
    trackingRefs: rowsForParcel(tracking.get(id) ?? [], parcelId),
    statusEvidenceRows: evidence.get(id) ?? [],
    operationRows: operations.get(id) ?? [],
    recovery: recovery.get(id)
  });
  const fulfillment = new Map<string, AccountFulfillmentSummary>();
  for (const [id, parcel] of currentParcelPerOrder(parcels)) {
    const details = readTracking(id, text(parcel.id)), op = operations.get(id)?.[0];
    fulfillment.set(
      id,
      {
        fulfillmentOrderId: text(parcel.id) || null,
        status: nullableText(parcel.status),
        providerKind: nullableText(parcel.provider_kind) ?? details.trackingReferences[0]?.providerKind ?? null,
        trackingNumber: details.trackingNumber,
        trackingNumbers: details.trackingNumbers,
        trackingReferences: details.trackingReferences,
        lastEventType: nullableText(op?.operation_type) ?? details.trackingTimeline[0]?.eventType ?? null,
        updatedAt: nullableText(parcel.updated_at) ?? nullableText(op?.occurred_at),
        trackingTimeline: details.trackingTimeline
      }
    );
  }
  return { payments, evidence, recovery, active, invoices, fulfillment, readTracking };
}

/** @experimental Only the accepted, logical checkout rows are customer-facing. Never expose the underlying metadata. */
export function orderPurchaseLines(metadata: unknown): AccountOrderSummary["purchaseLines"] {
  const quote = record(record(record(metadata).quoteSnapshot).quote);
  const context = record(quote.context);
  const selection = record(context.purchaseSelection);
  if (selection.schemaVersion !== 2) return undefined;
  const lines = Array.isArray(quote.lines) ? quote.lines : [];
  if (!Array.isArray(selection.lines) || !lines.length || selection.lines.length !== lines.length) {
    throw new Error("native_account_order_line_snapshot_mismatch");
  }
  const groups = context.renewalGroups;
  const cadences = new Map<string, number>();
  if (groups !== undefined) {
    if (!Array.isArray(groups) || groups.length < 2) throw new Error("native_account_order_line_snapshot_mismatch");
    for (const group of groups) {
      const { cadenceDays, lineKeys } = record(group);
      if (typeof cadenceDays !== "number" || !Number.isSafeInteger(cadenceDays) || cadenceDays < 1
        || !Array.isArray(lineKeys) || !lineKeys.length) throw new Error("native_account_order_line_snapshot_mismatch");
      for (const key of lineKeys) {
        if (typeof key !== "string" || cadences.has(key)) throw new Error("native_account_order_line_snapshot_mismatch");
        cadences.set(key, cadenceDays);
      }
    }
  }
  const result: NonNullable<AccountOrderSummary["purchaseLines"]> = selection.lines.map((value, index) => {
    const { lineKey, sku, quantity, mode } = record(value);
    const line = record(lines[index]);
    if (typeof lineKey !== "string" || !lineKey || typeof sku !== "string" || sku !== line.sku
      || typeof quantity !== "number" || quantity !== line.quantity || (mode !== "subscription" && mode !== "one_time")) {
      throw new Error("native_account_order_line_snapshot_mismatch");
    }
    if (groups === undefined || mode === "one_time") return { lineKey, sku, quantity, mode };
    const cadenceDays = cadences.get(lineKey);
    if (!cadenceDays) throw new Error("native_account_order_line_snapshot_mismatch");
    cadences.delete(lineKey);
    return { lineKey, sku, quantity, mode, cadenceDays };
  });
  if (cadences.size) throw new Error("native_account_order_line_snapshot_mismatch");
  return result;
}

function summary(
  row: Row,
  maps: Awaited<ReturnType<typeof companions>>,
  projection: CustomerOrderHistoryProjectionPort,
  money: Pick<CanonicalOrderMoney, "total" | "currency"> = row.native_money_summary === true
    ? { total: Number(row.total_cents), currency: text(row.currency) }
    : deriveOrderMoney(toOrderMoneyHeader(row))
): AccountOrderSummary {
  const id = text(row.id),
    parcel = maps.fulfillment.get(id),
    tracking = maps.readTracking(id, parcel?.fulfillmentOrderId ?? null),
    history = maps.invoices.get(id) ?? null,
    invoice = history?.invoice ?? null;
  const metadata = record(row.metadata);
  const purchaseLines = orderPurchaseLines(metadata);
  const requested = nullableText(record(metadata.invoiceBuyerSnapshot).taxId) !== null
    || nullableText(record(record(metadata.runtimeFinalize).invoiceBuyerSnapshot).taxId) !== null;
  const customerFulfillmentStep = maps.active.has(id)
    ? "exception"
    : customerStepForTerminalOrder(text(row.status))
    ?? customerStepFromTimedSignals(
      [text(row.status), parcel?.status ?? null],
      (maps.evidence.get(id) ?? []).map(value => ({
        id: nullableText(value.id),
        token: customerSafeEvidenceToken(nullableText(value.local_status), nullableText(value.provider_status)),
        occurredAt: nullableText(value.occurred_at)
      })),
      maps.recovery.get(id)
    );
  return {
    orderId: id,
    ...(purchaseLines ? { purchaseLines } : {}),
    orderRef: `order_${id}`,
    orderNumber: nullableText(row.order_number) ?? projection.orderReference(id),
    subscriptionId: nullableText(row.subscription_id),
    status: text(row.status),
    paymentStatus: maps.payments.get(id) ?? null,
    fulfillmentStatus: parcel?.status ?? null,
    customerFulfillmentStep,
    total: customerOrderMoney(money.total, money.currency),
    ...tracking,
    deliverySelection: summarizeDeliverySelection(resolveDeliverySelectionEvidence({ orderMetadata: row.metadata }).selection),
    invoice,
    invoiceDocuments: history?.invoiceDocuments ?? [],
    invoiceRequestStatus: invoice?.downloadAvailable ? "available" : history || requested ? "preparing" : "not_requested",
    createdAt: text(row.created_at),
    updatedAt: text(row.updated_at)
  };
}

export function mapCustomerOrderLines(
  rows: readonly Row[],
  moneyLines: readonly CanonicalOrderMoneyLine[],
  currency: string,
  presentation: CustomerOrderLinePresentationPort
): AccountOrderLine[] {
  return rows.map((row, index) => {
    const money = moneyLines[index],
      total = money?.catalogTotal ?? Number(row.total_cents ?? 0),
      list = lineListTotalMinor(record(row.product_snapshot)),
      saving = list !== null && list > total;
    return {
      lineId: text(row.id),
      ...(typeof row.line_key === "string" && (row.purchase_mode === "subscription" || row.purchase_mode === "one_time")
        ? { lineKey: row.line_key, purchaseMode: row.purchase_mode } : {}),
      skuId: nullableText(row.sku_id),
      ...presentation.display(row),
      quantity: Number(row.quantity),
      unitPrice: customerOrderMoney(money?.catalogUnit ?? row.unit_price_cents, currency),
      total: customerOrderMoney(total, currency),
      listTotal: saving ? customerOrderMoney(list, currency) : null,
      discount: saving ? customerOrderMoney(list - total, currency) : null
    };
  });
}

export function lineListTotalMinor(snapshot: Row): number | null {
  const components = record(snapshot.quoteLine).pricingComponents;
  if (!Array.isArray(components)) return null;
  let result = 0, found = false;
  for (const value of components) {
    const component = record(value);
    if (component.componentType === "base_unit") {
      result += Number(component.amountMinor ?? 0);
      found = true;
    }
  }
  return found ? result : null;
}

export function customerOrderMoney(value: unknown, currency: string) {
  return { amountMinor: Number(value ?? 0), currency };
}

export function toOrderMoneyHeader(row: Row): OrderMoneyHeaderRow {
  return {
    id: text(row.id),
    currency: text(row.currency),
    subtotal_cents: Number(row.subtotal_cents),
    discount_cents: Number(row.discount_cents),
    shipping_cents: Number(row.shipping_cents),
    shipping_discount_cents: Number(row.shipping_discount_cents ?? 0),
    tax_cents: Number(row.tax_cents),
    total_cents: Number(row.total_cents)
  };
}

export function toOrderMoneyItem(row: Row): OrderMoneyItemRow {
  const number = (value: unknown) => typeof value === "number" ? value : null;
  return {
    id: text(row.id),
    quantity: Number(row.quantity),
    unit_price_cents: Number(row.unit_price_cents),
    total_cents: Number(row.total_cents),
    discount_allocated_cents: number(row.discount_allocated_cents),
    effective_total_cents: number(row.effective_total_cents),
    effective_net_cents: number(row.effective_net_cents),
    vat_rate_bps: Number(row.vat_rate_bps)
  };
}

function text(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function nullableText(value: unknown): string | null {
  return typeof value === "string" && value ? value : null;
}

function record(value: unknown): Row {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Row : {};
}
