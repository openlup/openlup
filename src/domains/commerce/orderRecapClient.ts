import { requestBff, type BffRequestOptions } from "@/lib/bff/client";
import {
  ORDER_RECAP_V2_CONTRACT_VERSION,
  ORDER_RECAP_V3_CONTRACT_VERSION,
  ORDER_RECAP_V4_CONTRACT_VERSION,
  orderRecapResponseSchema,
  orderRecapV3ResponseSchema,
  orderRecapV4ResponseSchema,
  type OrderRecapRequest,
  type OrderRecapResponse,
  type OrderRecapV3Response,
  type OrderRecapV4Response,
} from "./orderRecapContracts";

export function getCommerceOrderRecap(
  request: OrderRecapRequest & { contractVersion: typeof ORDER_RECAP_V3_CONTRACT_VERSION },
  options?: BffRequestOptions,
): Promise<OrderRecapV3Response>;
export function getCommerceOrderRecap(
  request: OrderRecapRequest & { contractVersion: typeof ORDER_RECAP_V4_CONTRACT_VERSION },
  options?: BffRequestOptions,
): Promise<OrderRecapV4Response>;
export function getCommerceOrderRecap(
  request: Omit<OrderRecapRequest, "contractVersion"> & {
    contractVersion?: typeof ORDER_RECAP_V2_CONTRACT_VERSION;
  },
  options?: BffRequestOptions,
): Promise<OrderRecapResponse>;
export function getCommerceOrderRecap(
  request: OrderRecapRequest,
  options: BffRequestOptions = {},
): Promise<OrderRecapResponse | OrderRecapV3Response | OrderRecapV4Response> {
  const params = new URLSearchParams({
    orderId: request.orderId,
    clientId: request.clientId,
  });
  if (request.recapToken) {
    params.set("recapToken", request.recapToken);
  }
  if (request.contractVersion) {
    params.set("contractVersion", request.contractVersion);
  }
  const url = `/api/bff/commerce/order-recap?${params.toString()}`;
  if (request.contractVersion === ORDER_RECAP_V3_CONTRACT_VERSION) {
    return requestBff(url, orderRecapV3ResponseSchema, {
      ...options,
      method: "GET",
    });
  }
  if (request.contractVersion === ORDER_RECAP_V4_CONTRACT_VERSION) {
    return requestBff(url, orderRecapV4ResponseSchema, {
      ...options,
      method: "GET",
    });
  }
  return requestBff(url, orderRecapResponseSchema, {
    ...options,
    method: "GET",
  });
}
