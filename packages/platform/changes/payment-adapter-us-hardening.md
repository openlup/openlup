---
kind: feature
audience: npm
---

### PaymentAdapter US hardening (`ach`, `refundCreate`, `authorizationCaptureSplit`, `event-delta` refunds, `hmac-sha1`)

Added additive, SemVer 1.x backward-compatible US payment adapter capabilities and guardrails:

- Added `"ach"` to `PaymentMethodFamily` in `@openlup/platform/payments/contracts` (used by `PaymentAttemptPort` and `PaymentAdapterCapabilities.captureFlows`).
- Widened `PaymentAdapterCapabilities.refundCreate` and `PaymentAdapterCapabilities.authorizationCaptureSplit` from `"unsupported"` to `"supported" | "unsupported"`, and added optional `createRefund?` and `captureAuthorization?` methods with strictly typed request/result envelopes (`PaymentRefundCreateRequest`, `PaymentRefundCreateResult`, `PaymentAuthorizationCaptureRequest`, `PaymentAuthorizationCaptureResult`) on `PaymentAdapter`.
- Extended `runPaymentAdapterConformance` in `@openlup/platform/payments/testing` to validate `"ach"` flow declarations, `event-delta` `PaymentRefundObservation` classification, and `refundCreate` / `authorizationCaptureSplit` capability contracts and refusal negative controls (non-positive amount, empty idempotency key, capture exceeding authorized amount) while preserving full compatibility for adapters that omit optional capabilities.
- Added `"hmac-sha1"` to the `webhookAuth` enum in `RECIPE_SCHEMA_V1` (`@openlup/platform/recipe-guardrails`).
