---
kind: feature
audience: npm
---

### Server-side `ConversionEventPort`, PII hashing helpers, and conformance runner

Added the vendor-neutral `ConversionEventPort` contract (`ConversionEventPayload`, `ConversionEventResult`, `ConversionEventBatchResult`, `ConversionEventCapabilities`, `ConversionConsentState`, `ConversionUserIdentifiers`, `NormalizedHashedIdentifiers`) to `@openlup/platform/marketing/contracts` and browser-safe consent/payload helpers (`evaluateConversionConsent`, `assertConversionConsent`, `validateConversionEventPayload`, `summarizeConversionEventBatch`) to `@openlup/platform/marketing`. Added deterministic SHA-256 PII normalization helpers (`normalizeAndHashEmail`, `normalizeAndHashPhone`, `normalizeAndHashName`, `normalizeAndHashPostalCode`, `hashConversionUserIdentifiers`) to `@openlup/platform/marketing/server` and the offline `runConversionEventPortConformance` runner to the new `@openlup/platform/marketing/testing` subpath.

Migration: Additive exports on `@openlup/platform/marketing`, `@openlup/platform/marketing/contracts`, `@openlup/platform/marketing/server`, and the new testing subpath `@openlup/platform/marketing/testing` require no SQL schema migration and preserve all existing marketing entrypoints and browser boundaries.
