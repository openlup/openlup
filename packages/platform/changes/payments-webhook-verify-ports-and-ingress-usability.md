---
kind: feature
---

- Added standalone webhook verify-port factories and config types on `@openlup/platform/payments/stripe` and `@openlup/platform/payments/tpay` (with lazy root certificate resolution, default `redirect: "error"` certificate fetching, configurable `aliasPrefix`, and optional `eventIdentityDialect`), enabling verified webhook ingress without instantiating outgoing API execution clients.
- Added optional `usable?: boolean` on `PaymentWebhookMethodRefPort.upsertFromWebhook` results so `createVerifiedPaymentIngress` clears `event.reusableMethod` before `afterProcessed` when method registration is rejected (`usable: false`), while preserving default behavior when omitted or `true`.
- Added optional `aliasPrefix?: string` (default `"openlup_"`) to adapter configuration, execution adapter options, and alias helpers in `@openlup/platform/payments/tpay`.
- Added optional `providerCustomerRef?: string | null` to `VerifiedMethodEvidence` and `NormalizedProviderPaymentWebhook`, populated on verified method/setup payloads outside event fingerprints and `rawPayload`.
