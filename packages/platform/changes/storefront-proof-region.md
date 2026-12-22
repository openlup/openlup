---
kind: feature
audience: npm
---
The storefront proof file accepts the optional string `buyer.address_region`.
The test runner types a declared region before the postal code and requires its
field on each delivery step, including after a reload. Without the declaration
the runner leaves the field alone. This additive contract requires a minor release.
