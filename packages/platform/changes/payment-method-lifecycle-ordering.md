---
kind: fix
audience: npm
---

Order portable payment method registrations and lifecycle updates by provider event timestamp, record detach tombstones when revocations outrun registration, enforce CAS anti-revival guards in `payment_method_ref_upsert`, emit and scan immediate `subscription.payment_method.revoked` at-risk notices outside the day window while deduplicating across scans, and expose `"add_payment_method"` CTA on missing subscription payment methods across `@openlup/platform/account-support` and customer read models.

Migration: Apply `db/platform/migrations/20261226120003_payment_method_lifecycle_ordering_and_tombstones.sql`. Callers handling `applyPostgresPaymentMethodLifecycleEvent` on absent `method_revoked` / `method_expired` / `method_suspended` events now receive `{ outcome: "tombstoned", reason: "method_ref_absent" }` and record a tombstone row instead of no-op skipping. Consumers of `AccountActionRequired["cta"]` may now receive `"add_payment_method"` for `payment_method_missing`.
