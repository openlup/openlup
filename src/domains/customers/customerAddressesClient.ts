import { requestBff, withBearerAuth, type BffRequestOptions } from "@/lib/bff/client";
import {
  customerAddressesResponseSchema,
  type CustomerAddressesResponse,
} from "./contracts";

const PATH = "/api/bff/customers/addresses";

export function getCustomerAddresses(
  accessToken: string,
  options: BffRequestOptions = {},
): Promise<CustomerAddressesResponse> {
  return requestBff(PATH, customerAddressesResponseSchema, {
    ...withBearerAuth(accessToken, options),
    method: "GET",
  });
}
