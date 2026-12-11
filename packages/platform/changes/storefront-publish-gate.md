---
kind: feature
---

Add the experimental `evaluateStorefrontPublishGate` verifier on
`@openlup/platform/lifecycle` to evaluate externally collected browser
proof verdicts against expected build digests, `ci` build provenance,
default zero-adapter observation, and package-owned database observers.

Migration: None. Additive experimental export `evaluateStorefrontPublishGate`
plus its input, finding, and report types on `@openlup/platform/lifecycle`.
