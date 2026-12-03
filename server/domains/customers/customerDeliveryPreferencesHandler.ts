import {
  createCustomerDeliveryPreferencesHandler as createHandler,
  type CustomerPreferencePolicy,
} from "@openlup/platform/shipping";
import type { VercelRequest, VercelResponse } from "../../_lib/types/vercel.js";
import { bffResponder } from "../../_lib/bff/response.js";
import {
  customerDeliveryProviderKindSchema,
  customerPaymentMethodKindSchema,
} from "../../../src/domains/customers/contracts.js";
import type { CustomerUserAuthenticationResult } from "./customerAuth.js";
import type { CustomerDeliveryPreferencesPort } from "./ports.js";

export interface CustomerDeliveryPreferencesDeps {
  preferencesPort: CustomerDeliveryPreferencesPort;
  authenticateUser: (req: VercelRequest) => Promise<CustomerUserAuthenticationResult>;
}

const [warehouse, carrier, manual, simulator] = customerDeliveryProviderKindSchema.options;
const PREFERENCE_POLICY: CustomerPreferencePolicy = {
  methods: Object.fromEntries(customerPaymentMethodKindSchema.options.map((method) => [method, method])),
  providers: { warehouse, carrier, manual, simulator },
};

export function createCustomerDeliveryPreferencesHandler({
  preferencesPort,
  authenticateUser,
}: CustomerDeliveryPreferencesDeps) {
  const handler = createHandler({
    port: {
      listPaymentPreferences: async () => null,
      upsertPaymentPreference: async () => null,
      listDeliveryPreferences: (userId) => preferencesPort.listDeliveryPreferences(userId),
      upsertDeliveryPreference: (userId, input) =>
        preferencesPort.upsertDeliveryPreference(userId, input as Parameters<CustomerDeliveryPreferencesPort["upsertDeliveryPreference"]>[1]),
      getCustomerDefaultsSnapshot: async () => { throw new Error("customer_defaults_snapshot_unsupported"); },
    },
    policy: PREFERENCE_POLICY,
    authenticateUser: (req) => authenticateUser(req as VercelRequest),
    responder: bffResponder,
    messages: {
      authentication: "Customer authentication failed",
      unlinked: "No customer account linked to this session",
      invalid: "Invalid customer delivery preference request",
      upstream: "Customer delivery preferences request failed",
      invalidResponse: "Customer delivery preferences returned invalid response",
    },
  });
  return (req: VercelRequest, res: VercelResponse): Promise<void> => handler(req, res);
}
