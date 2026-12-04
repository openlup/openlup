import {
  createCustomerPaymentPreferencesHandler as createHandler,
  type CustomerPreferencePolicy,
} from "@openlup/platform/shipping";
import type { VercelRequest, VercelResponse } from "../../_lib/types/vercel.js";
import { bffResponder } from "../../_lib/bff/response.js";
import {
  customerDeliveryProviderKindSchema,
  customerPaymentMethodKindSchema,
} from "../../../src/domains/customers/contracts.js";
import type { CustomerUserAuthenticationResult } from "./customerAuth.js";
import type { CustomerPaymentPreferencesPort } from "./ports.js";

export interface CustomerPaymentPreferencesDeps {
  preferencesPort: CustomerPaymentPreferencesPort;
  authenticateUser: (req: VercelRequest) => Promise<CustomerUserAuthenticationResult>;
}

const [warehouse, carrier, manual, simulator] = customerDeliveryProviderKindSchema.options;
const PREFERENCE_POLICY: CustomerPreferencePolicy = {
  methods: Object.fromEntries(customerPaymentMethodKindSchema.options.map((method) => [method, method])),
  providers: { warehouse, carrier, manual, simulator },
};

export function createCustomerPaymentPreferencesHandler({
  preferencesPort,
  authenticateUser,
}: CustomerPaymentPreferencesDeps) {
  const handler = createHandler({
    port: {
      listPaymentPreferences: (userId) => preferencesPort.listPaymentPreferences(userId),
      upsertPaymentPreference: (userId, input) =>
        preferencesPort.upsertPaymentPreference(userId, input as Parameters<CustomerPaymentPreferencesPort["upsertPaymentPreference"]>[1]),
      listDeliveryPreferences: async () => null,
      upsertDeliveryPreference: async () => null,
      getCustomerDefaultsSnapshot: async () => { throw new Error("customer_defaults_snapshot_unsupported"); },
    },
    policy: PREFERENCE_POLICY,
    authenticateUser: (req) => authenticateUser(req as VercelRequest),
    responder: bffResponder,
    messages: {
      authentication: "Customer authentication failed",
      unlinked: "No customer account linked to this session",
      invalid: "Invalid customer preference request",
      upstream: "Customer preferences request failed",
      invalidResponse: "Customer preferences returned invalid response",
    },
  });
  return (req: VercelRequest, res: VercelResponse): Promise<void> => handler(req, res);
}
