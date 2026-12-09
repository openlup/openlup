# Changelog

Notable changes to this public-source workspace package are recorded here.
“Unreleased” means no npm version carries the change yet; immutable OpenLup
source previews may already ship some changes, and their release notes say
which. Stable APIs follow SemVer from 1.0.0; experimental symbols and test-support
subpaths retain their declared limits. This file keeps the current release and the two previous ones;
earlier releases are recorded verbatim in `packages/platform/CHANGELOG-HISTORY.md`
in the source repository.

## [Unreleased]

### Account timeline states, storefront anchors and decimal offer formatting

- Added canonical account `action` and `state` members to `storefrontAnchor` and registered `account.renewal_upcoming`, `account.renewal_refused`, `account.repaired`, and `account.delivery_late` fixture states in `@openlup/platform/storefront/testing`.
- Extended `createFixtureBindings().readAccount(...)` to cover all `account.*` fixture states.
- Added `@experimental` `formatDecimalAmount(amount)` to `@openlup/platform/storefront`, added `SubscriptionLifecycleStatus` and `SubscriptionActionName` open union types plus `subscriptionFactsSchema.safeParse`, and kept `createQuoteSession().getSnapshot()` pure without suppressing `checkExpiry()` emissions.

Migration: All additions and open unions are backward-compatible. Consumers switching exhaustively over `storefrontAnchor.action` / `storefrontAnchor.state` should cover the added account members, and callers replacing explicit `string` annotations on `SubscriptionFacts.status` or `evaluateSubscriptionActionAvailability` may widen from `string` to `SubscriptionLifecycleStatus` / `SubscriptionActionName` (`"..." | (string & {})`). Before: `readonly status: string` and `action: string`; after: `readonly status: SubscriptionLifecycleStatus` and `action: SubscriptionActionName`.

## [1.10.0]

- Publishable on the npm `latest` dist-tag as `1.10.0`, from tag
  `openlup-platform-v1.10.0`.

### Constrained signed PUTs for Cloud Storage

The experimental `@openlup/platform/blob/gcs` entry composes a path-style XML
API transport with explicit GOOG4 or AWS4 HMAC signing. Hosts can mint
create-only, exact-length or capped single-request PUT grants after verifying
the requested combination in their deployment. The GCS upload options expose
`maxBytes` for the inclusive cap.

### Pre-checkout quote and selection flow

Added `quoteSessionFlow` to `@openlup/platform/lifecycle`, extended `storefrontAnchor` with pre-checkout quote and selection actions (`refresh_quote`, `sign_in`, `choose_purchase_mode`, `edit_selection`) and states (`quote_expired`, `quote_price_changed`, `quote_unavailable`, `quote_ready`, `consent_required`, `sign_in_required`, `selection_empty`, `selection_unsellable`, `mode_switch_conflict`), added the eight `quote_session` pre-checkout scenarios (`fixture_preview` tier) and `cart.*` fixture states to `@openlup/platform/storefront/testing`, updated `createFixtureBindings` for ordered non-payment outcomes and zero-create scenario arrangement, and documented unified quoting, selection, and configurator binding in the reader guide.

Migration: Existing `@openlup/platform/storefront` and `@openlup/platform/lifecycle` consumers require no changes. Stores using `storefrontAnchor` exhaustively should add labels for the new `action` and `state` members (`refresh_quote`, `sign_in`, `choose_purchase_mode`, `edit_selection` and the nine pre-checkout states), and fixture harnesses admitting `quote_session` scenarios should expose pre-checkout quote/selection fixture states on the store's owned cart and builder routes.

### Quote sessions, display amounts and stable purchase continuation

- Promoted `createPurchaseContinuation`, `isLateCreatePending`, `checkPendingResume`, `decidePendingResume`, `applyPendingResume`, and their public bindings and decision types on `@openlup/platform/storefront` from `@experimental` to stable.
- Added `@experimental` `DisplayAmount` (`toDisplayAmount`, `displayAmountSchema`, `formatAmount`, `toReportingNumber`), `QuoteView` (`quoteViewSchema`, `projectQuoteView`, `QuoteDisclosure`, `QuoteDisclosureKind`, `QuoteNotAcceptableReason`), and `createQuoteSession` (`QuoteSession`, `QuoteSessionBindings`, `QuoteSessionSnapshot`) on `@openlup/platform/storefront`.
- Added pre-checkout non-payment outcome classification and zero-create-budget judgement (including `outcome_failed:unexpected_attempt` in `RUN_FAULTS`) in `@openlup/platform/storefront/testing`.

Migration: None; additive exports, non-payment outcome classification, and experimental-to-stable promotion on `@openlup/platform/storefront` and `@openlup/platform/storefront/testing` require no SQL migration or consumer import changes.

### Product Offer JSON-LD and zero-script document checks

- Added `@experimental` `productWithOffersLd` (`ProductOfferFacts`, `ProductOfferLd`, `UnitPriceSpecificationLd`) on `@openlup/platform/marketing`. It builds a Schema.org `Product` node with one `Offer` per purchase mode from server-formatted quote strings, rejects malformed prices, currencies and empty offer lists, and adds a `UnitPriceSpecification` with the billing duration in days to subscription offers.
- Added `@experimental` `checkStorefrontProductDocument` (`StorefrontDocumentInput`, `StorefrontDocumentCheckResult`, `StorefrontDocumentFinding`, `StorefrontExpectedOffer`) on `@openlup/platform/storefront/testing`. It checks an initial server-rendered HTML response without running client scripts: status, non-empty body, no inline executable scripts, the canonical link, required `data-openlup-value` anchors, and `Offer` JSON-LD that matches the quoted values.

Migration: None; additive experimental exports on `@openlup/platform/marketing` and `@openlup/platform/storefront/testing`.

### Subscription action availability and quote session guards

- Added `@experimental` `evaluateSubscriptionActionAvailability` (`subscriptionFactsSchema`, `SubscriptionFacts`, `SubscriptionActionPolicy`, `SubscriptionActionAvailability`) on `@openlup/platform/storefront`. It evaluates whether one self-service subscription action is visible and enabled, its refusal reason and whether a payment repair route applies, from host-projected facts, a host-declared policy and optional actor authority.
- Changed experimental `createQuoteSession`: a non-finite clock reading counts as expired, `getSnapshot()` applies expiry in place before it returns, and a subscription-mode quote without `cadenceDays`, `recurringTotal` or at least one disclosure is never acceptable or submittable.
- Added `@experimental` `agePostgresSubjectRecords` (`AgePostgresSubjectOptions`, `AgePostgresSubjectResult`) on `@openlup/platform/storefront/testing`. It shifts one subject's subscription, cycle, occurrence, dunning and mutable order timestamps backward in one transaction on a disposable test database, and requires `confirmDisposable: true`.

Migration: The additive exports need no change. A store whose quote endpoint returns subscription-mode quotes without `cadenceDays`, `recurringTotal` or disclosures must supply them before `createQuoteSession` allows submission.

### Stale request clocks in subscription pause writes

- Refuse stale subscription pause lifecycle requests before they can put a
  newer transition behind pause history. The clock check runs after locking and
  replay and before recovery cleanup or lifecycle writes. History sets the floor
  only if both timestamps are finite and its effective time is at or before the
  database transaction clock. Native commands and pause save offers report
  `subscription_command_stale_request_clock`. Managed self-service SQL reports
  `customer_self_service_invalid_pause_request_clock` for stale or infinite
  clocks. Explicit SQL `NULL` keeps the entry point's existing validation, such
  as `subscription_command_invalid_input` for native commands and
  `customer_self_service_invalid_pause_resume_mode` for managed date edits.
  Operator SQL defaults `NULL` to transaction time and returns
  `invalid_pause_request_clock` for delegated stale requests. Successful retries
  return the stored result, and expired-dunning token redemption uses the
  database transaction clock.

Migration: Update exhaustive refusal handlers and custom response mappings for
the widened unions. The declaration excerpts below show the changed members.

- In `@openlup/platform/subscriptions/contracts`, `SubscriptionCommandRefusal`
  previously declared `reason` as an inline union. The declaration now uses
  `reason: SubscriptionCommandRefusalCode`, and the subpath exports that type.
  In that type and in the `SubscriptionCommandRefusal.reason` declarations in
  `@openlup/platform/account-support` and `@openlup/platform/account-support/contracts`,
  `"subscription_command_invalid_input" | "subscription_command_pause_date_forbidden"`
  becomes `"subscription_command_invalid_input" | "subscription_command_stale_request_clock" | "subscription_command_pause_date_forbidden"`.
  Map `subscription_command_stale_request_clock` as the stale-clock refusal
  for native subscription commands and pause save offers.
- In the account-support root, `/contracts` and `/postgres` exports,
  `OperatorSubscriptionRefusal` changes from
  `"payment_blocked" | "invalid_transition"` to
  `"payment_blocked" | "invalid_pause_request_clock" | "invalid_transition"`.
  Map `invalid_pause_request_clock` as the delegated clock refusal for
  operator subscription actions.
- For direct managed self-service SQL, map the released code
  `customer_self_service_invalid_pause_request_clock` for stale or infinite
  request clocks.

## [1.9.0]

- Publishable on the npm `latest` dist-tag as `1.9.0`, from tag
  `openlup-platform-v1.9.0`.

### Storefront value anchors, controller bindings type, pure late-create helper, tier-scoped widths, and managed-to-owned upgrade handoff

- Added `storefrontAnchor.value` (`payable_total`, `recurring_total`, `delivery_amount`, `tax_amount`, `first_order_total`, `cadence`, `terms_revision`) and `StorefrontValueName` (`@experimental`) to `@openlup/platform/storefront`.
- Exported `PurchaseContinuationBindings` and pure clock-injected `isLateCreatePending` (`@experimental`) from `@openlup/platform/storefront`.
- Added per-tier `widths` on `StorefrontFlowDescriptor` (`postgres_sandbox: [1280]`, `fixture_preview: [320, 1280]`), enforced across `evaluateStorefrontFlow` / `evaluateObservedStorefrontFlow`.
- Moved `Finding`, `StorefrontCapability`, and `StorefrontFlowDescriptor` type definitions into `packages/platform/src/lifecycle/storefrontContracts.ts` so `packages/platform/api/lifecycle.api.md` no longer leaks internal `dist/storefront/registry/*` declaration sections (while `StorefrontFixtureState` and `StorefrontScenario` remain defined in `packages/platform/src/storefront/registry/types.ts` and exported from `@openlup/platform/storefront/testing`).
- Updated `planAppUpgrade` and `applyAppUpgrade` to preserve starter-relinquished files that move from predecessor `managed` snapshots into candidate `ownership.json#owned`.

Migration: Public types `StorefrontFlowDescriptor`, `StorefrontCapability`, and `Finding` continue to be exported from `@openlup/platform/lifecycle`, and `StorefrontFlowDescriptor`, `StorefrontScenario`, and `StorefrontFixtureState` continue to be exported from `@openlup/platform/storefront/testing` with unchanged consumer imports; `StorefrontFlowDescriptor["tiers"][number]` adds optional `widths?: readonly number[]` and `purchaseContinuationFlow` sets `widths: [1280]` on `postgres_sandbox` (no SQL migration required).

- Fixed `VercelBlobStorage.listDetailed(prefix)` to return blobs and their
  upload timestamps from every page in provider order. Invalid pagination
  rejects with `blob_list_pagination_invalid`.

### Vendor-neutral `ExternalFraudPort`, `DisputeAutomationPort`, and conformance runners

Added `ExternalFraudPort` (`capabilities`, `evaluateOrder`, optional `reportOutcome`) and `DisputeAutomationPort` (`capabilities`, `submitDispute`, `getDisputeStatus`) to `@openlup/platform/risk/contracts` and browser-safe offline conformance runners `runExternalFraudPortConformance` and `runDisputeAutomationPortConformance` to `@openlup/platform/risk`.

### Vendor-neutral `ReturnsPort` and `runReturnsPortConformance`

Added `ReturnsPort` (`capabilities`, idempotent `createReturn`, `getReturnStatus`, optional `cancelReturn`) to `@openlup/platform/fulfillment/contracts` (re-exported from `@openlup/platform/fulfillment` and `@openlup/platform/commerce/server`) and `runReturnsPortConformance` to `@openlup/platform/fulfillment/testing`.

### Vendor-neutral `HelpdeskPort` and `runHelpdeskPortConformance`

Added `HelpdeskPort` (`capabilities`, idempotent `createTicket`, `getTicket`, optional `syncCustomerContext`) to `@openlup/platform/account-support/contracts` (re-exported from `@openlup/platform/account-support`) and `runHelpdeskPortConformance` to `@openlup/platform/account-support`.

### Reliability, data-integrity, and runtime fixes

- Inventory settlement (`20261207120000_purchase_order_commit_reservations.sql`): commit `purchase_order_id` reservations on native settlement, prevent expiring paid/fulfillment holds (`FOR SHARE SKIP LOCKED`), guard release, and release committed holds on full refund.
- Catalogue tax-class withdrawals & tax-exclusive pricing (`20261207130000_catalog_mv5_withdrawal_and_price_v2_tax_class.sql`): eliminate retired-tax-class deadlocks on `withdrawalOnly` publications, withdrawn sibling SKUs, and overridden type defaults, and resolve per-SKU tax-class overrides in `tax_exclusive` governed price publications.
- Subscriptions & clocks (`20261207140000_subscription_expired_dunning_and_stock_wait_closure.sql`, plus managed forwards `20261207120001_payment_recovery_server_clock.sql` and `20261207140001_managed_cancel_expired_dunning.sql`): enforce server `now()` in managed payment recovery while preserving idempotency fingerprints, close historical `expired` dunning cases on `resume`/`cancel`/`reactivate`, defer expired `net_fixed` tax quotes before acquiring ATP holds on stock-wait recovery, close stock-wait cases on 72h preflight refusal, and propagate injected clocks in renewal batch preflight.
- HTTP runtime, customer recovery & promotion quotes: contain malformed request URLs in `createNodeHttpRuntime` as HTTP 400 JSON; map `23505` principal conflicts in `postgresCustomerRecovery.redeem` to `null` (HTTP 401); guard legacy-discounted sub-floor carts in `quotePromotionCodeAdjustments` while preserving strict raw sub-floor refusal in `quotePromotionV2`.

## [1.8.0]

- Publishable on the npm `latest` dist-tag as `1.8.0`, from tag
  `openlup-platform-v1.8.0`.

### Vendor-neutral carrier tracking and address validation ports in `@openlup/platform/shipping`

Added `CarrierTrackingPort` (with canonical `CarrierTrackingStatus`, `CarrierTrackingCheckpoint`, `CarrierTrackingSnapshot`, `CarrierTrackingRegisterRequest`, `CarrierTrackingLookupRequest`, `CarrierTrackingFailureReason`, `CarrierTrackingResult`, and `CarrierTrackingCapabilities`) and `AddressValidationPort` (with `AddressValidationInput`, `ValidatedPostalAddress`, `AddressDeliverability`, `AddressValidationFailureReason`, `AddressValidationResult`, and `AddressValidationCapabilities`) to `@openlup/platform/shipping/contracts` and re-exported them from `@openlup/platform/shipping`. Also added `runCarrierTrackingPortConformance` and `runAddressValidationPortConformance` runners to `@openlup/platform/shipping/testing` to verify capability declarations, checkpoint monotonicity, address normalization, zero-I/O input refusals, and optional tracking registration idempotency.

### Server-side `ConversionEventPort`, PII hashing helpers, and conformance runner

Added the vendor-neutral `ConversionEventPort` contract (`ConversionEventPayload`, `ConversionEventResult`, `ConversionEventBatchResult`, `ConversionEventCapabilities`, `ConversionConsentState`, `ConversionUserIdentifiers`, `NormalizedHashedIdentifiers`) to `@openlup/platform/marketing/contracts` and browser-safe consent/payload helpers (`evaluateConversionConsent`, `assertConversionConsent`, `validateConversionEventPayload`, `summarizeConversionEventBatch`) to `@openlup/platform/marketing`. Added deterministic SHA-256 PII normalization helpers (`normalizeAndHashEmail`, `normalizeAndHashPhone`, `normalizeAndHashName`, `normalizeAndHashPostalCode`, `hashConversionUserIdentifiers`) to `@openlup/platform/marketing/server` and the offline `runConversionEventPortConformance` runner to the new `@openlup/platform/marketing/testing` subpath.

Migration: Additive exports on `@openlup/platform/marketing`, `@openlup/platform/marketing/contracts`, `@openlup/platform/marketing/server`, and the new testing subpath `@openlup/platform/marketing/testing` require no SQL schema migration and preserve all existing marketing entrypoints and browser boundaries.

### Per-product and per-SKU tax class overrides on governed catalogue publications

Governed catalogue drafts (`schemaVersion: 4`) and governed publication manifests (`schemaVersion: 3`) now accept an optional nullable `taxClass` on `product` and an optional nullable `taxClassOverride` on each SKU. `catalog_publication_tax_assignments` resolves the effective tax class in deterministic precedence order (`sku.taxClassOverride`, then `product.taxClass`, then the product type's `taxClass` default), and publication issuance validates every explicit non-null tax class against active entries in `catalog_tax_classes` while refusing unknown or retired classes (`catalog_publication_tax_class_unavailable`).

Migration: `catalog.CatalogPublishedProduct`, `catalog.CatalogPublishedProductV3`, `catalog.CatalogPublishedSku`, and `catalog.CatalogPublishedSkuV3` add optional `taxClass?: string | null` / `taxClassOverride?: string | null` fields; apply `db/platform/migrations/20261206194000_catalog_sku_product_tax_class_override.sql` (additive `CREATE OR REPLACE FUNCTION` only) before issuing governed drafts or publications carrying explicit tax-class overrides.

### Opt-in tax-inclusive EU/VAT invoice projection and mixed-VAT documentation

`postgresInvoiceStore` now supports `localDocumentTaxMode: "captured_inclusive_vat"` and exports `projectPostgresTaxInclusiveInvoicePositions` so tax-inclusive stores can project paid single-rate and mixed-VAT orders (including allocated order discounts and pro-rata split delivery buckets) into persisted `accounting_document_positions` rows carrying real per-rate `tax_rate_bps` and zero-drift canonical metadata for `mapCanonicalIssueLines`. The default `localDocumentTaxMode` (`"none"`) leaves the existing zero-tax `LOCAL_DOCUMENT_SQL` path byte-identical. Updated `pricing.mixedTaxRates` in the settings catalogue and `quote-prices.md` to document opt-in mixed-VAT composition (`allowMixedVatRates`, `resolveLineTaxProfile`, `mixedVatOrderDiscounts`, top-level `publishedTaxClasses`, and `readFiscal` `classRates` pinning).

Migration: Additive exports (`projectPostgresTaxInclusiveInvoicePositions` and its TypeScript interfaces) on `@openlup/platform/invoicing` and optional `localDocumentTaxMode?: "none" | "captured_inclusive_vat"` on `createPostgresInvoiceStore` / `createPostgresBillingInvoiceStore` require no SQL schema migration and preserve default `localDocumentTaxMode` (`"none"`) behavior unless explicitly enabled.

### PaymentAdapter US hardening (`ach`, `refundCreate`, `authorizationCaptureSplit`, `event-delta` refunds, `hmac-sha1`)

Added additive, SemVer 1.x backward-compatible US payment adapter capabilities and guardrails:

- Added `"ach"` to `PaymentMethodFamily` in `@openlup/platform/payments/contracts` (used by `PaymentAttemptPort` and `PaymentAdapterCapabilities.captureFlows`).
- Widened `PaymentAdapterCapabilities.refundCreate` and `PaymentAdapterCapabilities.authorizationCaptureSplit` from `"unsupported"` to `"supported" | "unsupported"`, and added optional `createRefund?` and `captureAuthorization?` methods with strictly typed request/result envelopes (`PaymentRefundCreateRequest`, `PaymentRefundCreateResult`, `PaymentAuthorizationCaptureRequest`, `PaymentAuthorizationCaptureResult`) on `PaymentAdapter`.
- Extended `runPaymentAdapterConformance` in `@openlup/platform/payments/testing` to validate `"ach"` flow declarations, `event-delta` `PaymentRefundObservation` classification, and `refundCreate` / `authorizationCaptureSplit` capability contracts and refusal negative controls (non-positive amount, empty idempotency key, capture exceeding authorized amount) while preserving full compatibility for adapters that omit optional capabilities.
- Added `"hmac-sha1"` to the `webhookAuth` enum in `RECIPE_SCHEMA_V1` (`@openlup/platform/recipe-guardrails`).

### `openlup recipe doctor` and read-only `openlup recipe mcp`

`@openlup/platform` adds two composition commands to the `openlup recipe` CLI:

- `openlup recipe doctor [--adapters-dir <dir>] [--seam-root <dir>] [--strict-stage4] [--json]` discovers installed recipes from both canonical `<adapters-dir>/.openlup-provenance.json` and adjacent `*.provenance.json` files, verifies application seam wiring via `sourceLexer`, checks `adapter-component` CSP coverage (`recipeCspToPaymentElementCsp` or `browser/csp.json`), classifies tree integrity (`pristine` vs `locally-modified`), and reports Stage 4 live qualification status (warning at exit `0` by default, or refusing at exit `1` when `--strict-stage4` is passed).
- `openlup recipe mcp [--catalog <dir> | --registry official|<url> [--ref <sha|tag>]] [--adapters-dir <dir>] [--seam-root <dir>]` runs a read-only stdio JSON-RPC 2.0 MCP server (strictly offline by default unless `--registry` is explicitly passed) exposing `list_openlup_providers`, `inspect_openlup_recipe`, and `plan_openlup_recipes`, while leaving `@openlup/core` `openlup-context mcp` completely offline and untouched.

### SMS transport contract, SMS MarketingSync extensions, and communications conformance runners

`@openlup/platform/communications` and `@openlup/platform/communications/contracts` now export the provider-neutral `SmsTransport` contract (`SmsPurpose`, `SmsSendRequest`, `SmsSendRefusalReason`, `SmsSendResult`, `SmsTransportCapabilities`, `SmsTransport`), strict E.164 phone validation (`isValidE164Phone`), and zero-I/O pre-dispatch guards (`guardSmsSendRequest`, `withSmsSendGuards`).

`MarketingSync` contracts add an optional nullable `phone?: string | null` field to `ProfileProjection`, an optional `channel?: ConsentPushChannel` (`"email" | "sms"`) field to `ConsentPushRequest["payload"]`, the `ConsentPushReceipt` type alias, and vendor-neutral helper constructors (`createOpaqueSubjectReference`, `createSyncReceipt`, `createConsentPushReceipt`, `resolveConsentPushChannel`) in `@openlup/platform/communications`.

`@openlup/platform/communications/testing` adds offline conformance runners `runSmsTransportConformance`, `runEcommerceEventsPortConformance`, and `runConsentPushPortConformance`.
