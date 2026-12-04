import { requestBff, withBearerAuth, type BffRequestOptions } from "@/lib/bff/client";
import {
  customerMeResponseSchema,
  type CustomerMeResponse,
} from "./contracts";

const PATH = "/api/bff/customers/me";

export function getCustomerMe(
  accessToken: string,
  options: BffRequestOptions = {},
): Promise<CustomerMeResponse> {
  return requestBff(PATH, customerMeResponseSchema, {
    ...withBearerAuth(accessToken, options),
    method: "GET",
  });
}
