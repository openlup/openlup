# Changelog

Notable changes to this public-source workspace package are recorded here.
“Unreleased” means no npm version carries the change yet; immutable OpenLup
source previews may already ship some changes, and their release notes say
which. Stable APIs follow SemVer from 1.0.0; experimental symbols and test-support
subpaths retain their declared limits. This file keeps the current release and the two previous ones;
earlier releases are recorded verbatim in `packages/platform/CHANGELOG-HISTORY.md`
in the source repository.

## [Unreleased]

## [1.27.0]

- Publishable on the npm `latest` dist-tag as `1.27.0`, from tag
  `openlup-platform-v1.27.0`.

The qualified administrator installer now admits Render Managed PostgreSQL 16. The starter improves TLS diagnostics and reconciles runtime grants after restore. The vanilla client fixes checkout field validation and adds six-digit buyer sign-in with cross-tab session invalidation. Offline subscription previews can use a separate free shipping threshold.

- Import the checked store brief type without loading the CLI or file readers.

Migration: After upgrading Platform, use `import type { StoreBrief } from '@openlup/platform/lifecycle/contracts'`. The existing type and `checkStoreBrief` stay available from `@openlup/platform/lifecycle`.

- Browser clients can validate checkout commands without loading the complete commerce module.

Migration: Existing imports from `@openlup/platform/commerce` keep working. After upgrading Platform, import `createCheckoutCommandSchemas`, `CHECKOUT_COMMAND_V1`, `REFERENCE_CHECKOUT_V1` and the `CheckoutCommandPersistenceResult` type from the experimental `@openlup/platform/commerce/checkout-contracts` entry. Keep the same host validators.

- Browser clients can read the payment intent, payment attempt, subscription cycle and customer fulfillment status lists from `@openlup/core/commerce-status`. The lists do not determine which transitions are allowed.

Migration: The existing payment, subscription and fulfillment exports keep working. Upgrade Core and Platform together before using the smaller entry. The accepted values and payment retry rules stay the same.

- A native store outside the US can test one tax-inclusive v2 box and one loose unit together on a bound test card account. The reviewed selection keeps its payment scope and refund positions. Sandbox defaults stay unchanged.

Migration: Apply the native SQL through `20261227140020_gross_box_payment.sql` before binding `grossBoxPayment` on the host. Existing stores can leave this option unset.

- Browser clients can load the order review, operator order and acquisition schemas through two smaller experimental entries.

Migration: Existing imports from `@openlup/platform/commerce` and `@openlup/platform/marketing` keep working. After upgrading Platform, use `@openlup/platform/commerce/read-contracts` for review and operator order schemas and `@openlup/platform/marketing/read-contracts` for acquisition responses. Keep type imports on the existing contracts entries.

- The browser can read acquisition and offer policy data without price authority declarations.

Migration: Existing imports still work. For a narrow client, import the acquisition capability, quote types and offer policy versions from experimental `@openlup/platform/pricing/read-contracts`. Keep quote calculation on the host.

- Import `ProductOfferFacts` from `@openlup/platform/marketing/contracts` when you only need the formatted offer type. The starter now reads both offer and quantity types from contract entry points.

Migration: Existing imports from `@openlup/platform/marketing` still work. Upgrade the OpenLup packages together before using the new type export.

- UI code can import method handoff and recovery types without adapter or test declarations.

Migration: Existing `@openlup/platform/payments/contracts` imports keep working. After upgrading Platform, use `import type` from the experimental `@openlup/platform/payments/read-contracts` for repair views. The host still supplies the method port.

- Payment status readers can validate their request and response without loading checkout or quote schemas.

Migration: Keep `createCheckoutResponseSchemas` for the combined result. For separate browser reads, use `createPaymentStatusSchemas` from the experimental `@openlup/platform/commerce/read-contracts` entry. Supply the same client action, intent status, attempt status and failure display validators. Use experimental `createCheckoutResponseSchema` from `@openlup/platform/commerce` with the quote, quote expectation and client action validators for checkout alone.

- Browser clients can validate sellable items, profiles and list responses without loading the catalog host.

Migration: Existing imports from `@openlup/platform/catalog` keep working. After upgrading Platform, use the experimental `@openlup/platform/catalog/read-contracts` entry for the three sellable schemas. The same entry provides the sellable types, wire version and `CatalogPublicationReadResult`. Existing imports from `@openlup/platform/catalog/contracts` remain available.

- Browser renderers can use the SEO head descriptor type without importing the marketing builder.

Migration: Existing `buildHeadDescriptor` and `HeadTag` imports from `@openlup/platform/marketing` keep working. This entry also exports the result type for declaration emit. After upgrading Platform, renderers can import `HeadDescriptor` and `HeadTag` as types from the experimental `@openlup/platform/marketing/read-contracts` entry.

- The storefront proof registry now defines its own flow, capability and finding types. The browser entry remains independent of the registry.

Migration: Keep importing `Finding`, `StorefrontCapability` and `StorefrontFlowDescriptor` from `@openlup/platform/lifecycle`. The same imports work before and after the upgrade. The registry stays private.

- Import the `SubscriptionLifecycleMessagePolicy` type from `@openlup/platform/subscriptions/contracts` to configure message timing and attempt limits without importing host dependencies.

Migration: Existing hosts can keep using `NativeLifecycleMessagesOptions` from `@openlup/platform/subscriptions`. Its fields and defaults are unchanged.

### Starter application (examples/neutral-store)

- The starter can use subscription editor types, catalog fields and offer data without importing renewal, catalog or research implementations.

Migration: Existing imports keep working. Use the experimental `subscriptions/read-contracts` entry for editor types, `catalog/read-contracts` for draft and sellable fields and `marketing/read-contracts` for offer and address types. Upgrade Core and Platform together.

## [1.26.0]

- Publishable on the npm `latest` dist-tag as `1.26.0`, from tag
  `openlup-platform-v1.26.0`.

Link `public.clients.principal_id` atomically via `public.customer_identity_challenge_redeem` when verifying a 6-digit customer OTP in `createPostgresCustomerOtpStore`, generate a fresh principal UUID when `clients.principal_id` is `NULL`, enforce `identity_privacy_erasures` before redemption, and map principal-conflict (`23505`) errors cleanly to `{ ok: false, reason: "invalid_or_expired" }`.

- Managed installations should stop correction workers, apply
  `20261227140019_managed_full_correction.sql` and use the matching recovery
  adapter before resuming. Cancellation and refund now share one full
  correction. Reconcile earlier duplicates, partial corrections and uncertain
  provider results with finance. Do not create a replacement on a lookup miss.

Add an optional `tax` field to `OmsPricingSummary` and `omsPricingSummarySchema`, add an optional `tax_included` discriminator to `OrderMoneyHeaderRow` and `OmsOrderRow`, populate `pricingSummary.tax` for positive-tax exclusive orders (`tax_included: false`), and reconcile tax-exclusive order totals in `deriveOrderMoney` while keeping tax-inclusive validation fail-closed.

Expose `toolInputSchema` from `@openlup/platform/operations` for callers that
derive tool schemas without loading the settings server. Input remains the
default and repeated fields stay inline.

Migration: Existing imports from `@openlup/platform/operations/server` keep
working. With this addition, schema-only consumers can switch the import
to `@openlup/platform/operations` and keep the same arguments.

- On proof mismatch, suggest a rerun in the observed tier. Show the store brief validation commands in CLI help.

Migration: Accept optional `pricingSummary.tax` before updating writers. For exclusive rows supply `tax_included: false`. On Managed installations pause correction workers, let active calls settle and apply `20261227140019_managed_full_correction.sql` before resuming with the matching adapter. Keep the migration on rollback. Reconcile uncertain credits before retrying.

## [1.25.0]

- Publishable on the npm `latest` dist-tag as `1.25.0`, from tag
  `openlup-platform-v1.25.0`.

- Add a one-time dispatch check and a capture evidence reader for explicitly enrolled test renewals. Ordinary renewals keep their existing behavior.

Migration: Apply the next ordered native migration before mounting a compatible worker. Keep the opt-in off while upgrading. Retain all evidence and reconcile any marked attempts before rollback.

- Report `tax_transaction_capture_review` when a renewal capture needs reconciliation before tax posting or reversal.
- Hold an enrolled test renewal if the cancellation response supplies incomplete or conflicting renewal metadata, even when both recovery reads agree. Existing clients that omit metadata still need both verified reads.

Migration: Upgrade the starter and payment adapter together before enabling test renewals. Keep the original payment and tax evidence. If you see this reason, verify the captured attempt, installation and tax calculation before resuming tax work. Do not collect again.

- Expose `receivedCondition` in `public.commerce_return_contents(uuid)` so runtime connections can read the recorded receipt condition without direct table `SELECT` access on `public.commerce_return_receipts`.

Migration: Apply the next ordered native migration (`20261227140018_return_contents_received_condition.sql`) to replace `public.commerce_return_contents(uuid)` in place with the additive `receivedCondition` field while preserving its `lines`, `receivedAt`, `SECURITY DEFINER`, pinned search path, and execute grants.
