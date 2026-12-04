import { requestBff, withBearerAuth, type BffRequestOptions } from "@/lib/bff/client";
import {
  customerAddressesResponseSchema,
  type CustomerAddressesResponse,
} from "./contracts";
import {
  customerAddressDeleteRequestSchema,
  customerAddressUpsertRequestSchema,
  customerPetCreateRequestSchema,
  customerPetDeleteRequestSchema,
  customerPetMutationResponseSchema,
  customerPetsResponseSchema,
  customerPetUpdateRequestSchema,
  customerProfileUpdateRequestSchema,
  customerProfileUpdateResponseSchema,
  customerSubscriptionActionResponseSchema,
  customerSubscriptionActionSchema,
  type CustomerAddressDeleteRequest,
  type CustomerAddressUpsertRequest,
  type CustomerPetCreateRequest,
  type CustomerPetDeleteRequest,
  type CustomerPetMutationResponse,
  type CustomerPetsResponse,
  type CustomerPetUpdateRequest,
  type CustomerProfileUpdateRequest,
  type CustomerProfileUpdateResponse,
  type CustomerSubscriptionActionRequest,
  type CustomerSubscriptionActionResponse,
} from "./selfServiceContracts";
import {
  customerAccountV2ResponseSchema,
  customerBillingProfileDeleteRequestSchema,
  customerBillingProfilesResponseSchema,
  customerBillingProfileUpsertRequestSchema,
  customerInvoiceCorrectionRequestSchema,
  customerInvoiceCorrectionResponseSchema,
  customerOrderDetailResponseSchema,
  customerOrdersListResponseSchema,
  type CustomerAccountV2Response,
  type CustomerBillingProfileDeleteRequest,
  type CustomerBillingProfilesResponse,
  type CustomerBillingProfileUpsertRequest,
  type CustomerInvoiceCorrectionRequest,
  type CustomerInvoiceCorrectionResponse,
  type CustomerInvoiceDownloadArtifact,
  type CustomerOrderDetailResponse,
  type CustomerOrdersListResponse,
} from "./accountV2Contracts";
import {
  customerPaymentRecoveryStartRequestSchema,
  customerPaymentRecoveryStartResponseSchema,
  customerSubscriptionPreviewRequestSchema,
  customerSubscriptionPreviewResponseSchema,
  type CustomerPaymentRecoveryStartRequest,
  type CustomerPaymentRecoveryStartResponse,
  type CustomerSubscriptionPreviewRequest,
  type CustomerSubscriptionPreviewResponse,
} from "./subscriptionFacadeContracts";

const ACCOUNT_PATH = "/api/bff/customers/account";
const PROFILE_PATH = "/api/bff/customers/profile";
const PETS_PATH = "/api/bff/customers/pets";
const ADDRESSES_PATH = "/api/bff/customers/addresses";
const SUBSCRIPTION_ACTION_PATH = "/api/bff/customers/subscriptions/action";
const BILLING_PROFILES_PATH = "/api/bff/customers/billing-profiles";
const ORDERS_PATH = "/api/bff/customers/orders";
const ORDER_DETAIL_PATH = "/api/bff/customers/orders/detail";
const INVOICE_CORRECTION_PATH = "/api/bff/customers/invoices/correction-request";
const INVOICE_DOWNLOAD_PATH = "/api/bff/customers/invoices/download";
const SUBSCRIPTION_PREVIEW_PATH = "/api/bff/customers/subscriptions/preview";
const PAYMENT_RECOVERY_START_PATH = "/api/bff/customers/payment-recovery/start";

export function getCustomerAccount(
  accessToken: string,
  options: BffRequestOptions = {},
): Promise<CustomerAccountV2Response> {
  return requestBff(ACCOUNT_PATH, customerAccountV2ResponseSchema, {
    ...withBearerAuth(accessToken, options),
    method: "GET",
  });
}

export function upsertCustomerBillingProfile(
  accessToken: string,
  body: CustomerBillingProfileUpsertRequest,
  options: BffRequestOptions = {},
): Promise<CustomerBillingProfilesResponse> {
  return requestBff(BILLING_PROFILES_PATH, customerBillingProfilesResponseSchema, {
    ...withBearerAuth(accessToken, options),
    method: body.profileId ? "PATCH" : "POST",
    body: customerBillingProfileUpsertRequestSchema.parse(body),
  });
}

export function deleteCustomerBillingProfile(
  accessToken: string,
  body: CustomerBillingProfileDeleteRequest,
  options: BffRequestOptions = {},
): Promise<CustomerBillingProfilesResponse> {
  return requestBff(BILLING_PROFILES_PATH, customerBillingProfilesResponseSchema, {
    ...withBearerAuth(accessToken, options),
    method: "DELETE",
    body: customerBillingProfileDeleteRequestSchema.parse(body),
  });
}

export function listCustomerOrders(
  accessToken: string,
  options: BffRequestOptions & { limit?: number } = {},
): Promise<CustomerOrdersListResponse> {
  const { limit, ...requestOptions } = options;
  const url = limit ? `${ORDERS_PATH}?limit=${encodeURIComponent(limit)}` : ORDERS_PATH;
  return requestBff(url, customerOrdersListResponseSchema, {
    ...withBearerAuth(accessToken, requestOptions),
    method: "GET",
  });
}

export function getCustomerOrderDetail(
  accessToken: string,
  orderId: string,
  options: BffRequestOptions = {},
): Promise<CustomerOrderDetailResponse> {
  return requestBff(`${ORDER_DETAIL_PATH}?orderId=${encodeURIComponent(orderId)}`, customerOrderDetailResponseSchema, {
    ...withBearerAuth(accessToken, options),
    method: "GET",
  });
}

export function requestCustomerInvoiceCorrection(
  accessToken: string,
  body: CustomerInvoiceCorrectionRequest,
  options: BffRequestOptions = {},
): Promise<CustomerInvoiceCorrectionResponse> {
  return requestBff(INVOICE_CORRECTION_PATH, customerInvoiceCorrectionResponseSchema, {
    ...withBearerAuth(accessToken, options),
    method: "POST",
    body: customerInvoiceCorrectionRequestSchema.parse(body),
  });
}

export async function downloadCustomerInvoicePdf(
  accessToken: string,
  invoiceId: string,
  options: BffRequestOptions = {},
  artifact: CustomerInvoiceDownloadArtifact = "invoice",
): Promise<Blob> {
  const { fetcher = fetch, body: _body, ...init } = withBearerAuth(accessToken, options);
  const params = new URLSearchParams({ invoiceId });
  if (artifact === "correction") params.set("artifact", artifact);
  const response = await fetcher(`${INVOICE_DOWNLOAD_PATH}?${params.toString()}`, {
    ...init,
    method: "GET",
  });
  if (!response.ok) throw new Error("customer_invoice_download_failed");
  return response.blob();
}

export function updateCustomerProfile(
  accessToken: string,
  body: CustomerProfileUpdateRequest,
  options: BffRequestOptions = {},
): Promise<CustomerProfileUpdateResponse> {
  return requestBff(PROFILE_PATH, customerProfileUpdateResponseSchema, {
    ...withBearerAuth(accessToken, options),
    method: "PATCH",
    body: customerProfileUpdateRequestSchema.parse(body),
  });
}

export function listCustomerPets(
  accessToken: string,
  options: BffRequestOptions = {},
): Promise<CustomerPetsResponse> {
  return requestBff(PETS_PATH, customerPetsResponseSchema, {
    ...withBearerAuth(accessToken, options),
    method: "GET",
  });
}

export function createCustomerPet(
  accessToken: string,
  body: CustomerPetCreateRequest,
  options: BffRequestOptions = {},
): Promise<CustomerPetMutationResponse> {
  return requestBff(PETS_PATH, customerPetMutationResponseSchema, {
    ...withBearerAuth(accessToken, options),
    method: "POST",
    body: customerPetCreateRequestSchema.parse(body),
  });
}

export function updateCustomerPet(
  accessToken: string,
  body: CustomerPetUpdateRequest,
  options: BffRequestOptions = {},
): Promise<CustomerPetMutationResponse> {
  return requestBff(PETS_PATH, customerPetMutationResponseSchema, {
    ...withBearerAuth(accessToken, options),
    method: "PATCH",
    body: customerPetUpdateRequestSchema.parse(body),
  });
}

export function removeCustomerPet(
  accessToken: string,
  body: CustomerPetDeleteRequest,
  options: BffRequestOptions = {},
): Promise<CustomerPetMutationResponse> {
  return requestBff(PETS_PATH, customerPetMutationResponseSchema, {
    ...withBearerAuth(accessToken, options),
    method: "DELETE",
    body: customerPetDeleteRequestSchema.parse(body),
  });
}

export function upsertCustomerAddress(
  accessToken: string,
  body: CustomerAddressUpsertRequest,
  options: BffRequestOptions = {},
): Promise<CustomerAddressesResponse> {
  return requestBff(ADDRESSES_PATH, customerAddressesResponseSchema, {
    ...withBearerAuth(accessToken, options),
    method: body.addressId ? "PATCH" : "POST",
    body: customerAddressUpsertRequestSchema.parse(body),
  });
}

export function deleteCustomerAddress(
  accessToken: string,
  body: CustomerAddressDeleteRequest,
  options: BffRequestOptions = {},
): Promise<CustomerAddressesResponse> {
  return requestBff(ADDRESSES_PATH, customerAddressesResponseSchema, {
    ...withBearerAuth(accessToken, options),
    method: "DELETE",
    body: customerAddressDeleteRequestSchema.parse(body),
  });
}

export function applyCustomerSubscriptionAction(
  accessToken: string,
  body: CustomerSubscriptionActionRequest,
  options: BffRequestOptions = {},
): Promise<CustomerSubscriptionActionResponse> {
  return requestBff(SUBSCRIPTION_ACTION_PATH, customerSubscriptionActionResponseSchema, {
    ...withBearerAuth(accessToken, options),
    method: "POST",
    body: customerSubscriptionActionSchema.parse(body),
  });
}

export function previewCustomerSubscriptionAction(
  accessToken: string,
  body: CustomerSubscriptionPreviewRequest,
  options: BffRequestOptions = {},
): Promise<CustomerSubscriptionPreviewResponse> {
  return requestBff(SUBSCRIPTION_PREVIEW_PATH, customerSubscriptionPreviewResponseSchema, {
    ...withBearerAuth(accessToken, options),
    method: "POST",
    body: customerSubscriptionPreviewRequestSchema.parse(body),
  });
}

export function startCustomerPaymentRecovery(
  accessToken: string,
  body: CustomerPaymentRecoveryStartRequest,
  options: BffRequestOptions = {},
): Promise<CustomerPaymentRecoveryStartResponse> {
  return requestBff(PAYMENT_RECOVERY_START_PATH, customerPaymentRecoveryStartResponseSchema, {
    ...withBearerAuth(accessToken, options),
    method: "POST",
    body: customerPaymentRecoveryStartRequestSchema.parse(body),
  });
}
