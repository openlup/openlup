import { requestBff, withBearerAuth, type BffRequestOptions } from "@/lib/bff/client";
import {
  adminInventoryStockAdjustmentRequestSchema,
  inventorySubscriptionForecastResponseSchema,
  inventoryAtpResultSchema,
  inventoryReservationsListResponseSchema,
  inventoryStockAdjustmentResponseSchema,
  inventoryStockListResponseSchema,
  type AdminInventoryReservationsRequest,
  type AdminInventoryStockAdjustmentRequest,
  type AdminInventoryStockRequest,
  type AdminInventorySubscriptionForecastRequest,
  type InventoryAtpRequest,
  type InventoryAtpResult,
  type InventoryReservationsListResponse,
  type InventoryStockAdjustmentResponse,
  type InventoryStockListResponse,
  type InventorySubscriptionForecastResponse,
} from "./contracts";

export function getAdminInventoryStock(
  accessToken: string,
  request: AdminInventoryStockRequest = { page: 1, pageSize: 25, includeZero: false },
  options: BffRequestOptions = {},
): Promise<InventoryStockListResponse> {
  return requestBff(
    `/api/bff/admin/inventory/stock?${new URLSearchParams(toQuery(request))}`,
    inventoryStockListResponseSchema,
    { ...withBearerAuth(accessToken, options), method: "GET" },
  );
}

export function getAdminInventoryReservations(
  accessToken: string,
  request: AdminInventoryReservationsRequest = { page: 1, pageSize: 25 },
  options: BffRequestOptions = {},
): Promise<InventoryReservationsListResponse> {
  return requestBff(
    `/api/bff/admin/inventory/reservations?${new URLSearchParams(toQuery(request))}`,
    inventoryReservationsListResponseSchema,
    { ...withBearerAuth(accessToken, options), method: "GET" },
  );
}

export function checkAdminInventoryAtp(
  accessToken: string,
  request: InventoryAtpRequest,
  options: BffRequestOptions = {},
): Promise<InventoryAtpResult> {
  return requestBff("/api/bff/admin/inventory/atp-check", inventoryAtpResultSchema, {
    ...withBearerAuth(accessToken, options),
    method: "POST",
    body: request,
  });
}

export function getAdminInventorySubscriptionForecast(
  accessToken: string,
  request: AdminInventorySubscriptionForecastRequest = { horizonDays: 60, protectionDays: 45 },
  options: BffRequestOptions = {},
): Promise<InventorySubscriptionForecastResponse> {
  return requestBff(
    `/api/bff/admin/inventory/subscription-forecast?${new URLSearchParams(toQuery(request))}`,
    inventorySubscriptionForecastResponseSchema,
    { ...withBearerAuth(accessToken, options), method: "GET" },
  );
}

export function createAdminInventoryStockAdjustment(
  accessToken: string,
  request: AdminInventoryStockAdjustmentRequest,
  options: BffRequestOptions = {},
): Promise<InventoryStockAdjustmentResponse> {
  const body = adminInventoryStockAdjustmentRequestSchema.parse(request);
  return requestBff("/api/bff/admin/inventory/stock-adjustment", inventoryStockAdjustmentResponseSchema, {
    ...withBearerAuth(accessToken, options),
    method: "POST",
    body,
  });
}

function toQuery(request: Record<string, unknown>): Record<string, string> {
  return Object.fromEntries(
    Object.entries(request)
      .filter(([, value]) => value !== undefined)
      .map(([key, value]) => [key, String(value)]),
  );
}
