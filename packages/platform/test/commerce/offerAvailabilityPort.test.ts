import { describe, expect, it } from "vitest";

import {
  createOfferAvailabilityPort,
  type OfferAvailabilityQueryClient,
} from "../../src/commerce/server/index.js";

describe("createOfferAvailabilityPort", () => {
  it("ignores expired inventory lots when deriving sellable availability", async () => {
    const port = createOfferAvailabilityPort(
      clientWithTables({
        fulfillment_provider_stock_current: [],
        inventory_reservations: [],
        inventory_balances: [
        balanceRow({
          sku: "ITEM-A",
          onHand: 20,
          lotStatus: "available",
          lotExpiresAt: "1990-01-01T00:00:00.000Z",
        }),
        balanceRow({
          sku: "ITEM-A",
          onHand: 6,
          lotStatus: "available",
          lotExpiresAt: "1999-02-01T00:00:00.000Z",
        }),
        ],
      }),
      {
        isStockProvider: kind => kind === "stock-source",
        lowStockThreshold: 5,
        now: () => new Date("1999-01-02T10:00:00.000Z"),
      },
    );

    const [availability] = await port.getAvailability({
      items: [{
        sku: "ITEM-A",
        productSlug: "item-a",
        variantId: "variant-a",
        requestedQuantity: 1,
        checkoutMode: "one_time",
      }],
    });

    expect(availability).toMatchObject({
      status: "available",
      sellableNow: 6,
      visibleInConfigurator: true,
    });
  });

  it("uses active reservation leases rather than materialized reserved balance", async () => {
    const port = createOfferAvailabilityPort(
      clientWithTables({
        fulfillment_provider_stock_current: [
          providerRow({
            sku: "ITEM-A",
            providerForSale: 20,
            staleAfter: "1999-01-02T12:00:00.000Z",
          }),
        ],
        inventory_balances: [
          balanceRow({
            sku: "ITEM-A",
            onHand: 20,
            safetyStock: 2,
            lotStatus: "available",
            lotExpiresAt: "1999-02-01T00:00:00.000Z",
          }),
        ],
        inventory_reservations: [
          reservationRow({
            sku: "ITEM-A",
            quantity: 5,
            expiresAt: "1999-01-02T09:59:00.000Z",
          }),
          reservationRow({
            sku: "ITEM-A",
            quantity: 4,
            expiresAt: "1999-01-02T10:30:00.000Z",
          }),
          reservationRow({
            sku: "ITEM-A",
            quantity: 3,
            expiresAt: null,
          }),
        ],
      }),
      {
        isStockProvider: kind => kind === "stock-source",
        lowStockThreshold: 5,
        now: () => new Date("1999-01-02T10:00:00.000Z"),
      },
    );

    const [availability] = await port.getAvailability({
      items: [item("ITEM-A")],
    });

    expect(availability).toMatchObject({
      status: "available",
      sellableNow: 11,
      source: "inventory_provider",
      visibleInConfigurator: true,
    });
  });

  it("excludes reservations tied to cancelled orders from sellable stock", async () => {
    const port = createOfferAvailabilityPort(
      clientWithTables({
        fulfillment_provider_stock_current: [
          providerRow({
            sku: "ITEM-A",
            providerForSale: 30,
            staleAfter: "1999-01-02T12:00:00.000Z",
          }),
        ],
        inventory_balances: [],
        inventory_reservations: [
          // Legitimately committed (paid) — still reduces stock.
          reservationRow({
            sku: "ITEM-A",
            quantity: 6,
            expiresAt: null,
            orderStatus: "paid",
          }),
          // Stranded holds from terminal orders — must NOT reduce stock.
          reservationRow({
            sku: "ITEM-A",
            quantity: 12,
            expiresAt: null,
            orderStatus: "cancelled",
          }),
          reservationRow({
            sku: "ITEM-A",
            quantity: 5,
            expiresAt: null,
            orderStatus: "failed",
          }),
        ],
      }),
      { isStockProvider: kind => kind === "stock-source", now: () => new Date("1999-01-02T10:00:00.000Z") },
    );

    const [availability] = await port.getAvailability({
      items: [item("ITEM-A")],
    });

    // 30 for-sale − 6 paid hold − 0 safety = 24 (cancelled 12 + failed 5 ignored).
    expect(availability).toMatchObject({
      status: "available",
      sellableNow: 24,
      source: "inventory_provider",
    });
  });

  it("fails closed when provider stock is stale", async () => {
    const port = createOfferAvailabilityPort(
      clientWithTables({
        fulfillment_provider_stock_current: [
          providerRow({
            sku: "ITEM-A",
            providerForSale: 20,
            staleAfter: "1999-01-02T09:59:00.000Z",
          }),
        ],
        inventory_balances: [],
        inventory_reservations: [],
      }),
      { isStockProvider: kind => kind === "stock-source", now: () => new Date("1999-01-02T10:00:00.000Z") },
    );

    const [availability] = await port.getAvailability({
      items: [item("ITEM-A")],
    });

    expect(availability).toMatchObject({
      status: "out_of_stock",
      visibleInConfigurator: false,
      reasonCode: "provider_stock_stale",
    });
  });

  it("pushes eq('status', 'reserved') before in() on inventory_reservations when supported and preserves JS status filtering", async () => {
    const callOrder: Array<{ table: string; method: string; args: unknown[] }> = [];
    const tables: Record<string, unknown[]> = {
      fulfillment_provider_stock_current: [
        providerRow({
          sku: "ITEM-A",
          providerForSale: 25,
          staleAfter: "1999-01-02T12:00:00.000Z",
        }),
      ],
      inventory_balances: [],
      inventory_reservations: [
        reservationRow({
          sku: "ITEM-A",
          quantity: 4,
          expiresAt: null,
        }),
        {
          ...reservationRow({
            sku: "ITEM-A",
            quantity: 9,
            expiresAt: null,
          }),
          status: "released",
        },
      ],
    };

    const client: OfferAvailabilityQueryClient = {
      from(table: string) {
        const builder = {
          select(...args: unknown[]) {
            callOrder.push({ table, method: "select", args });
            return builder;
          },
          eq(column: string, value: unknown) {
            callOrder.push({ table, method: "eq", args: [column, value] });
            return builder;
          },
          in(column: string, values: unknown[]) {
            callOrder.push({ table, method: "in", args: [column, values] });
            return Promise.resolve({ data: tables[table] ?? [], error: null });
          },
          then: undefined as unknown as OfferAvailabilityQueryClient["from"] extends (t: string) => infer R ? R extends PromiseLike<infer T> ? PromiseLike<T>["then"] : never : never,
        };
        return builder as unknown as ReturnType<OfferAvailabilityQueryClient["from"]>;
      },
    };

    const port = createOfferAvailabilityPort(client, {
      isStockProvider: (kind) => kind === "stock-source",
      now: () => new Date("1999-01-02T10:00:00.000Z"),
    });

    const [availability] = await port.getAvailability({ items: [item("ITEM-A")] });

    expect(availability).toMatchObject({
      status: "available",
      sellableNow: 21,
      source: "inventory_provider",
    });

    const reservationCalls = callOrder.filter((entry) => entry.table === "inventory_reservations");
    expect(reservationCalls.map((entry) => entry.method)).toEqual(["select", "eq", "in"]);
    expect(reservationCalls[1]?.args).toEqual(["status", "reserved"]);
    expect(reservationCalls[2]?.args).toEqual(["catalog_skus.sku", ["ITEM-A"]]);
  });

  it("chunks SKU queries in batches of 100 and merges rows across chunks", async () => {
    const skuCount = 205;
    const skus = Array.from({ length: skuCount }, (_, index) => `SKU-${String(index + 1).padStart(3, "0")}`);
    const inBatchesByTable: Record<string, string[][]> = {
      fulfillment_provider_stock_current: [],
      inventory_balances: [],
      inventory_reservations: [],
    };
    const balanceRows = [
      balanceRow({ sku: skus[0]!, onHand: 30, lotStatus: "available", lotExpiresAt: null }),
      balanceRow({ sku: skus[100]!, onHand: 15, lotStatus: "available", lotExpiresAt: null }),
      balanceRow({ sku: skus[204]!, onHand: 8, lotStatus: "available", lotExpiresAt: null }),
    ];
    const reservationRows = [
      reservationRow({ sku: skus[0]!, quantity: 5, expiresAt: null }),
      reservationRow({ sku: skus[100]!, quantity: 3, expiresAt: null }),
      reservationRow({ sku: skus[204]!, quantity: 2, expiresAt: null }),
    ];

    const client: OfferAvailabilityQueryClient = {
      from(table: string) {
        return {
          select() {
            return {
              in: async (_column: string, values: unknown[]) => {
                const batch = values as string[];
                inBatchesByTable[table]!.push(batch);
                const batchSet = new Set(batch);
                if (table === "inventory_balances") {
                  return {
                    data: balanceRows.filter((row) => batchSet.has(row.catalog_skus.sku)),
                    error: null,
                  };
                }
                if (table === "inventory_reservations") {
                  return {
                    data: reservationRows.filter((row) => batchSet.has(row.catalog_skus.sku)),
                    error: null,
                  };
                }
                return { data: [], error: null };
              },
            };
          },
        };
      },
    } as unknown as OfferAvailabilityQueryClient;

    const port = createOfferAvailabilityPort(client, {
      isStockProvider: () => false,
      lowStockThreshold: 5,
      now: () => new Date("1999-01-02T10:00:00.000Z"),
    });

    // Include a duplicate SKU to ensure deduplication runs prior to chunking.
    const results = await port.getAvailability({
      items: [item(skus[0]!), ...skus.map((sku) => item(sku))],
    });

    expect(results).toHaveLength(skuCount + 1);
    for (const table of Object.keys(inBatchesByTable)) {
      expect(inBatchesByTable[table]!.map((batch) => batch.length)).toEqual([100, 100, 5]);
    }
    expect(results[0]).toMatchObject({ sku: skus[0], sellableNow: 25, status: "available" });
    expect(results[1]).toMatchObject({ sku: skus[0], sellableNow: 25, status: "available" });
    expect(results[101]).toMatchObject({ sku: skus[100], sellableNow: 12, status: "available" });
    expect(results[205]).toMatchObject({ sku: skus[204], sellableNow: 6, status: "available" });
    expect(results[50]).toMatchObject({ sku: skus[49], sellableNow: null, status: "unknown" });
  });

  it("fails closed to unknown availability if any SKU chunk query fails", async () => {
    const skus = Array.from({ length: 120 }, (_, index) => `ERR-SKU-${index + 1}`);
    let reservationCall = 0;
    const client: OfferAvailabilityQueryClient = {
      from(table: string) {
        return {
          select() {
            return {
              in: async () => {
                if (table === "inventory_reservations") {
                  reservationCall += 1;
                  if (reservationCall === 2) {
                    return { data: null, error: { code: "timeout", message: "query timeout" } };
                  }
                }
                return { data: [], error: null };
              },
            };
          },
        };
      },
    } as unknown as OfferAvailabilityQueryClient;

    const port = createOfferAvailabilityPort(client, { isStockProvider: () => false });
    const results = await port.getAvailability({ items: skus.map((sku) => item(sku)) });

    expect(results).toHaveLength(120);
    expect(results.every((entry) => entry.status === "unknown" && entry.reasonCode === "inventory_read_failed")).toBe(true);
  });

  it("accepts lowStockThreshold=0 and rejects invalid thresholds on port creation", async () => {
    const client = clientWithTables({
      fulfillment_provider_stock_current: [],
      inventory_reservations: [],
      inventory_balances: [balanceRow({ sku: "ITEM-A", onHand: 1, lotStatus: "available", lotExpiresAt: null })],
    });
    const port = createOfferAvailabilityPort(client, { isStockProvider: () => false, lowStockThreshold: 0 });
    expect(await port.getAvailability({ items: [item("ITEM-A")] })).toMatchObject([{ status: "available" }]);

    for (const invalid of [-1, 1.5, NaN, Infinity, -Infinity, 2147483648, null as unknown as number]) {
      expect(() => createOfferAvailabilityPort(client, {
        isStockProvider: () => false,
        lowStockThreshold: invalid,
      })).toThrow("offer_low_stock_threshold_invalid");
    }
  });
});

function clientWithTables(tables: Record<string, unknown[]>): OfferAvailabilityQueryClient {
  return {
    from(table: string) {
      return {
        select() {
          return {
            in: async () => ({ data: tables[table] ?? [], error: null }),
          };
        },
      };
    },
  } as unknown as OfferAvailabilityQueryClient;
}

function item(sku: string) {
  return {
    sku,
    productSlug: "item-a" as const,
    variantId: "variant-a",
    requestedQuantity: 1,
    checkoutMode: "one_time" as const,
  };
}

function balanceRow(input: {
  sku: string;
  onHand: number;
  safetyStock?: number;
  lotStatus: string | null;
  lotExpiresAt: string | null;
}) {
  return {
    on_hand: input.onHand,
    unavailable: 0,
    safety_stock: input.safetyStock ?? 0,
    catalog_skus: { sku: input.sku },
    inventory_locations: { status: "active", fulfillable: true },
    inventory_lots: { status: input.lotStatus, expires_at: input.lotExpiresAt },
  };
}

function providerRow(input: {
  sku: string;
  providerForSale: number;
  staleAfter: string;
}) {
  return {
    sku: input.sku,
    provider_kind: "stock-source",
    provider_for_sale_quantity: input.providerForSale,
    last_synced_at: "1999-01-02T09:00:00.000Z",
    stale_after: input.staleAfter,
  };
}

function reservationRow(input: {
  sku: string;
  quantity: number;
  expiresAt: string | null;
  orderStatus?: string;
}) {
  return {
    quantity: input.quantity,
    status: "reserved",
    expires_at: input.expiresAt,
    catalog_skus: { sku: input.sku },
    // Non-terminal by default so existing cases keep counting the hold.
    commerce_orders: { status: input.orderStatus ?? "pending_payment" },
  };
}
