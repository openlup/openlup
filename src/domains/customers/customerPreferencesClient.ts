import { requestBff, withBearerAuth, type BffRequestOptions } from "@/lib/bff/client";
import {
  customerDeliveryPreferencesResponseSchema,
  customerDeliveryPreferenceUpsertRequestSchema,
  customerDeliveryPreferenceUpsertResponseSchema,
  customerPaymentPreferencesResponseSchema,
  customerPaymentPreferenceUpsertRequestSchema,
  customerPaymentPreferenceUpsertResponseSchema,
  type CustomerDeliveryPreferencesResponse,
  type CustomerDeliveryPreferenceUpsertRequest,
  type CustomerDeliveryPreferenceUpsertResponse,
  type CustomerPaymentPreferencesResponse,
  type CustomerPaymentPreferenceUpsertRequest,
  type CustomerPaymentPreferenceUpsertResponse,
} from "./contracts";

const PATH = "/api/bff/customers/preferences";
const DELIVERY_PATH = "/api/bff/customers/delivery-preferences";

export function getCustomerPaymentPreferences(
  accessToken: string,
  options: BffRequestOptions = {},
): Promise<CustomerPaymentPreferencesResponse> {
  return requestBff(PATH, customerPaymentPreferencesResponseSchema, {
    ...withBearerAuth(accessToken, options),
    method: "GET",
  });
}

export function upsertCustomerPaymentPreference(
  accessToken: string,
  body: CustomerPaymentPreferenceUpsertRequest,
  options: BffRequestOptions = {},
): Promise<CustomerPaymentPreferenceUpsertResponse> {
  return requestBff(PATH, customerPaymentPreferenceUpsertResponseSchema, {
    ...withBearerAuth(accessToken, options),
    method: "PATCH",
    body: customerPaymentPreferenceUpsertRequestSchema.parse(body),
  });
}

export function getCustomerDeliveryPreferences(
  accessToken: string,
  options: BffRequestOptions = {},
): Promise<CustomerDeliveryPreferencesResponse> {
  return requestBff(DELIVERY_PATH, customerDeliveryPreferencesResponseSchema, {
    ...withBearerAuth(accessToken, options),
    method: "GET",
  });
}

export function upsertCustomerDeliveryPreference(
  accessToken: string,
  body: CustomerDeliveryPreferenceUpsertRequest,
  options: BffRequestOptions = {},
): Promise<CustomerDeliveryPreferenceUpsertResponse> {
  return requestBff(DELIVERY_PATH, customerDeliveryPreferenceUpsertResponseSchema, {
    ...withBearerAuth(accessToken, options),
    method: "PATCH",
    body: customerDeliveryPreferenceUpsertRequestSchema.parse(body),
  });
}
