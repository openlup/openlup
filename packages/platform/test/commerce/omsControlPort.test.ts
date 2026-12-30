import { describe, expect, it, vi } from "vitest";
import type { PgQueryExecutor } from "../../src/data/index.js";
import { createPostgresCommerceOmsPort } from "../../src/commerce/server/postgres/omsControl.js";
import {
  OMS_CSV_EXPORT_MAX_ROWS,
  OmsExportRowLimitExceededError,
  formatOmsOrdersCsv,
} from "../../src/commerce/oms/omsCsvExport.js";

const ORDER_1 = "11111111-1111-4111-8111-111111111111";
const CLIENT_1 = "22222222-2222-4222-8222-222222222222";
const ACTOR_1 = "33333333-3333-4333-8333-333333333333";
const ITEM_1 = "44444444-4444-4444-8444-444444444444";
const SKU_1 = "55555555-5555-4555-8555-555555555555";
const SHIPMENT_1 = "66666666-6666-4666-8666-666666666666";
const HOLD_1 = "77777777-7777-4777-8777-777777777777";
const NOTE_1 = "88888888-8888-4888-8888-888888888888";
const INTENT_1 = "99999999-9999-4999-8999-999999999999";

describe("createPostgresCommerceOmsPort read + notes + CSV export", () => {
  it("lists orders using parameterized filters and batched companion queries", async () => {
    const query = vi.fn(async (sql: string, params: unknown[] = []) => {
      if (sql.includes("count(*)::integer AS total_count")) return { rows: [{ total_count: 1 }] };
      if (sql.includes("FROM public.commerce_orders o")) {
        expect(params).toContain("paid");
        expect(params).toContain("%buyer%");
        return {
          rows: [{
            id: ORDER_1,
            client_id: CLIENT_1,
            status: "paid",
            source_kind: "web",
            source_order_ref: null,
            total_amount_minor: 4900,
            currency_code: "XTS",
            subscription_cycle_id: null,
            metadata: { orderNumber: "OL-1001" },
            created_at: "2026-12-01T10:00:00.000Z",
            updated_at: "2026-12-01T10:05:00.000Z",
            subscription_id: null,
            cycle_status: null,
          }],
        };
      }
      if (sql.includes("FROM public.clients WHERE id = ANY")) {
        return { rows: [{ id: CLIENT_1, email: "buyer@example.test", first_name: "Jan", last_name: "Nowak", phone: null, lifecycle_stage: "customer" }] };
      }
      if (sql.includes("FROM public.commerce_order_holds")) return { rows: [] };
      if (sql.includes("FROM public.commerce_settlement_intents")) {
        return { rows: [{ id: INTENT_1, order_id: ORDER_1, status: "settled", external_ref: "pi_1", updated_at: "2026-12-01T10:01:00.000Z" }] };
      }
      if (sql.includes("FROM public.commerce_order_items")) {
        return { rows: [{ id: ITEM_1, order_id: ORDER_1, sku_id: SKU_1, sku: "SKU-A", quantity: 2, unit_amount_minor: 2450, line_amount_minor: 4900 }] };
      }
      if (sql.includes("FROM public.fulfillment_shipments")) {
        return { rows: [{ id: SHIPMENT_1, order_id: ORDER_1, port_key: "default", provider_type: "standard", status: "packed", replaces_shipment_id: null, sequence_no: 1, delivered_at: null, created_at: "2026-12-01T10:02:00.000Z", updated_at: "2026-12-01T10:03:00.000Z" }] };
      }
      return { rows: [] };
    });

    const port = createPostgresCommerceOmsPort({ query } as unknown as PgQueryExecutor);
    const list = await port.listOrders({ page: 1, pageSize: 25, status: "paid", search: "buyer", sort: "created_desc" });

    expect(list.totalCount).toBe(1);
    expect(list.orders).toHaveLength(1);
    expect(list.orders[0]?.orderNumber).toBe("OL-1001");
    expect(list.orders[0]?.customer?.email).toBe("buyer@example.test");
    expect(list.orders[0]?.total).toEqual({ amountMinor: 4900, currency: "XTS" });
    expect(list.orders[0]?.paymentStatus).toBe("succeeded");
  });

  it("loads full order detail merging commerce_order_notes and computing actionEligibility", async () => {
    const query = vi.fn(async (sql: string) => {
      if (sql.includes("FROM public.commerce_orders o")) {
        return {
          rows: [{
            id: ORDER_1,
            client_id: CLIENT_1,
            status: "paid",
            source_kind: "web",
            source_order_ref: null,
            total_amount_minor: 4900,
            currency_code: "XTS",
            subscription_cycle_id: null,
            metadata: { orderNumber: "OL-1001" },
            created_at: "2026-12-01T10:00:00.000Z",
            updated_at: "2026-12-01T10:05:00.000Z",
            subscription_id: null,
            cycle_status: null,
          }],
        };
      }
      if (sql.includes("FROM public.commerce_order_holds")) {
        return {
          rows: [{
            id: HOLD_1,
            order_id: ORDER_1,
            status: "active",
            reason: "manual_support",
            note: "verify address",
            created_at: "2026-12-01T10:02:00.000Z",
            released_at: null,
          }],
        };
      }
      if (sql.includes("commerce_order_notes_list")) {
        return {
          rows: [{
            notes: [{
              id: NOTE_1,
              order_id: ORDER_1,
              author_actor_id: ACTOR_1,
              visibility: "internal",
              body: "Called customer",
              redacted_at: null,
              metadata: {},
              created_at: "2026-12-01T10:06:00.000Z",
            }],
          }],
        };
      }
      if (sql.includes("FROM public.commerce_order_items")) {
        return { rows: [{ id: ITEM_1, order_id: ORDER_1, sku_id: SKU_1, sku: "SKU-A", quantity: 1, unit_amount_minor: 4900, line_amount_minor: 4900 }] };
      }
      if (sql.includes("FROM public.commerce_settlement_intents")) {
        return { rows: [{ id: INTENT_1, order_id: ORDER_1, status: "settled", external_ref: "pi_1", updated_at: "2026-12-01T10:01:00.000Z" }] };
      }
      return { rows: [] };
    });

    const port = createPostgresCommerceOmsPort({ query } as unknown as PgQueryExecutor);
    const detail = await port.getOrderDetail({ orderId: ORDER_1 });

    expect(detail).not.toBeNull();
    expect(detail?.order.lines).toHaveLength(1);
    expect(detail?.order.lines[0]?.effectiveTotal).toEqual({ amountMinor: 4900, currency: "XTS" });
    expect(detail?.order.actionEligibility.releaseHold.allowed).toBe(true);
    expect(detail?.order.operations.some((op) => op.type === "support_note" && op.payload.note === "Called customer")).toBe(true);
  });

  it("writes notes strictly to commerce_order_notes and replays idempotently", async () => {
    const query = vi.fn(async (sql: string) => {
      expect(sql).not.toContain("commerce_order_operations");
      if (sql.includes("commerce_order_note_add")) {
        return {
          rows: [{
            note: {
              id: NOTE_1,
              order_id: ORDER_1,
              author_actor_id: ACTOR_1,
              visibility: "customer",
              body: "Parcel left at reception",
              redacted_at: null,
              metadata: { visibility: "customer" },
              created_at: "2026-12-01T11:00:00.000Z",
              replayed: false,
            },
          }],
        };
      }
      return { rows: [] };
    });

    const port = createPostgresCommerceOmsPort({ query } as unknown as PgQueryExecutor);
    const res = await port.addNote({
      idempotencyKey: "note-key-12345678",
      orderId: ORDER_1,
      actorUserId: ACTOR_1,
      note: "Parcel left at reception",
      metadata: { visibility: "customer" },
    });

    expect(res.replayed).toBe(false);
    expect(res.operation.type).toBe("support_note");
    expect(res.operation.payload.visibility).toBe("customer");
  });

  it("escapes CSV cells RFC-4180 safely and rejects exports exceeding 5,000 rows", async () => {
    const port = createPostgresCommerceOmsPort({
      query: vi.fn(async (sql: string) => {
        if (sql.includes("count(*)::integer")) return { rows: [{ total_count: 1 }] };
        if (sql.includes("FROM public.commerce_orders o")) {
          return {
            rows: [{
              id: ORDER_1,
              client_id: CLIENT_1,
              status: "paid",
              source_kind: "web",
              source_order_ref: null,
              total_amount_minor: 1500,
              currency_code: "USD",
              subscription_cycle_id: null,
              metadata: { orderNumber: "OL, \"1\"" },
              created_at: "2026-12-01T10:00:00.000Z",
              updated_at: "2026-12-01T10:00:00.000Z",
              subscription_id: null,
              cycle_status: null,
            }],
          };
        }
        if (sql.includes("FROM public.clients WHERE")) {
          return { rows: [{ id: CLIENT_1, email: "=cmd@example.test", first_name: null, last_name: null, phone: null, lifecycle_stage: "customer" }] };
        }
        return { rows: [] };
      }),
    } as unknown as PgQueryExecutor);

    const list = await port.listOrders({ page: 1, pageSize: 10, sort: "created_desc" });
    const csv = formatOmsOrdersCsv(list.orders);
    expect(csv).toContain("\"OL, \"\"1\"\"\"");
    expect(csv).toContain("'=cmd@example.test");

    expect(() => formatOmsOrdersCsv([], { totalCount: OMS_CSV_EXPORT_MAX_ROWS + 1 }))
      .toThrowError(OmsExportRowLimitExceededError);
    try {
      formatOmsOrdersCsv([], { totalCount: 5001 });
    } catch (error) {
      expect((error as { code: string }).code).toBe("oms_export_row_limit_exceeded");
    }
  });

  it("maps SQLSTATE 23503 foreign-key violation in addNote to CommerceOmsConflictError order_not_found", async () => {
    const port = createPostgresCommerceOmsPort({
      query: vi.fn(async () => {
        const err = Object.assign(new Error("insert or update on table \"commerce_order_notes\" violates foreign key constraint"), { code: "23503" });
        throw err;
      }),
    } as unknown as PgQueryExecutor);

    await expect(port.addNote({
      idempotencyKey: "missing-order-note-key-1",
      orderId: ORDER_1,
      actorUserId: ACTOR_1,
      note: "Order missing",
    })).rejects.toMatchObject({ name: "CommerceOmsConflictError", details: { code: "order_not_found" } });
  });

  it("projects pricingSummary.tax for tax-exclusive order rows and omits it for tax-inclusive rows", async () => {
    const ORDER_2 = "11111111-1111-4111-8111-111111111112";
    const ORDER_3 = "11111111-1111-4111-8111-111111111113";
    const query = vi.fn(async (sql: string) => {
      if (sql.includes("count(*)::integer AS total_count")) return { rows: [{ total_count: 3 }] };
      if (sql.includes("FROM public.commerce_orders o")) {
        return {
          rows: [
            {
              id: ORDER_1,
              client_id: CLIENT_1,
              status: "paid",
              source_kind: "web",
              source_order_ref: null,
              subtotal_cents: 10000,
              discount_cents: 0,
              shipping_cents: 500,
              shipping_discount_cents: 0,
              tax_minor: 888,
              tax_included: false,
              total_amount_minor: 11388,
              currency_code: "USD",
              subscription_cycle_id: null,
              metadata: { orderNumber: "US-1001" },
              created_at: "2035-12-01T10:00:00.000Z",
              updated_at: "2035-12-01T10:05:00.000Z",
              subscription_id: null,
              cycle_status: null,
            },
            {
              id: ORDER_2,
              client_id: CLIENT_1,
              status: "paid",
              source_kind: "web",
              source_order_ref: null,
              tax_minor: 640,
              total_amount_minor: 8640,
              currency_code: "USD",
              subscription_cycle_id: null,
              metadata: {
                orderNumber: "US-1002",
                orderDraftSnapshot: {
                  taxIncluded: false,
                  totals: { subtotalGross: { amountMinor: 8000 }, taxTotal: { amountMinor: 640 } },
                },
              },
              created_at: "2035-12-01T10:00:00.000Z",
              updated_at: "2035-12-01T10:05:00.000Z",
              subscription_id: null,
              cycle_status: null,
            },
            {
              id: ORDER_3,
              client_id: CLIENT_1,
              status: "paid",
              source_kind: "web",
              source_order_ref: null,
              tax_minor: 956,
              total_amount_minor: 12900,
              currency_code: "XTS",
              subscription_cycle_id: null,
              metadata: { orderNumber: "EU-1003", orderDraftSnapshot: { taxIncluded: true } },
              created_at: "2035-12-01T10:00:00.000Z",
              updated_at: "2035-12-01T10:05:00.000Z",
              subscription_id: null,
              cycle_status: null,
            },
          ],
        };
      }
      return { rows: [] };
    });

    const port = createPostgresCommerceOmsPort({ query } as unknown as PgQueryExecutor);
    const list = await port.listOrders({ page: 1, pageSize: 25, sort: "created_desc" });

    expect(list.orders[0]?.pricingSummary.tax).toEqual({ amountMinor: 888, currency: "USD" });
    expect(list.orders[0]?.pricingSummary.finalTotal).toEqual({ amountMinor: 11388, currency: "USD" });
    expect(list.orders[1]?.pricingSummary.tax).toEqual({ amountMinor: 640, currency: "USD" });
    expect(list.orders[2]?.pricingSummary.tax).toBeUndefined();
  });
});
