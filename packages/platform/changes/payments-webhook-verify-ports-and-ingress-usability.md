---
kind: feature
---

- Added standalone webhook verify-port factories `createStripeWebhookVerifyPort` (with `StripeWebhookVerifyPortConfig`) on `@openlup/platform/payments/stripe` and `createTpayWebhookVerifyPort` (with `TpayWebhookVerifyPortConfig`, supporting lazy root certificate resolution, default `redirect: "error"` certificate fetching, configurable `aliasPrefix`, and optional `eventIdentityDialect`) on `@openlup/platform/payments/tpay`, enabling verified webhook ingress without instantiating outgoing API execution clients.
- Added optional `usable?: boolean` on `PaymentWebhookMethodRefPort.upsertFromWebhook` results so `createVerifiedPaymentIngress` clears `event.reusableMethod` before `afterProcessed` when method registration is rejected (`usable: false`), while preserving default behavior when omitted or `true`.
- Added optional `aliasPrefix?: string` (default `"openlup_"`) to `TpayPaymentAdapterConfig`, `TpayPaymentExecutionAdapterOptions`, and `aliasValue`.
- Added optional `providerCustomerRef?: string | null` to `VerifiedMethodEvidence` and `NormalizedProviderPaymentWebhook`, populated on verified Stripe method/setup payloads outside event fingerprints and `rawPayload`.
