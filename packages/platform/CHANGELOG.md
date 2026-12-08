# Changelog

Notable changes to this public-source workspace package are recorded here.
“Unreleased” means no npm version carries the change yet; immutable OpenLup
source previews may already ship some changes, and their release notes say
which. Stable APIs follow SemVer from 1.0.0; experimental symbols and test-support
subpaths retain their declared limits. This file keeps the current release and the two previous ones;
earlier releases are recorded verbatim in `packages/platform/CHANGELOG-HISTORY.md`
in the source repository.

## [Unreleased]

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

## [1.7.0]

- Publishable on the npm `latest` dist-tag as `1.7.0`, from tag
  `openlup-platform-v1.7.0`.

### Browser-safe subscription retention

The experimental `@openlup/platform/subscriptions/retention` entry exposes the
cancellation-offer policy, managed pause and offer vocabularies, pause duration
descriptors, and strict validation for managed account retention RPC rows.

### Optional recipient subdivision on fulfillment dispatch contracts

`FulfillmentDispatchRequest.recipient` and the fulfillment conformance request
schema now accept an optional `subdivision?: string | null` field for state,
province, or region codes required by US and regional 3PL adapters. Native
delivery and parcel contact helpers pass `subdivision` through when provided
and omit it when unset so existing payloads remain unchanged.

Migration: No action required. Existing dispatch requests, SQL rows, and
adapters without `subdivision` continue to work identically.

### Order-total discounts on mixed-VAT quotes and order drafts

Mixed-VAT tax-inclusive quotes, order draft persistence, and order history
reads now accept order-level (`order_total`) promotion discounts alongside paid
or discounted shipping, allocating discounts proportionally by largest
remainder and coalescing split VAT order-item rows with zero minor-unit drift.
Line-scoped (`appliesTo: "line"`) discounts remain refused on mixed-VAT carts.

`createDbBackedCommerceQuotePort` allocates mixed-VAT `order_total` discounts
only when the host passes `mixedVatOrderDiscounts: "allocate"`. The default,
`"refuse"`, keeps the 1.6.0 refusal `mixed_vat_order_discount_unsupported`.

Migration: apply `20261206140001_promoted_mixed_vat_order_draft.sql`, or the
managed `20261206140000_managed_promoted_mixed_vat_orders.sql`, before passing
`mixedVatOrderDiscounts: "allocate"`. A host with its own order-draft writer
keeps the default until that writer stores the same allocation.

### Inclusive multi-VAT class rates on composed quotes

`DbBackedCommerceQuotePortV2Deps` accepts an optional `publishedTaxClasses`
resolver on tax-inclusive installations and pins optional ascending
`fiscal.classRates` into `pin.composition.fiscal`, `evidence.classRates`, and
the `fiscal-profile` `policyRevision` digest via `tax_calculation_check_domain_v1`
and `tax_calculation_terminal_v1`. Single-rate fiscal pins that omit `classRates`
keep byte-identical hashes and payloads.

Migration: Existing callers of `createDbBackedCommerceQuotePortV2` and single-rate
`readFiscal` bindings continue working without changes. To enable per-SKU VAT
classes on inclusive composed quotes, provide `publishedTaxClasses` on
`DbBackedCommerceQuotePortV2Deps`, return `classRates` entries from `readFiscal`
sorted by `taxClass` in strictly ascending UTF-8 byte order, one entry per class,
and apply the additive platform SQL migration
`20261206150000_tax_calculation_inclusive_class_rates.sql`.

### Provider recipe CLI remote registry, Store Wiring Plan, and isolated verification

`openlup recipe` now validates manifests through the single-source
`@openlup/platform/recipe-guardrails` validator, supports explicit opt-in
remote HTTPS registries (`--registry official|<https-url>`, `--ref <sha|tag>`,
`--allow-unverified`) with redirect refusal, SHA-256 `fileDigests` verification
before disk writes, and `compatibility-matrix.json` version gating, merges
built-in Tier 2 platform providers with Tier 3 recipes via
`--include-platform` and `--capability <tag>`, adds `openlup recipe plan` to
produce merged Store Wiring Plans with conflict detection, upgrades `scaffold`
to `@openlup/platform/adapter-kit` with dynamic platform versioning and
`scaffold-only` verification semantics (`--allow-scaffold`), and runs an
isolated TypeScript typecheck (`--skip-typecheck`) plus bounded Vitest stderr
capture during `openlup recipe verify`.

Migration: Every recipe verification (`openlup recipe verify`,
`openlup recipe add --verify` and `openlup recipe scaffold --verify`) now runs an
isolated TypeScript typecheck and exits `74` (`OPENLUP_E_RECIPE_TSC_MISSING`) when
TypeScript is not installed locally; install TypeScript in the application or
pass `--skip-typecheck`. Standalone `openlup recipe verify` also exits `1`
(`OPENLUP_E_RECIPE_SCAFFOLD_UNIMPLEMENTED`) on unimplemented scaffold skeletons
unless `--allow-scaffold` is passed; a successful `openlup recipe scaffold --verify`
exits `0` with `state: "scaffold-only"`.

### Provider recipe guardrails subpath and forward-tolerant manifest v1.1

`@openlup/platform/recipe-guardrails` (`experimental`) now exports the
single-source `RECIPE_SCHEMA_V1` (forward-tolerant `x-*` extensions, slug
`domain`, optional `wiring`, `credentials`, `capabilityTags`, and
`providerApiVersion`), hardened `CSP_SCHEMA_V1`, `validateRecipeManifest()`,
`validateRecipeCspManifest()`, `RECIPE_AST_GREP_RULES`,
`createRecipeEslintConfig()`, and `discoverTier2PlatformProviders()`.

Migration: Existing v1 recipe manifests remain valid with `"schemaVersion": 1`.
Recipe tests can import `validateRecipeManifest` and `validateRecipeCspManifest`
directly from `@openlup/platform/recipe-guardrails` instead of reading
`../../schema/*.json` from disk.

### Storefront proof requirements

The storefront scenarios reference lists the installed proof requirements and
their reasons by flow and tier. The package uses the same declarations for
verification, runner lookup, fixture states and selling capability claims.

Migration: Keep the same imports from `@openlup/platform/lifecycle` and
`@openlup/platform/storefront/testing`. The API reports now follow the
declarations into an internal module. Existing imports, proof files and
fixture addresses continue to work.

### Storefront proof fault diagnostics

Runner findings use fixed diagnostics for browser and harness faults. A page
settle timeout reports the unfinished request count and time bound. The direct
page handle retains its detailed diagnostic.

Migration: Existing scenario inputs and saved format-1 verdicts work as before.
Use finding codes and step coordinates when checking the runner's findings.

### Storefront testing selectors and request matchers

The test-support `@openlup/platform/storefront/testing` subpath supports
separate state and action selectors and named request matchers. Additional
matches appear in format-1 verdict steps and clean-run stimulus counts.

Migration: Move custom state selectors from `actions` to `states`, keeping
action selectors in `actions`. Move `commands.keyHeader` beside `commands`
in adapter and runner options, keeping `create` and `read` in `commands`.
Harnesses using markup anchors and the default header keep their proof
declarations. Saved format-1 verdicts need no migration.

### Subscription inventory forecast input read order

`buildSubscriptionInventoryForecast` restores the input read order from 1.5.1.
The response metadata getters run before the subscription count getters.
