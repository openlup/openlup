import { requestBff, withBearerAuth, type BffRequestOptions } from "@/lib/bff/client";
import {
  customerPaymentMethodsResponseSchema,
  type CustomerPaymentMethodsResponse,
} from "./contracts";

const PATH = "/api/bff/customers/payment-methods";

export function getCustomerPaymentMethods(
  accessToken: string,
  options: BffRequestOptions = {},
): Promise<CustomerPaymentMethodsResponse> {
  return requestBff(PATH, customerPaymentMethodsResponseSchema, {
    ...withBearerAuth(accessToken, options),
    method: "GET",
  });
}
