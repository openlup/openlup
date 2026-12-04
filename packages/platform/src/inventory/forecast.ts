import { z } from "zod";
import { INVENTORY_CONTRACT_VERSION, availableNow, type InventoryStockLine } from "@openlup/core/inventory";
import type { InventoryForecastDemandLine, InventoryForecastResponse, InventoryForecastSupplyLine, InventorySubscriptionForecastResponse } from "./contracts/index.js";
import type { InventoryProviderStockLine, InventoryHardReservationLine } from "./contracts/forecast.js";
import { createInventorySubscriptionForecastResponseSchema } from "./schemas.js";
import {
  calculateSubscriptionForecastSkus,
  calculateSubscriptionForecastTotals,
} from "./subscriptionForecastCalculation.js";

const uuidSchema = z.guid();
const datetimeSchema = z.string().datetime({ offset: true });
const quantitySchema = z.number().int().nonnegative();
const positiveQuantitySchema = z.number().int().positive();

const inventoryForecastShortageSchema = z.object({
  skuId: uuidSchema,
  sku: z.string().trim().min(1),
  dueAt: datetimeSchema,
  demandQuantity: positiveQuantitySchema,
  availableOrExpectedQuantity: quantitySchema,
  missingQuantity: positiveQuantitySchema,
}).strict();

const inventoryForecastResponseSchema = z.object({
  contractVersion: z.literal(INVENTORY_CONTRACT_VERSION),
  shortages: z.array(inventoryForecastShortageSchema),
}).strict();

export function forecastSubscriptionInventoryShortages(input: {
  demand: InventoryForecastDemandLine[];
  supply: InventoryForecastSupplyLine[];
  stock: InventoryStockLine[];
}): InventoryForecastResponse {
  const demand = input.demand
    .filter((line) => !["skipped", "cancelled"].includes(line.status))
    .sort((a, b) => Date.parse(a.dueAt) - Date.parse(b.dueAt));
  const runningAvailable = input.stock.reduce<Record<string, number>>((available, line) => {
    available[line.skuId] = (available[line.skuId] ?? 0) + availableNow(line);
    return available;
  }, {});
  const plannedSupply = input.supply
    .filter((line) => line.status === "planned")
    .sort((a, b) => Date.parse(a.expectedAt) - Date.parse(b.expectedAt));
  const usedSupplyIndexes = new Set<number>();

  const shortages = demand.flatMap((line) => {
    for (const [index, supply] of plannedSupply.entries()) {
      if (usedSupplyIndexes.has(index)) continue;
      if (supply.skuId !== line.skuId) continue;
      if (Date.parse(supply.expectedAt) > Date.parse(line.dueAt)) continue;
      runningAvailable[line.skuId] = (runningAvailable[line.skuId] ?? 0) + supply.quantity;
      usedSupplyIndexes.add(index);
    }

    const available = runningAvailable[line.skuId] ?? 0;
    if (available >= line.quantity) {
      runningAvailable[line.skuId] = available - line.quantity;
      return [];
    }

    runningAvailable[line.skuId] = 0;
    return [{
      skuId: line.skuId,
      sku: line.sku,
      dueAt: line.dueAt,
      demandQuantity: line.quantity,
      availableOrExpectedQuantity: available,
      missingQuantity: line.quantity - available,
    }];
  });

  return inventoryForecastResponseSchema.parse({
    contractVersion: INVENTORY_CONTRACT_VERSION,
    shortages,
  });
}

export function buildSubscriptionInventoryForecast(input: {
  generatedAt: string;
  horizonDays: number;
  protectionDays: number;
  providerCurrent: InventoryProviderStockLine[];
  openHardReservations: InventoryHardReservationLine[];
  stock: InventoryStockLine[];
  demand: InventoryForecastDemandLine[];
  supply: InventoryForecastSupplyLine[];
  activeSubscriptionCount: number;
  excludedSubscriptionCount: number;
}, config: { stockMasterProvider: string; providerSchema: z.ZodType<string> }): InventorySubscriptionForecastResponse {
  const inventorySubscriptionForecastResponseSchema = createInventorySubscriptionForecastResponseSchema(config.providerSchema);
  const skus = calculateSubscriptionForecastSkus(input);
  const totals = calculateSubscriptionForecastTotals(input, skus);

  return inventorySubscriptionForecastResponseSchema.parse({
    contractVersion: INVENTORY_CONTRACT_VERSION,
    generatedAt: input.generatedAt,
    stockMasterProvider: config.stockMasterProvider,
    horizonDays: input.horizonDays,
    protectionDays: input.protectionDays,
    skus,
    totals,
  });
}
