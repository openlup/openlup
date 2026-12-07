---
kind: feature
audience: npm
---

### Vendor-neutral carrier tracking and address validation ports in `@openlup/platform/shipping`

Added `CarrierTrackingPort` (with canonical `CarrierTrackingStatus`, `CarrierTrackingCheckpoint`, `CarrierTrackingSnapshot`, `CarrierTrackingRegisterRequest`, `CarrierTrackingLookupRequest`, `CarrierTrackingFailureReason`, `CarrierTrackingResult`, and `CarrierTrackingCapabilities`) and `AddressValidationPort` (with `AddressValidationInput`, `ValidatedPostalAddress`, `AddressDeliverability`, `AddressValidationFailureReason`, `AddressValidationResult`, and `AddressValidationCapabilities`) to `@openlup/platform/shipping/contracts` and re-exported them from `@openlup/platform/shipping`. Also added `runCarrierTrackingPortConformance` and `runAddressValidationPortConformance` runners to `@openlup/platform/shipping/testing` to verify capability declarations, checkpoint monotonicity, address normalization, zero-I/O input refusals, and optional tracking registration idempotency.
