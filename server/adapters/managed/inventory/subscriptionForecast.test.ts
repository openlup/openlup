import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  readSubscriptionForecast,
} from "./subscriptionForecast.js";

const DAY_MS = 24 * 60 * 60 * 1000;
const SKU_ID = "11111111-1111-4111-8111-111111111111";
const STOCK_AUTHORITY = "omnipack";

describe("readSubscriptionForecast", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2020-01-15T12:00:00.000Z"));
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("builds the subscription forecast from managed read models only", async () => {
    const dueAt = new Date(Date.now() + 5 * DAY_MS).toISOString();
    const syncedAt = new Date(Date.now() - DAY_MS).toISOString();
    const staleAfter = new Date(Date.now() + DAY_MS).toISOString();
    const supplyAt = new Date(Date.now() + 25 * DAY_MS).toISOString();

    const forecast = await readSubscriptionForecast(client({
      fulfillment_provider_stock_current: [
        {
          provider_kind: STOCK_AUTHORITY,
          catalog_sku_id: SKU_ID,
          sku: "SKU-001",
          provider_for_sale_quantity: 12,
          last_synced_at: syncedAt,
          stale_after: staleAfter,
        },
      ],
      subscriptions: [
        { id: "sub-active", status: "active", cadence_days: 30, next_cycle_at: dueAt },
        { id: "sub-paused", status: "paused", cadence_days: 30, next_cycle_at: dueAt },
        { id: "sub-cancelled", status: "cancelled", cadence_days: 30, next_cycle_at: dueAt },
      ],
      subscription_lines: [
        { subscription_id: "sub-active", variant_id: SKU_ID, qty: 5 },
        { subscription_id: "sub-paused", variant_id: SKU_ID, qty: 99 },
      ],
      catalog_skus: [
        { id: SKU_ID, sku: "SKU-001" },
      ],
      inventory_reservations: [
        { sku_id: SKU_ID, quantity: 2, metadata: { providerKind: STOCK_AUTHORITY }, status: "reserved" },
        { sku_id: SKU_ID, quantity: 9, metadata: { providerKind: "alternate" }, status: "reserved" },
      ],
      inventory_balances: [
        {
          sku_id: SKU_ID,
          location_id: "loc-1",
          lot_id: null,
          on_hand: 20,
          reserved: 0,
          unavailable: 0,
          incoming: 0,
          safety_stock: 1,
          catalog_skus: { sku: "SKU-001" },
          inventory_locations: { code: "primary", kind: "internal_warehouse", status: "active", fulfillable: true },
          inventory_lots: null,
        },
      ],
      inventory_supply_plans: [
        { sku_id: SKU_ID, quantity: 10, expected_at: supplyAt, status: "planned" },
      ],
    }) as never, { horizonDays: 60, protectionDays: 45 });

    expect(forecast.totals.activeSubscriptionCount).toBe(1);
    expect(forecast.totals.excludedSubscriptionCount).toBe(2);
    expect(forecast.skus).toEqual([
      expect.objectContaining({
        skuId: SKU_ID,
        sku: "SKU-001",
        providerCurrentForSale: 12,
        openHardReservations: 2,
        safetyStock: 1,
        sellableNow: 9,
        activeSubscriptionDemand30: 5,
        activeSubscriptionDemand45: 10,
        activeSubscriptionDemand60: 10,
        plannedSupply: 10,
        horizonMissingQty: 0,
        protectionMissingQty: 0,
        missingQty: 0,
        recommendedProductionQty: 0,
      }),
    ]);
  });

  it("paginates beyond 1000 rows and chunks .in() filters at 200 unique IDs", async () => {
    const dueAt = new Date(Date.now() + 5 * DAY_MS).toISOString();
    const totalSubscriptions = 1005;
    const activeCount = 205;
    const subscriptions = Array.from({ length: totalSubscriptions }, (_, idx) => ({
      id: `sub-${String(idx).padStart(4, "0")}`,
      status: idx < activeCount ? "active" : "paused",
      cadence_days: 30,
      next_cycle_at: dueAt,
    }));
    const skuIds = Array.from({ length: activeCount }, (_, idx) =>
      `22222222-2222-4222-8222-${String(idx).padStart(12, "0")}`,
    );
    const subscriptionLines = skuIds.map((skuId, idx) => ({
      id: `line-${String(idx).padStart(4, "0")}`,
      subscription_id: subscriptions[idx]!.id,
      variant_id: skuId,
      qty: 1,
    }));
    const catalogSkus = skuIds.map((skuId, idx) => ({
      id: skuId,
      sku: `SKU-${String(idx).padStart(4, "0")}`,
    }));

    const rangeCalls: Array<{ table: string; from: number; to: number }> = [];
    const inCalls: Array<{ table: string; column: string; size: number }> = [];

    const forecast = await readSubscriptionForecast(client({
      fulfillment_provider_stock_current: [],
      subscriptions,
      subscription_lines: subscriptionLines,
      catalog_skus: catalogSkus,
      inventory_reservations: [],
      inventory_balances: [],
      inventory_supply_plans: [],
    }, { rangeCalls, inCalls }) as never, { horizonDays: 30, protectionDays: 15 });

    expect(forecast.totals.activeSubscriptionCount).toBe(activeCount);
    expect(forecast.totals.excludedSubscriptionCount).toBe(totalSubscriptions - activeCount);
    expect(forecast.skus).toHaveLength(activeCount);

    expect(rangeCalls.filter((call) => call.table === "subscriptions")).toEqual([
      { table: "subscriptions", from: 0, to: 999 },
      { table: "subscriptions", from: 1000, to: 1999 },
    ]);
    expect(inCalls.filter((call) => call.table === "subscription_lines").map((call) => call.size)).toEqual([200, 5]);
    expect(inCalls.filter((call) => call.table === "catalog_skus").map((call) => call.size)).toEqual([200, 5]);
  });
});

function client(
  tables: Record<string, Array<Record<string, unknown>>>,
  spies?: {
    rangeCalls: Array<{ table: string; from: number; to: number }>;
    inCalls: Array<{ table: string; column: string; size: number }>;
  },
) {
  return {
    from(table: string) {
      return query(table, tables[table] ?? [], spies);
    },
  };
}

function query(
  table: string,
  rows: Array<Record<string, unknown>>,
  spies?: {
    rangeCalls: Array<{ table: string; from: number; to: number }>;
    inCalls: Array<{ table: string; column: string; size: number }>;
  },
) {
  const filters: Array<{ column: string; value: unknown }> = [];
  const inFilters: Array<{ column: string; values: unknown[] }> = [];
  const applyFilters = () =>
    rows.filter((row) =>
      filters.every((filter) => row[filter.column] === filter.value)
      && inFilters.every((filter) => filter.values.includes(row[filter.column]))
    );
  const builder = {
    select: () => builder,
    eq: (column: string, value: unknown) => {
      filters.push({ column, value });
      return builder;
    },
    in: (column: string, values: unknown[]) => {
      inFilters.push({ column, values });
      spies?.inCalls.push({ table, column, size: values.length });
      return builder;
    },
    order: () => builder,
    range: (from: number, to: number) => {
      spies?.rangeCalls.push({ table, from, to });
      return Promise.resolve({ data: applyFilters().slice(from, to + 1), error: null });
    },
    then: (resolve: (value: { data: unknown[]; error: null }) => unknown) => {
      return Promise.resolve({ data: applyFilters(), error: null }).then(resolve);
    },
  };
  return builder;
}
