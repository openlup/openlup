import type { SubscriptionCycleStatus } from "@openlup/core/subscription";
import { buildOmsOrderDetailResponse, buildOmsOrderListResponse } from "../../model/omsReadModel.js";
import type {
  OmsAddressRow,
  OmsCustomerRow,
  OmsHoldRow,
  OmsOperationRow,
  OmsOrderItemRow,
  OmsOrderRow,
  OmsPaymentIntentRow,
} from "../../model/omsReadModelRows.js";
import type { OmsFulfillmentOperationRow, OmsFulfillmentOrderRow } from "../../model/omsFulfillmentSummary.js";
import type {
  AdminCommerceOrderDetailResponse,
  AdminCommerceOrderHoldResponse,
  AdminCommerceOrderNoteResponse,
  AdminCommerceOrdersListResponse,
  AdminCommerceOrderUpdateShippingAddressResponse,
  AdminCommerceOrderMarkRefundedResponse,
} from "../../oms/omsContracts.js";
import {
  adminCommerceOrderDetailRequestSchema,
  adminCommerceOrderNoteRequestSchema,
  adminCommerceOrdersListRequestSchema,
} from "../../oms/omsContractRequests.js";
import {
  CommerceOmsConflictError,
  CommerceOmsPersistenceError,
  readOmsReplacementRefusal,
  type CommerceOmsHoldPort,
  type CommerceOmsReadPort,
} from "../../oms/omsPorts.js";
import { COMMERCE_CONTRACT_VERSION } from "../../../pricing/contracts/index.js";
import { NOT_WITHDRAWN } from "./omsOrderVisibility.js";
import type { BackfillRow } from "./providerExceptionHoldTypes.js";
import type { PgQueryExecutor } from "../../../data/index.js";

type PublicHoldResponse = {
  hold?: { id?: unknown; orderId?: unknown; status?: unknown; reason?: unknown; note?: unknown };
  operationId?: unknown;
  replayed?: unknown;
};

type RawRow = Record<string, unknown>;

// The shared contract also describes managed-only queue projections.
const nativeList = adminCommerceOrdersListRequestSchema.pick({
  page: true, pageSize: true, search: true, status: true, mode: true,
  from: true, to: true, includeWithdrawn: true, sort: true,
}).refine(input => input.sort !== "attention_priority_desc", {
  path: ["sort"], message: "Native OMS supports created and updated ordering only",
});

function intOrZero(value: unknown): number {
  if (typeof value === "number" && Number.isFinite(value)) return Math.trunc(value);
  if (typeof value === "string" && value !== "" && Number.isFinite(Number(value))) return Math.trunc(Number(value));
  return 0;
}

function intOrNull(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  if (typeof value === "number" && Number.isFinite(value)) return Math.trunc(value);
  if (typeof value === "string" && value !== "" && Number.isFinite(Number(value))) return Math.trunc(Number(value));
  return null;
}

function mapSettlementStatus(status: unknown): OmsPaymentIntentRow["status"] {
  if (status === "settled") return "succeeded";
  if (status === "failed") return "failed";
  return "created";
}

function mapOrderRow(row: RawRow, fallbackShippingAddressId?: string | null): OmsOrderRow {
  const meta = object(row.metadata);
  const pricing = object(meta.orderDraftSnapshot);
  const quote = object(object(meta.quoteSnapshot).quote);
  const totals = object(Object.keys(object(pricing.totals)).length ? pricing.totals : quote);
  const taxIncluded = typeof row.tax_included === "boolean"
    ? row.tax_included
    : typeof pricing.taxIncluded === "boolean"
      ? pricing.taxIncluded
      : typeof quote.taxIncluded === "boolean"
        ? quote.taxIncluded
        : undefined;
  const taxMinor = intOrNull(row.tax_minor) ?? intOrNull(totals.taxTotal && object(totals.taxTotal).amountMinor) ?? 0;
  const totalMinor = intOrZero(row.total_amount_minor ?? row.total_cents);
  const shippingId = nullableString(row.shipping_address_id) ?? nullableString(meta.shippingAddressId) ?? fallbackShippingAddressId ?? null;
  const subtotalMinor = intOrNull(row.subtotal_cents) ?? intOrNull(totals.subtotalGross && object(totals.subtotalGross).amountMinor);
  const discountMinor = intOrNull(row.discount_cents) ?? intOrNull(totals.discountTotalGross && object(totals.discountTotalGross).amountMinor);
  const shippingMinor = intOrNull(row.shipping_cents) ?? intOrNull(totals.shippingGross && object(totals.shippingGross).amountMinor);
  const shippingDiscountMinor = intOrNull(row.shipping_discount_cents)
    ?? intOrNull(totals.shippingDiscountGross && object(totals.shippingDiscountGross).amountMinor);
  return {
    id: requiredString(row.id),
    order_number: nullableString(row.order_number) ?? nullableString(meta.orderNumber),
    client_id: nullableString(row.client_id),
    status: requiredString(row.status) as OmsOrderRow["status"],
    mode: row.subscription_cycle_id ? "subscription_cycle" : "one_time",
    currency: nullableString(row.currency_code) ?? nullableString(row.currency) ?? "XTS",
    subtotal_cents: subtotalMinor,
    discount_cents: discountMinor,
    shipping_cents: shippingMinor,
    shipping_discount_cents: shippingDiscountMinor,
    tax_cents: taxMinor,
    ...(taxIncluded !== undefined ? { tax_included: taxIncluded } : {}),
    total_cents: totalMinor,
    metadata: Object.keys(meta).length ? meta : null,
    created_at: date(row.created_at),
    updated_at: date(row.updated_at),
    subscription_id: nullableString(row.subscription_id),
    subscription_cycle_id: nullableString(row.subscription_cycle_id),
    shipping_address_id: shippingId,
    source_kind: nullableString(row.source_kind),
    source_order_ref: nullableString(row.source_order_ref),
  };
}

function mapDestinationToOmsAddress(destination: unknown): OmsAddressRow | null {
  if (!destination || typeof destination !== "object") return null;
  const dest = destination as RawRow;
  const id = nullableString(dest.destinationId ?? dest.id);
  const address = dest.address && typeof dest.address === "object" ? (dest.address as RawRow) : dest;
  if (!id) return null;
  return {
    id,
    label: nullableString(address.label),
    line1: nullableString(address.line1),
    line2: nullableString(address.line2),
    city: nullableString(address.city),
    postal_code: nullableString(address.postalCode ?? address.postal_code),
    country: nullableString(address.country),
    recipient_name: nullableString(address.recipientName ?? address.recipient_name),
    contact_phone: nullableString(address.contactPhone ?? address.contact_phone),
    company_name: nullableString(address.companyName ?? address.company_name),
    tax_id: nullableString(address.taxId ?? address.tax_id),
    delivery_notes: nullableString(address.deliveryNotes ?? address.delivery_notes),
    courier_instructions: nullableString(address.courierInstructions ?? address.courier_instructions),
  };
}

function mapNoteRowToOperation(row: RawRow): OmsOperationRow {
  return {
    id: requiredString(row.id),
    order_id: requiredString(row.order_id),
    operation_type: "support_note",
    hold_id: null,
    actor_user_id: nullableString(row.author_actor_id),
    occurred_at: date(row.created_at),
    payload: {
      ...(!row.redacted_at ? object(row.metadata) : {}),
      note: row.redacted_at ? "[redacted]" : nullableString(row.body) ?? "",
      visibility: nullableString(row.visibility) ?? "internal",
      ...(row.redacted_at ? { redactedAt: date(row.redacted_at) } : {}),
    },
  };
}

function toContractOperation(row: OmsOperationRow): AdminCommerceOrderNoteResponse["operation"] {
  return {
    id: row.id,
    orderId: row.order_id,
    type: row.operation_type,
    holdId: row.hold_id,
    actorUserId: row.actor_user_id,
    occurredAt: row.occurred_at,
    payload: row.payload,
  };
}

function mapOrderItems(rows: RawRow[]): OmsOrderItemRow[] {
  return rows.map((row) => {
    const lineMinor = intOrNull(row.line_amount_minor) ?? intOrNull(row.total_cents) ?? 0;
    const discountMinor = intOrNull(row.discount_allocated_cents) ?? intOrNull(row.promotion_discount_allocated_minor) ?? 0;
    const effectiveTotal = intOrNull(row.effective_total_cents) ?? lineMinor;
    return {
      id: requiredString(row.id),
      order_id: requiredString(row.order_id),
      sku_id: nullableString(row.sku_id),
      sku: nullableString(row.sku),
      title: nullableString(row.title) ?? nullableString(row.sku),
      quantity: Math.max(1, intOrZero(row.quantity)),
      unit_price_cents: intOrNull(row.unit_amount_minor) ?? intOrNull(row.unit_price_cents),
      total_cents: lineMinor,
      discount_allocated_cents: discountMinor,
      effective_total_cents: effectiveTotal,
      effective_net_cents: intOrNull(row.effective_net_cents) ?? effectiveTotal,
      vat_rate_bps: intOrNull(row.vat_rate_bps) ?? 0,
      product_snapshot: object(row.product_snapshot),
      variant_snapshot: row.variant_snapshot ? object(row.variant_snapshot) : null,
    };
  });
}

function mapFulfillmentOrders(rows: RawRow[]): OmsFulfillmentOrderRow[] {
  return rows.map((row) => ({
    id: requiredString(row.id),
    order_id: requiredString(row.order_id),
    status: requiredString(row.status) as OmsFulfillmentOrderRow["status"],
    provider_kind: nullableString(row.provider_type) ?? nullableString(row.provider_kind),
    sequence_no: intOrNull(row.sequence_no) ?? 1,
    replaces_fulfillment_order_id: nullableString(row.replaces_shipment_id),
    replacement_reason: nullableString(row.replacement_reason),
    delivered_at: row.delivered_at ? date(row.delivered_at) : null,
    created_at: date(row.created_at),
    updated_at: date(row.updated_at),
  }));
}

function mapFulfillmentOperations(rows: RawRow[]): OmsFulfillmentOperationRow[] {
  return rows.map((row) => ({
    id: requiredString(row.id),
    fulfillment_order_id: requiredString(row.shipment_id),
    operation_type: requiredString(row.operation_type) as OmsFulfillmentOperationRow["operation_type"],
    occurred_at: date(row.occurred_at),
    payload: object(row.payload),
  }));
}

function buildWhereClause(parsed: ReturnType<typeof adminCommerceOrdersListRequestSchema.parse>): {
  sql: string;
  params: unknown[];
} {
  const conditions: string[] = [];
  const params: unknown[] = [];
  const push = (value: unknown) => {
    params.push(value);
    return `$${params.length}`;
  };
  if (!parsed.includeWithdrawn) conditions.push(NOT_WITHDRAWN);
  if (parsed.status) conditions.push(`orders.status = ${push(parsed.status)}`);
  if (parsed.mode === "subscription_cycle") conditions.push(`orders.subscription_cycle_id IS NOT NULL`);
  else if (parsed.mode === "one_time") conditions.push(`orders.subscription_cycle_id IS NULL`);
  if (parsed.from) conditions.push(`orders.created_at >= ${push(parsed.from)}::timestamptz`);
  if (parsed.to) conditions.push(`orders.created_at <= ${push(parsed.to)}::timestamptz`);
  if (parsed.search) {
    const p = push(`%${parsed.search}%`);
    conditions.push(`(orders.id::text ILIKE ${p} OR COALESCE(orders.source_order_ref, '') ILIKE ${p} OR COALESCE(orders.metadata->>'orderNumber', '') ILIKE ${p} OR COALESCE(c.email, '') ILIKE ${p})`);
  }
  return { sql: conditions.length ? `WHERE ${conditions.join(" AND ")}` : "", params };
}

export function createPostgresCommerceOmsPort(
  executor: PgQueryExecutor,
  replacement?: Pick<CommerceOmsHoldPort, 'requestReplacementShipment'>,
): CommerceOmsReadPort & CommerceOmsHoldPort {
  return {
    async listOrders(request): Promise<AdminCommerceOrdersListResponse> {
      const parsed = nativeList.parse(request);
      const { sql: whereSql, params } = buildWhereClause(parsed);
      const sortExpr = parsed.sort === "created_asc"
        ? "orders.created_at ASC, orders.id ASC"
        : parsed.sort === "updated_desc"
          ? "orders.updated_at DESC, orders.id DESC"
          : parsed.sort === "updated_asc"
            ? "orders.updated_at ASC, orders.id ASC"
            : "orders.created_at DESC, orders.id DESC";
      const limitIdx = params.length + 1;
      const offsetIdx = params.length + 2;

      const [orderRes, countRes] = await Promise.all([
        executor.query(
          `SELECT orders.id, orders.client_id, orders.status, orders.source_kind, orders.source_order_ref,
                  orders.total_amount_minor, orders.currency_code, orders.subscription_cycle_id,
                  orders.metadata, orders.created_at, orders.updated_at,
                  sc.subscription_id, sc.status AS cycle_status
             FROM public.commerce_orders orders
             LEFT JOIN public.clients c ON c.id = orders.client_id
             LEFT JOIN public.subscription_cycles sc ON sc.id = orders.subscription_cycle_id
             ${whereSql}
             ORDER BY ${sortExpr}
             LIMIT $${limitIdx} OFFSET $${offsetIdx}`,
          [...params, parsed.pageSize, (parsed.page - 1) * parsed.pageSize],
        ),
        executor.query(
          `SELECT count(*)::integer AS total_count
             FROM public.commerce_orders orders
             LEFT JOIN public.clients c ON c.id = orders.client_id
             ${whereSql}`,
          params,
        ),
      ]);

      const rawOrders = orderRes.rows as RawRow[];
      const totalCount = intOrZero((countRes.rows[0] as RawRow | undefined)?.total_count);
      const orderIds = rawOrders.map((r) => requiredString(r.id));
      const clientIds = [...new Set(rawOrders.map((r) => nullableString(r.client_id)).filter((v): v is string => Boolean(v)))];

      const [clientsRes, holdsRes, settlementsRes, itemsRes, shipmentsRes] = orderIds.length > 0
        ? await Promise.all([
          clientIds.length > 0
            ? executor.query(
              `SELECT id, email, first_name, last_name, phone, lifecycle_stage
                 FROM public.clients WHERE id = ANY($1::uuid[])`,
              [clientIds],
            )
            : Promise.resolve({ rows: [] }),
          executor.query(
            `SELECT id, order_id, status, reason, note, created_at, released_at
               FROM public.commerce_order_holds
              WHERE order_id = ANY($1::uuid[]) AND status = 'active'`,
            [orderIds],
          ),
          executor.query(
            `SELECT id, order_id, status, external_ref, updated_at
               FROM public.commerce_settlement_intents
              WHERE order_id = ANY($1::uuid[])
              ORDER BY updated_at DESC, id DESC`,
            [orderIds],
          ),
          executor.query(
            `SELECT i.id, i.order_id, i.sku_id, COALESCE(k.sku, i.sku_id::text) AS sku,
                    i.quantity, i.unit_amount_minor, i.line_amount_minor
               FROM public.commerce_order_items i
               LEFT JOIN public.catalog_skus k ON k.id = i.sku_id
              WHERE i.order_id = ANY($1::uuid[])
              ORDER BY i.order_id, i.line_ordinal ASC`,
            [orderIds],
          ),
          executor.query(
            `SELECT id, order_id, port_key, provider_type, status, replaces_shipment_id,
                    sequence_no, delivered_at, created_at, updated_at
               FROM public.fulfillment_shipments
              WHERE order_id = ANY($1::uuid[])
              ORDER BY sequence_no DESC, id DESC`,
            [orderIds],
          ),
        ])
        : [{ rows: [] }, { rows: [] }, { rows: [] }, { rows: [] }, { rows: [] }];

      const shipmentIds = (shipmentsRes.rows as RawRow[]).map((s) => requiredString(s.id));
      const shipmentOpsRes = shipmentIds.length > 0
        ? await executor.query(
          `SELECT id, shipment_id, operation_type, occurred_at, payload
             FROM public.fulfillment_shipment_operations
            WHERE shipment_id = ANY($1::uuid[])
            ORDER BY occurred_at DESC`,
          [shipmentIds],
        )
        : { rows: [] };

      const activeHoldCounts: Record<string, number> = {};
      const activeHoldReasons: Record<string, OmsHoldRow["reason"][]> = {};
      for (const h of holdsRes.rows as RawRow[]) {
        const oid = requiredString(h.order_id);
        activeHoldCounts[oid] = (activeHoldCounts[oid] ?? 0) + 1;
        const reason = requiredString(h.reason) as OmsHoldRow["reason"];
        (activeHoldReasons[oid] ??= []).push(reason);
      }

      const cycleStatuses: Record<string, SubscriptionCycleStatus | null> = {};
      for (const r of rawOrders) {
        const cid = nullableString(r.subscription_cycle_id);
        if (cid) cycleStatuses[cid] = (nullableString(r.cycle_status) as SubscriptionCycleStatus | null) ?? null;
      }

      const paymentIntents: OmsPaymentIntentRow[] = (settlementsRes.rows as RawRow[]).map((s) => ({
        id: requiredString(s.id),
        order_id: requiredString(s.order_id),
        payment_id: requiredString(s.id),
        status: mapSettlementStatus(s.status),
        active_attempt_id: null,
        provider_payment_id: nullableString(s.external_ref),
        updated_at: date(s.updated_at),
      }));

      return buildOmsOrderListResponse({
        orders: rawOrders.map((r) => mapOrderRow(r)),
        customers: (clientsRes.rows as RawRow[]).map((c) => ({
          id: requiredString(c.id),
          email: requiredString(c.email),
          first_name: nullableString(c.first_name),
          last_name: nullableString(c.last_name),
          phone: nullableString(c.phone),
          lifecycle_stage: nullableString(c.lifecycle_stage),
        } satisfies OmsCustomerRow)),
        orderItems: mapOrderItems(itemsRes.rows as RawRow[]),
        paymentIntents,
        activeHoldCounts,
        activeHoldReasons,
        fulfillmentOrders: mapFulfillmentOrders(shipmentsRes.rows as RawRow[]),
        fulfillmentOperations: mapFulfillmentOperations(shipmentOpsRes.rows as RawRow[]),
        inventoryReservations: [],
        subscriptionCycleStatuses: cycleStatuses,
        totalCount,
        page: parsed.page,
        pageSize: parsed.pageSize,
      });
    },

    async getOrderDetail(request): Promise<AdminCommerceOrderDetailResponse | null> {
      const parsed = adminCommerceOrderDetailRequestSchema.parse(request);
      const orderRes = await executor.query(
        `SELECT o.id, o.client_id, o.status, o.source_kind, o.source_order_ref,
                o.total_amount_minor, o.currency_code, o.subscription_cycle_id,
                o.metadata, o.created_at, o.updated_at,
                sc.subscription_id, sc.status AS cycle_status, s.next_cycle_at
           FROM public.commerce_orders o
           LEFT JOIN public.subscription_cycles sc ON sc.id = o.subscription_cycle_id
           LEFT JOIN public.subscriptions s ON s.id = sc.subscription_id AND s.client_id = o.client_id
          WHERE o.id = $1::uuid`,
        [parsed.orderId],
      );
      const rawOrder = orderRes.rows[0] as RawRow | undefined;
      if (!rawOrder) return null;

      const clientId = nullableString(rawOrder.client_id);
      const [customerRes, addressesRes, itemsRes, settlementsRes, holdsRes, opsRes, notesRes, shipmentsRes] = await Promise.all([
        clientId
          ? executor.query(
            `SELECT id, email, first_name, last_name, phone, lifecycle_stage
               FROM public.clients WHERE id = $1::uuid`,
            [clientId],
          )
          : Promise.resolve({ rows: [] }),
        executor.query(
          `SELECT public.commerce_read_destination('order', $1::uuid) AS destination`,
          [parsed.orderId],
        ).catch((error) => {
          const msg = String((error as { message?: unknown })?.message ?? "");
          if (msg.includes("commerce_destination_unavailable") || msg.includes("commerce_destination_parent_missing")) {
            return { rows: [] };
          }
          throw error;
        }),
        executor.query(
          `SELECT i.id, i.order_id, i.sku_id, COALESCE(k.sku, i.sku_id::text) AS sku,
                  i.quantity, i.unit_amount_minor, i.line_amount_minor
             FROM public.commerce_order_items i
             LEFT JOIN public.catalog_skus k ON k.id = i.sku_id
            WHERE i.order_id = $1::uuid
            ORDER BY i.line_ordinal ASC`,
          [parsed.orderId],
        ),
        executor.query(
          `SELECT id, order_id, status, external_ref, updated_at
             FROM public.commerce_settlement_intents
            WHERE order_id = $1::uuid
            ORDER BY updated_at DESC, id DESC LIMIT 1`,
          [parsed.orderId],
        ),
        executor.query(
          `SELECT id, order_id, status, reason, note, created_at, released_at
             FROM public.commerce_order_holds
            WHERE order_id = $1::uuid
            ORDER BY created_at DESC, id DESC`,
          [parsed.orderId],
        ),
        executor.query(
          `SELECT id, order_id, operation_type, hold_id, actor_id, occurred_at, payload
             FROM public.commerce_order_operations
            WHERE order_id = $1::uuid
            ORDER BY occurred_at DESC, id DESC`,
          [parsed.orderId],
        ),
        executor.query(
          `SELECT public.commerce_order_notes_list($1::uuid) AS notes`,
          [parsed.orderId],
        ),
        executor.query(
          `SELECT id, order_id, port_key, provider_type, status, replaces_shipment_id,
                  sequence_no, replacement_reason, delivered_at, created_at, updated_at
             FROM public.fulfillment_shipments
            WHERE order_id = $1::uuid
            ORDER BY sequence_no DESC, id DESC`,
          [parsed.orderId],
        ),
      ]);

      const shipmentIds = (shipmentsRes.rows as RawRow[]).map((s) => requiredString(s.id));
      const shipmentOpsRes = shipmentIds.length > 0
        ? await executor.query(
          `SELECT id, shipment_id, operation_type, occurred_at, payload
             FROM public.fulfillment_shipment_operations
            WHERE shipment_id = ANY($1::uuid[])
            ORDER BY occurred_at DESC`,
          [shipmentIds],
        )
        : { rows: [] };

      const parcels = mapFulfillmentOrders(shipmentsRes.rows as RawRow[]);
      const tracking = shipmentIds.length ? await executor.query(
        `SELECT DISTINCT ON (shipment_id) shipment_id, provider_kind, external_id, recorded_at
           FROM public.shipment_external_refs
          WHERE shipment_id = ANY($1::uuid[]) AND ref_role = 'tracking'
          ORDER BY shipment_id, recorded_at DESC, id DESC`, [shipmentIds],
      ) : { rows: [] };

      const rawCustomer = customerRes.rows[0] as RawRow | undefined;
      const mappedAddress = mapDestinationToOmsAddress((addressesRes.rows[0] as RawRow | undefined)?.destination);
      const rawIntent = settlementsRes.rows[0] as RawRow | undefined;

      const opsFromLedger: OmsOperationRow[] = (opsRes.rows as RawRow[]).map((row) => ({
        id: requiredString(row.id),
        order_id: requiredString(row.order_id),
        // The durable ledger and control plane keep their original names. Rich detail uses the manual variants.
        operation_type: row.operation_type === "order_cancelled" ? "order_cancelled_manual"
          : row.operation_type === "order_refunded" ? "order_marked_refunded"
            : requiredString(row.operation_type) as OmsOperationRow["operation_type"],
        hold_id: nullableString(row.hold_id),
        actor_user_id: nullableString(row.actor_id),
        occurred_at: date(row.occurred_at),
        payload: object(row.payload),
      }));
      const rawNotes = Array.isArray((notesRes.rows[0] as RawRow | undefined)?.notes)
        ? ((notesRes.rows[0] as RawRow).notes as RawRow[])
        : [];
      const opsFromNotes = rawNotes.map(mapNoteRowToOperation);
      const combinedOperations = [...opsFromLedger, ...opsFromNotes]
        .sort((a, b) => (a.occurred_at < b.occurred_at ? 1 : a.occurred_at > b.occurred_at ? -1 : 0));

      return buildOmsOrderDetailResponse({
        order: mapOrderRow(rawOrder, mappedAddress ? mappedAddress.id : null),
        customer: rawCustomer
          ? {
            id: requiredString(rawCustomer.id),
            email: requiredString(rawCustomer.email),
            first_name: nullableString(rawCustomer.first_name),
            last_name: nullableString(rawCustomer.last_name),
            phone: nullableString(rawCustomer.phone),
            lifecycle_stage: nullableString(rawCustomer.lifecycle_stage),
          }
          : null,
        shippingAddress: mappedAddress,
        paymentIntent: rawIntent
          ? {
            id: requiredString(rawIntent.id),
            order_id: requiredString(rawIntent.order_id),
            payment_id: requiredString(rawIntent.id),
            status: mapSettlementStatus(rawIntent.status),
            active_attempt_id: null,
            provider_payment_id: nullableString(rawIntent.external_ref),
            updated_at: date(rawIntent.updated_at),
          }
          : null,
        paymentAttempts: [],
        paymentTransitions: [],
        holds: (holdsRes.rows as RawRow[]).map((h) => ({
          id: requiredString(h.id),
          order_id: requiredString(h.order_id),
          status: requiredString(h.status) as OmsHoldRow["status"],
          reason: requiredString(h.reason) as OmsHoldRow["reason"],
          note: nullableString(h.note),
          created_at: date(h.created_at),
          released_at: h.released_at ? date(h.released_at) : null,
        })),
        operations: combinedOperations,
        orderItems: mapOrderItems(itemsRes.rows as RawRow[]),
        fulfillmentOrders: parcels.slice(0, 1),
        supersededFulfillmentOrders: parcels.slice(1),
        shipmentExternalRefs: tracking.rows.map(ref => ({
          order_id: parsed.orderId,
          fulfillment_order_id: requiredString(ref.shipment_id),
          provider_tracking_id: requiredString(ref.external_id),
          provider_kind: nullableString(ref.provider_kind),
          updated_at: date(ref.recorded_at),
          active: true,
        })),
        fulfillmentOperations: mapFulfillmentOperations(shipmentOpsRes.rows as RawRow[]),
        subscriptionNextCycleAt: rawOrder.next_cycle_at ? date(rawOrder.next_cycle_at) : null,
        subscriptionCycleStatus: (nullableString(rawOrder.cycle_status) as SubscriptionCycleStatus | null) ?? null,
      });
    },
    async createHold(request) {
      return holdResponse(executor, await call(executor, "oms_create_hold", {
        p_idempotency_key: request.idempotencyKey,
        p_order_id: request.orderId,
        p_reason: request.reason,
        p_note: request.note ?? null,
        p_actor_id: request.actorUserId,
        p_metadata: request.metadata ?? {},
      }));
    },
    async releaseHold(request) {
      return holdResponse(executor, await call(executor, "oms_release_hold", {
        p_idempotency_key: request.idempotencyKey,
        p_hold_id: request.holdId,
        p_note: request.note ?? null,
        p_actor_id: request.actorUserId,
        p_proof_grade: null,
        p_metadata: request.metadata ?? {},
      }));
    },
    async addNote(request): Promise<AdminCommerceOrderNoteResponse> {
      const parsed = adminCommerceOrderNoteRequestSchema.parse({
        idempotencyKey: request.idempotencyKey,
        orderId: request.orderId,
        note: request.note,
        ...(request.metadata ? { metadata: request.metadata } : {}),
      });
      const rawMeta = parsed.metadata ?? {};
      const visibility = rawMeta.visibility === "customer" ? "customer" : "internal";
      let insertedRow: RawRow | undefined;
      try {
        const inserted = await executor.query(
          `SELECT public.commerce_order_note_add($1::uuid, $2::uuid, $3::text, $4::text, $5::text, $6::jsonb) AS note`,
          [parsed.orderId, request.actorUserId || null, visibility, parsed.note, parsed.idempotencyKey, JSON.stringify(rawMeta)],
        );
        insertedRow = (inserted.rows[0] as RawRow | undefined)?.note as RawRow | undefined;
      } catch (error) {
        const value = object(error);
        const code = typeof value.code === "string" ? value.code : undefined;
        const msg = String(value.message ?? "");
        if (code === "23503" || msg.includes("commerce_oms_order_not_found")) {
          throw new CommerceOmsConflictError("Commerce OMS order not found", { code: "order_not_found" });
        }
        if (
          code === "23505"
          || msg.includes("commerce_order_note_idempotency_conflict")
          || msg.includes("commerce_oms_note_idempotency_conflict")
        ) {
          throw new CommerceOmsConflictError("Commerce OMS note idempotency conflict", { code: "23505" });
        }
        throw new CommerceOmsPersistenceError("Commerce OMS note insert failed", { code });
      }
      if (!insertedRow) throw new CommerceOmsPersistenceError("Commerce OMS note insert failed");
      if (requiredString(insertedRow.order_id) !== parsed.orderId) {
        throw new CommerceOmsConflictError("Commerce OMS note idempotency conflict", { code: "23505" });
      }
      return {
        contractVersion: COMMERCE_CONTRACT_VERSION,
        operation: toContractOperation(mapNoteRowToOperation(insertedRow)),
        replayed: insertedRow.replayed === true,
      };
    },
    async updateShippingAddress(request): Promise<AdminCommerceOrderUpdateShippingAddressResponse> {
      try {
        const { rows } = await executor.query('SELECT public.commerce_oms_update_shipping_address($1::text,$2::uuid,$3::jsonb,$4::uuid,$5::jsonb) AS value', [
          request.idempotencyKey, request.orderId, JSON.stringify(request.address), request.actorUserId,
          JSON.stringify({ ...(request.metadata ?? {}), _deliveryContactExpectedRevision: request.expectedRevision, _deliveryContactExpectedDigest: request.expectedContactDigest }),
        ]);
        return rows[0]?.value as AdminCommerceOrderUpdateShippingAddressResponse;
      } catch (error) {
        const value = object(error), code = value.code;
        const text = [value.message, value.details, value.hint].filter(Boolean).join(' ');
        if (code === '55P03') throw new CommerceOmsConflictError('Commerce OMS request could not take its locks', { code, reason: 'lock_timeout' });
        const reasons: Record<string, string> = {
          commerce_oms_shipping_address_order_cancelled: 'order_cancelled',
          commerce_oms_delivery_contact_stale_revision: 'delivery_contact_stale_revision',
          commerce_oms_delivery_contact_submission_started: 'delivery_contact_submission_started',
          commerce_oms_shipping_address_missing_shipping_address: 'missing_shipping_address',
          commerce_oms_shipping_address_locked_after_label: 'address_locked_after_label',
          commerce_oms_shipping_address_idempotency_conflict: 'idempotency_conflict',
          fulfillment_contact_erased: 'fulfillment_contact_erased', fulfillment_contact_not_recorded: 'fulfillment_contact_not_recorded',
        };
        const reason = Object.entries(reasons).find(([message]) => text.includes(message))?.[1];
        if (reason) throw new CommerceOmsConflictError('Commerce OMS shipping address update blocked', { code, reason });
        if (code === '23505' || /(?:commerce_oms_|commerce_order_).*(?:conflict|already|not_found|invalid_status)/.test(text)) {
          throw new CommerceOmsConflictError('Commerce OMS hold conflict', { code });
        }
        throw new CommerceOmsPersistenceError('Commerce OMS RPC failed', { code });
      }
    },
    async requestReplacementShipment(request) {
      if (!replacement) return unsupported();
      try { return await replacement.requestReplacementShipment(request); }
      catch (error) {
        const value = object(error), code = value.code;
        if (typeof code === 'string' && ['22023','23505','23514','40001','55P03'].includes(code)) {
          const reason = typeof value.message === 'string' ? readOmsReplacementRefusal(value.message) : null;
          throw new CommerceOmsConflictError('Commerce OMS replacement refused', { code, reason: reason ?? 'unspecified_refusal' });
        }
        throw new CommerceOmsPersistenceError('Commerce OMS replacement failed', { code });
      }
    },
    async markRefunded(request): Promise<AdminCommerceOrderMarkRefundedResponse> {
      return transitionResponse(await call(executor, "oms_mark_refunded", {
        p_idempotency_key: request.idempotencyKey,
        p_order_id: request.orderId,
        p_reason: request.reason,
        p_actor_id: request.actorUserId,
        p_metadata: request.metadata ?? {},
      }));
    },
    async cancelOrder(request): Promise<AdminCommerceOrderMarkRefundedResponse> {
      return transitionResponse(await call(executor, "oms_cancel_unpaid_order", {
        p_idempotency_key: request.idempotencyKey,
        p_order_id: request.orderId,
        p_reason: request.reason,
        p_actor_id: request.actorUserId,
        p_metadata: request.metadata ?? {},
      }));
    },
  };
}

export function createPostgresProviderExceptionHealPort(executor: PgQueryExecutor) {
  return {
    // The kernel's half of the shared healable-hold predicate the managed
    // definition documents (managed migration 20260719100000): one definition,
    // one test surface. Three of its four safety filters port directly and are
    // applied below; the fourth deliberately does not, for the reason the
    // fulfilment rail already records at its own emitter --
    //   * `metadata->>'source' = '<integration>'`: names an integration by brand,
    //     which this kernel may not write, and metadata is caller-supplied and so
    //     forgeable. `created_by IS NULL` carries the non-forgeable half of the
    //     same question and is applied instead;
    //   * the provider-status allowlist ('suspended', 'shipping_failed') has no
    //     kernel counterpart: `fulfillment_shipment_operations` records that an
    //     exception was raised, not which provider vocabulary raised it, so the
    //     cleared status is the constant below rather than a value to filter on.
    async readHealableProviderExceptionHolds(): Promise<BackfillRow[]> {
      const { rows } = await executor.query(
        `SELECT h.id AS hold_id, h.order_id, s.id AS fulfillment_order_id,
                op.id AS cleared_evidence_id, 'exception' AS cleared_provider_status,
                NULL::text AS cleared_provider_sub_status,
                op.occurred_at AS cleared_occurred_at,
                NULL::text AS order_number, s.delivered_at
           FROM commerce_order_holds h
           JOIN commerce_orders o ON o.id = h.order_id
           JOIN fulfillment_shipments s ON s.order_id = h.order_id
           JOIN LATERAL (
             SELECT operation.id, operation.occurred_at
               FROM fulfillment_shipment_operations operation
              WHERE operation.shipment_id = s.id
                AND operation.operation_type = 'shipment_exception_raised'
              ORDER BY operation.occurred_at DESC LIMIT 1
           ) op ON true
          WHERE h.reason = 'fulfillment_exception' AND h.status = 'active'
            -- metadata is forgeable; created_by is not. Every hold an operator
            -- placed carries one, so a human hold can never be selected here.
            AND h.created_by IS NULL
            -- Delivery proof is semantically inapplicable to a terminal order:
            -- auto-releasing there would assert something that never happened.
            AND o.status NOT IN ('cancelled', 'refunded')
            -- A hold that names its shipment may only be healed by that shipment.
            -- One shipment per order holds today (fulfillment_shipments has a
            -- UNIQUE on order_id), so this fails closed if that ever relaxes.
            AND (h.metadata->>'shipmentId' IS NULL
                 OR h.metadata->>'shipmentId' = s.id::text)
            AND s.status = 'delivered' AND s.delivered_at IS NOT NULL
            AND op.occurred_at < s.delivered_at
          ORDER BY s.delivered_at ASC`,
      );
      return rows.map((row) => ({
        hold_id: requiredString(row.hold_id),
        order_id: requiredString(row.order_id),
        fulfillment_order_id: requiredString(row.fulfillment_order_id),
        cleared_evidence_id: requiredString(row.cleared_evidence_id),
        cleared_provider_status: "exception",
        cleared_provider_sub_status: null,
        cleared_occurred_at: date(row.cleared_occurred_at),
        order_number: nullableString(row.order_number),
        delivered_at: date(row.delivered_at),
      }));
    },
    async createSystemHold(input: {
      idempotencyKey: string;
      orderId: string;
      note?: string | null;
      metadata?: Record<string, unknown>;
    }) {
      return holdResponse(executor, await call(executor, "oms_create_system_hold", {
        p_idempotency_key: input.idempotencyKey,
        p_order_id: input.orderId,
        p_reason: "fulfillment_exception",
        p_note: input.note ?? null,
        p_metadata: input.metadata ?? {},
      }));
    },
    async releaseDelivered(row: BackfillRow) {
      await call(executor, "oms_release_hold", {
        p_idempotency_key: `commerce-heal:provider-exception:${row.hold_id}`,
        p_hold_id: row.hold_id,
        p_note: "delivery evidence confirmed",
        p_actor_id: null,
        p_proof_grade: "delivered",
        p_metadata: {
          shipmentId: row.fulfillment_order_id,
          deliveredAt: row.delivered_at,
          evidenceId: row.cleared_evidence_id,
        },
      });
    },
  };
}

async function holdResponse(
  executor: PgQueryExecutor,
  raw: unknown,
): Promise<AdminCommerceOrderHoldResponse> {
  const value = object(raw) as PublicHoldResponse;
  const hold = object(value.hold);
  const id = requiredString(hold.id);
  const { rows } = await executor.query(
    `SELECT created_at, released_at FROM commerce_order_holds WHERE id = $1`,
    [id],
  );
  if (!rows[0]) throw new CommerceOmsPersistenceError("Commerce OMS hold readback failed");
  return {
    contractVersion: COMMERCE_CONTRACT_VERSION,
    hold: {
      id,
      orderId: requiredString(hold.orderId),
      status: requiredString(hold.status) as AdminCommerceOrderHoldResponse["hold"]["status"],
      reason: requiredString(hold.reason) as AdminCommerceOrderHoldResponse["hold"]["reason"],
      note: nullableString(hold.note),
      createdAt: date(rows[0].created_at),
      releasedAt: rows[0].released_at ? date(rows[0].released_at) : null,
    },
    operationId: requiredString(value.operationId),
    replayed: value.replayed === true,
  };
}

function transitionResponse(raw: unknown): AdminCommerceOrderMarkRefundedResponse {
  const value = object(raw);
  return {
    contractVersion: COMMERCE_CONTRACT_VERSION,
    orderId: requiredString(value.orderId),
    status: requiredString(value.status) as AdminCommerceOrderMarkRefundedResponse["status"],
    replayed: value.replayed === true,
  };
}

async function call(
  executor: PgQueryExecutor,
  functionName: string,
  args: Record<string, unknown>,
): Promise<unknown> {
  const keys = Object.keys(args);
  const namedArgs = keys.map((key, index) => `"${key}" => $${index + 1}`).join(", ");
  try {
    const { rows } = await executor.query(
      `SELECT ${functionName}(${namedArgs}) AS value`,
      keys.map((key) => parameter(args[key])),
    );
    return rows[0]?.value;
  } catch (error) {
    const code = object(error).code;
    if (code === "22023" || code === "23503" || code === "23505") {
      throw new CommerceOmsConflictError("Commerce OMS operation refused", { code });
    }
    throw new CommerceOmsPersistenceError("Commerce OMS operation failed", { code });
  }
}

function unsupported(): never {
  throw new CommerceOmsPersistenceError("Commerce OMS rich managed projection is unavailable on this bundle");
}
function object(value: unknown): Record<string, unknown> { return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {}; }
function requiredString(value: unknown): string { if (typeof value !== "string" || !value) throw new CommerceOmsPersistenceError("Commerce OMS response invalid"); return value; }
function nullableString(value: unknown): string | null { return typeof value === "string" ? value : null; }
function date(value: unknown): string { return value instanceof Date ? value.toISOString() : requiredString(value); }
function parameter(value: unknown): unknown {
  return value !== null && typeof value === "object" ? JSON.stringify(value) : value;
}
