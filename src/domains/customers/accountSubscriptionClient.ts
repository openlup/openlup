import { requestBff, withBearerAuth, type BffRequestOptions } from "@/lib/bff/client";
import {
  customerAccountV2ResponseSchema,
  type CustomerAccountV2Response,
} from "./accountV2Contracts";
import {
  customerSubscriptionActionResponseSchema,
  customerSubscriptionActionSchema,
  type CustomerSubscriptionActionRequest,
  type CustomerSubscriptionActionResponse,
} from "./accountSubscriptionContracts";

const ACCOUNT_PATH = "/api/bff/customers/account";
const SUBSCRIPTION_ACTION_PATH = "/api/bff/customers/subscriptions/action";

export function getCustomerAccount(
  accessToken: string,
  options: BffRequestOptions = {},
): Promise<CustomerAccountV2Response> {
  return requestBff(ACCOUNT_PATH, customerAccountV2ResponseSchema, {
    ...withBearerAuth(accessToken, options),
    method: "GET",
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
