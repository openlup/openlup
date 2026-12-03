---
kind: feature
audience: npm
---

`@openlup/platform/observability/testing` now exports `__resetDeprecationNoticeRegistryForTests`, and the test-only export on `@openlup/platform/observability` is marked `@deprecated` for removal in 2.0.0 while remaining intact throughout 1.x.

Migration: Update test suites importing `__resetDeprecationNoticeRegistryForTests` from `@openlup/platform/observability` to import it from `@openlup/platform/observability/testing` instead. Existing 1.x callers continue to work without changes.
