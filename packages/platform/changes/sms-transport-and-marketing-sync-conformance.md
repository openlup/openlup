---
kind: feature
audience: npm
---

### SMS transport contract, SMS MarketingSync extensions, and communications conformance runners

`@openlup/platform/communications` and `@openlup/platform/communications/contracts` now export the provider-neutral `SmsTransport` contract (`SmsPurpose`, `SmsSendRequest`, `SmsSendRefusalReason`, `SmsSendResult`, `SmsTransportCapabilities`, `SmsTransport`), strict E.164 phone validation (`isValidE164Phone`), and zero-I/O pre-dispatch guards (`guardSmsSendRequest`, `withSmsSendGuards`).

`MarketingSync` contracts add an optional nullable `phone?: string | null` field to `ProfileProjection`, an optional `channel?: ConsentPushChannel` (`"email" | "sms"`) field to `ConsentPushRequest["payload"]`, the `ConsentPushReceipt` type alias, and vendor-neutral helper constructors (`createOpaqueSubjectReference`, `createSyncReceipt`, `createConsentPushReceipt`, `resolveConsentPushChannel`) in `@openlup/platform/communications`.

`@openlup/platform/communications/testing` adds offline conformance runners `runSmsTransportConformance`, `runEcommerceEventsPortConformance`, and `runConsentPushPortConformance`.
