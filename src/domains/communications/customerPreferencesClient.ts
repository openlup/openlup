import { requestBff, withBearerAuth, type BffRequestOptions } from "@/lib/bff/client";
import {
  customerCommunicationPreferencesResponseSchema,
  updateCustomerCommunicationPreferencesRequestSchema,
  type CustomerCommunicationPreferencesResponse,
  type UpdateCustomerCommunicationPreferencesRequest,
} from "./customerPreferencesContracts";

const PATH = "/api/bff/customers/communication-preferences";

export function getCustomerCommunicationPreferences(
  accessToken: string,
  options: BffRequestOptions = {},
): Promise<CustomerCommunicationPreferencesResponse> {
  return requestBff(PATH, customerCommunicationPreferencesResponseSchema, {
    ...withBearerAuth(accessToken, options),
    method: "GET",
  });
}

export function updateCustomerCommunicationPreferences(
  accessToken: string,
  body: UpdateCustomerCommunicationPreferencesRequest,
  options: BffRequestOptions = {},
): Promise<CustomerCommunicationPreferencesResponse> {
  return requestBff(PATH, customerCommunicationPreferencesResponseSchema, {
    ...withBearerAuth(accessToken, options),
    method: "PATCH",
    body: updateCustomerCommunicationPreferencesRequestSchema.parse(body),
  });
}
