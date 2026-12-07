# Changelog

Notable changes to this public-source workspace package are recorded here.
“Unreleased” means no npm version carries the change yet; immutable OpenLup
source previews may already ship some changes, and their release notes say
which. Stable APIs follow SemVer from 1.0.0; experimental symbols and test-support
subpaths retain their declared limits. This file keeps the current release and the two previous ones;
earlier releases are recorded verbatim in `packages/platform/CHANGELOG-HISTORY.md`
in the source repository.

## [Unreleased]

### Storefront value anchors, controller bindings type, pure late-create helper, tier-scoped widths, and managed-to-owned upgrade handoff

- Added `storefrontAnchor.value` (`payable_total`, `recurring_total`, `delivery_amount`, `tax_amount`, `first_order_total`, `cadence`, `terms_revision`) and `StorefrontValueName` (`@experimental`) to `@openlup/platform/storefront`.
- Exported `PurchaseContinuationBindings` and pure clock-injected `isLateCreatePending` (`@experimental`) from `@openlup/platform/storefront`.
- Added per-tier `widths` on `StorefrontFlowDescriptor` (`postgres_sandbox: [1280]`, `fixture_preview: [320, 1280]`), enforced across `evaluateStorefrontFlow` / `evaluateObservedStorefrontFlow`.
- Moved `Finding`, `StorefrontCapability`, and `StorefrontFlowDescriptor` type definitions into `packages/platform/src/lifecycle/storefrontContracts.ts` so `packages/platform/api/lifecycle.api.md` no longer leaks internal `dist/storefront/registry/*` declaration sections (while `StorefrontFixtureState` and `StorefrontScenario` remain defined in `packages/platform/src/storefront/registry/types.ts` and exported from `@openlup/platform/storefront/testing`).
- Updated `planAppUpgrade` and `applyAppUpgrade` to preserve starter-relinquished files that move from predecessor `managed` snapshots into candidate `ownership.json#owned`.

Migration: Public types `StorefrontFlowDescriptor`, `StorefrontCapability`, and `Finding` continue to be exported from `@openlup/platform/lifecycle`, and `StorefrontFlowDescriptor`, `StorefrontScenario`, and `StorefrontFixtureState` continue to be exported from `@openlup/platform/storefront/testing` with unchanged consumer imports; `StorefrontFlowDescriptor["tiers"][number]` adds optional `widths?: readonly number[]` and `purchaseContinuationFlow` sets `widths: [1280]` on `postgres_sandbox` (no SQL migration required).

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

## [1.6.0]

- Publishable on the npm `latest` dist-tag as `1.6.0`, from tag
  `openlup-platform-v1.6.0`.

`@openlup/platform/blob` now distinguishes missing objects from failed existence
checks. Failed checks reject with `blob_exists_unavailable` and retain the
underlying error as the cause. Listings sort keys after collecting all pages
and reject invalid continuation with `blob_list_pagination_invalid`.
Supabase listings support clients with defaulted paging options. Clients that
ignore paging options can return their complete first page again.

Hardens object-storage key validation and webhook X.509 certificate verification:

- Rejects unsafe object-storage keys (empty keys, leading or trailing slashes,
  `.` or `..` path segments, backslashes, `?`, `#`, NUL, and ASCII control
  characters) across all built-in `@openlup/platform/blob` adapters while
  preserving valid nested keys, and validates URL origins on URL-based deletes.
- Enforces the `validFromDate <= now <= validToDate` validity window for both
  the signing certificate and root certificate during detached JWS webhook
  certificate-chain verification.

`@openlup/platform/blob` adds optional private object-storage operations across
its adapters while preserving existing default and unset paths:

- `S3ObjectClient` gains optional `getObject`, `presignGetObject` and
  `presignPutObject` members.
  `createS3BlobStorage` declares `read`, `signedReadUrl` and `signedUploadUrl`
  only when the supplied client exposes the corresponding member.
- `createS3ClientFromEnv` provides all three operations, loading the optional
  `@aws-sdk/s3-request-presigner` peer lazily on first presign call with the
  existing `OPENLUP_E_PEER_MISSING` error shape, signing `Content-Type` on
  presigned PUT uploads with `requestChecksumCalculation: "WHEN_REQUIRED"` (so
  signed uploads never embed empty-body checksums), and supporting opt-in
  `BLOB_S3_CHECKSUMS=when_required` for direct S3 client operations.
  If an injected SDK lacks a GET command, `getObject` and `presignGetObject`
  reject with `blob_s3_get_object_command_missing`.
- `bindBlobPort` binds `s3` with `BLOB_S3_BUCKET` alone, deriving the
  endpoint's path-style address (not a public read grant) when
  `BLOB_S3_BASE_URL` is omitted (refusing leading or trailing whitespace in
  `BLOB_S3_BUCKET` on that derived-URL path while keeping explicit
  `BLOB_S3_BASE_URL` bindings verbatim).
- `SupabaseStorageBucket` gains optional `download` and `createSignedUrl`
  members; `createSupabaseBlobStorage` returns a plain object that keeps
  `storage.from(bucket)` lazy and always exposes `read` and `signedReadUrl`
  (presence-based discovery is not a contract on the Supabase adapter; an
  injected bucket lacking `download` or `createSignedUrl` rejects at call time
  with the corresponding `*_unavailable` error). `createFilesystemBlobStorage`
  adds `read`.

The S3 blob adapter supports create-only and exact-length signed PUT grants
for verified deployments. Enable verified constraints server-side via
`BLOB_S3_SIGNED_UPLOAD_CONSTRAINTS` or pass `verifiedSignedUploadConstraints`
to `createS3BlobStorage`. Constrained grants include the required signed
headers. The default continues to issue legacy grants only.

`createCheckoutRecoveryInspection` presents `terminalStatus: 'paid'` and
`paidOrder` only after a fresh token inspection, read after the order and
payment reads, confirms a current link (`active` or `order_not_recoverable`)
for the same order and client. This applies to every paid answer: the
validated order, the latest descendant, the token status fallback and the
payment resolver. An expired, revoked, used or mismatched link receives the
existing nonrecoverable fallback without paid fields. Eligible expired-order
recreation and every unpaid answer are unchanged.

Migration: No schema or configuration change. A caller that showed paid
status to holders of expired links should send those buyers to sign in. The
token port's `inspect` is now called once more when an inspection reaches a
paid answer.

The purchase continuation controller refuses a submit when storage no longer
matches the admitted continuation identity and attempt, or the payload fingerprint
under the selected policy. The controller returns `storage_unavailable` before
deriving a command key when it observes a conflicting record.

Hardens direct customer magic-link admission and adds opt-in client IP resolution for checkout payer evidence:

- `CustomerMagicLinkHandlerOptions` in `@openlup/platform/identity` adds an optional `checkDirectAttempt?: (input: { ip: string; email: string }) => Promise<MagicLinkDecision>` hook invoked on the `node-postgres` path before issuing a challenge while preserving the uniform `{ accepted: true }` response, and reports neutral `{ feature: "customer_auth", reason: "customer_auth_not_configured" }` details when configuration is missing.
- `providerPayerFromRequest` and `createCommerceCheckoutHandler` in `@openlup/platform/commerce/server` accept an optional `resolveClientIp?: (req: HttpRequest) => string | null` resolver while preserving the existing `x-forwarded-for` / `x-real-ip` fallback when omitted.

Migration: No action required for existing 1.x consumers. Adopters wiring `rateLimitClientAddress` into `resolveClientIp` should map `"unknown"` to `null`.

Hardens HTTP payload limits, query parsing, and Node HTTP server timeouts across `@openlup/platform`:

- `@openlup/platform/channels/server`: `createChannelWebhookHandler` now responds with HTTP `413` (`code: "BAD_REQUEST"`, `details: { connectorKind, code: "PAYLOAD_TOO_LARGE", reason: "body_too_large" }`) when `deps.readRawBody` throws `WebhookBodyTooLargeError`.
- `@openlup/platform/http`: `parseQuery` and `decorateRequest` now allocate `req.query` with `Object.create(null)` and reject `__proto__`, `constructor`, and `prototype` keys.
- `@openlup/platform/http` & `@openlup/platform/adapter-kit`: `NodeHttpRuntimeOptions` gains optional `serverTimeouts?: { headersTimeoutMs?: number; keepAliveTimeoutMs?: number; requestTimeoutMs?: number }`. `createNodeHttpRuntime` sets `server.headersTimeout = 15_000`, `server.keepAliveTimeout = 5_000`, and derives `server.requestTimeout` from static route deadlines (`durations.{bff,cspReport,bffRouter}` and `maxDurationMs` on `extraEntrypoints`/`pathEntrypoints`/`fallbackPathEntrypoints`) with a `70_000` ms floor when omitted.

Migration: No action required for existing 1.x consumers when `serverTimeouts` is omitted. Callers of `createChannelWebhookHandler` or `readRawBody` that previously relied on HTTP `400` for oversized webhook bodies now receive HTTP `413` with `details.code === "PAYLOAD_TOO_LARGE"`, and callers inspecting `req.query` must not assume `Object.prototype` methods (such as `req.query.hasOwnProperty`). `requestTimeoutMs` bounds receipt of the request, not handler execution, so long `durations.scheduled(jobId)` deadlines need no listener change.

- Starter application file upgrade plans describe owned-file, owned-directory, line-ending and managed-region conflicts with repair guidance. Storefront verdicts can carry an upgrade version pair.

- Managed storefront checkout accepts mixed VAT and allocates charged delivery across rates. Managed mixed-rate renewals accept zero order discount and omit all shipping totals.

Migration: Apply `supabase/migrations/20261202180000_managed_mixed_vat_orders.sql` on the managed Supabase chain before enabling the quote port's per-line tax resolver. Include the fallback `taxProfile` and every profile the resolver can return in `supportedTaxProfiles`. See “Enable mixed VAT in managed checkout” in the database migrations guide.

- Managed pause timers and account forecasts recognize a pause reopened at the same instant its predecessor closed. Malformed legacy reminder dates affect only their matching windows.

Migration: Apply `supabase/migrations/20261202180004_managed_retention_pause_ties.sql` after the managed retention migration.

Corrects the managed Storage transfer proof fixture to record the Cache-Control
value it writes to S3, and checks that projection rejects a mismatched value.

- Managed subscriptions support a 61-day pause, customer date edits, attributed skip and reschedule outcomes, and optional history-based account nudges and pause forecasts.

Migration: Apply `supabase/migrations/20261202180001_subscription_retention.sql` before exposing the commands. Timed auto-resume shifts the original anchor by the full pause window with an execution-time floor. An in-flight pause can have a previously sent reminder with the earlier cadence-stepped date and resume using the shifted date. Matching legacy reminders remain recorded and prevent duplicates for the same end. Existing receipts and pause rows carry forward. The widened outcomes source feeds both existing analytics views with unchanged predicates.

- Customer pause commands accept the 61-day preset and can set or extend the
  current pause date. Native retention outcomes include attributed schedule
  and resize events and date edits under the existing reader permissions.

Migration: Apply `20261202180002_subscription_retention.sql` before upgrading
the native subscription command and reminder worker. Existing pause rows and
receipts are preserved. Pause reminders use an end-specific key and continue
to recognize matching legacy evidence. Native save-offer presets are unchanged.

`@openlup/platform/observability/testing` now exports `__resetDeprecationNoticeRegistryForTests`, and the test-only export on `@openlup/platform/observability` is marked `@deprecated` for removal in 2.0.0 while remaining intact throughout 1.x.

Migration: Update test suites importing `__resetDeprecationNoticeRegistryForTests` from `@openlup/platform/observability` to import it from `@openlup/platform/observability/testing` instead. Existing 1.x callers continue to work without changes.

Improve portability and optional-peer diagnostics across `@openlup/platform`:

- The `openlup` settings CLI (`bindSettings`) translates direct missing-`pg` errors (`ERR_MODULE_NOT_FOUND` / `MODULE_NOT_FOUND`) into `OPENLUP_E_PEER_MISSING: pg is required by the OpenLup settings CLI; install it alongside @openlup/platform` while preserving `{ cause }` and passing transitive or unrelated errors through unchanged.
- `AdminMagicLinkHandlerOptions` adds an optional `missingConfigDetails?: Record<string, unknown>` field, and `createAdminMagicLinkHandler` defaults to neutral missing-configuration details (`{ feature: "admin_auth", reason: "admin_auth_not_configured" }`) instead of hardcoding a provider environment variable name.
- `CommunicationRecipientRef` in `@openlup/platform/communications/contracts` accepts optional generic parameters `<System extends string = "supabase", Table extends string = "testers">` so adopters can type custom directory vocabularies without breaking existing 1.x callers.

Migration: No action required for existing 1.x consumers. Unparameterized `CommunicationRecipientRef` keeps the default `"supabase"` and `"testers"` literal types; adopters wanting custom directory identifiers may pass explicit type arguments (for example `CommunicationRecipientRef<"postgres", "contacts">`), and callers that rely on specific missing-config HTTP 503 `details` in `createAdminMagicLinkHandler` may supply `missingConfigDetails`.

When a starter ownership inventory reserves `owned/client/`, `openlup upgrade`
refuses snapshots that manage the directory, an ancestor, or any file
inside it. Apply stops before writing any files when it finds an overlap.

- `openlup verify` reports purchase continuation support, host bindings, build-matched verdict coverage and storefront sell status when the application supplies storefront observations.

- Sell status reports recorded purchase-continuation proof for the current build. Both required tiers must qualify. The PostgreSQL pending-activation gap remains visible.

- Storefront readiness credits tier-compatible observers and reports why a current verdict was refused. Purchase-continuation readiness requires the pending-activation fixture proof and reports the starter's PostgreSQL coverage gap in text and JSON.
- Require the catalogue control as run and diagnose retained rows outside the required configuration, channel or width.

Restore the `@openlup/platform/blob` SDK loader type from 1.5.1. Custom loaders
can again use PUT constructors that require a body, send results with private
body fields, or SDKs with their own GET constructor, checksum options, or list
continuation token types.
This fix changes TypeScript declarations only.

- The storefront fixture catalogue marks the same-attempt card retry and resumed handoff as addressable. The starter's State Contact Sheet captures both states from their existing fixture routes at 320 and 1280 pixels.

Harden storefront purchase continuation, page-handle testing and starter client resilience:

- `createPurchaseContinuation().startOver()` now resets `settled` only after the terminal or restart transition succeeds, keeping a settled purchase protected if `startOver()` fails or does not reach a terminal state.
- `createPageHandle().settled()` cancels its polling loop on timeout or teardown, and `createPageHandle().intercept()` detaches request listeners if `page.route()` rejects.
- `createPageHandle().settled()` counts a blocked or withheld request as finished once the handle aborts it, even if the browser emits neither `requestfinished` nor `requestfailed`. This avoids a spurious `storefront_page_settle_timeout`.
- The neutral starter client catches rejected promises in async form and button handlers, applies a default 15 s request timeout (composable with an optional caller `AbortSignal`) on configuration fetches, renders an actionable fallback on startup or route render failure, and disposes quote-acceptance expiry timers on view unmount.

- Report managed storefront region fields, destination tax at checkout and stored recurring-consent evidence as supported; add `storefrontAnchor.field.address_region` while retaining the embedded card entry limitation and live provider qualification requirement.

Migration: If you maintain an exhaustive label map over `storefrontAnchor.field`, add a label for `address_region`.

- Storefront testing adds the `account.signed_in` state and a scripted read of an active subscription with a store-supplied product.

Add the experimental exports `createFixtureBindings`, `storefrontFixtureStates`
and `StorefrontFixtureState` on the testing subpath
`@openlup/platform/storefront/testing`. Scripted transports cover create replay,
status, payment decline and retry, pending settlement, activation pending and
synthetic provider actions.
Each session isolates subjects and uses an injected clock and identifier seed.
The state catalogue records permanent ids, reach and reusable obligations,
including consent, quote changes, tax review and handoff resumption. Hosts still
own routing, session admission, catalogue data, prices and provider parity.

The starter's fixture proof and state-list commands first ship in the 1.6.0
starter. If you use an older starter, including 1.5.1, upgrade the starter first.

Mount a provider-backed payment form with the experimental `PaymentElementBinding`
and `attachPaymentElement`. The form adds the `submit_payment` and
`reload_payment_form` action anchors. `createFixtureBindings().paymentElement`
scripts four fixture states: `checkout.payment_form_unavailable`,
`checkout.payment_form_loading`, `checkout.payment_form_ready`, and
`checkout.payment_form_failed`.

The `client_action_pending_reload_return` scenario checks that
`settled_after_element_return` captures payment on the existing attempt.
The scenario returns `not_run` if the harness omits that outcome from its capabilities.

Migration: Add labels for the new action and state names in exhaustive maps
declared with `satisfies Labels<…>`.

Storefront scenario proofs now require each offered control to be actionable while the expected state is visible. The Playwright page handle checks offers without clicking. A custom page handle can supply the optional `observeOffers` method. Control findings retain state observations made inside the step even when they disappear before the settled verdict snapshot.

The native winback policy accepts `excludedCancelReasonCodes`, a list of
unique, non-empty strings from your store's cancellation reasons. Exact matches
are excluded at planning and again before sending an existing intent. A missing
cancellation reason passes the reason check.

Migration: Apply `20261202180003_subscriber_winback_exclusions.sql` before
setting `excludedCancelReasonCodes` in `subscriber_winback_policy`. Omit the
field or use an empty list to preserve current eligibility.

- `@openlup/platform/subscriptions` adds the experimental `resolveCancelOffers` and `slideTarget` helpers. To opt in, pass the displayed reasons, category mapping, unanswered and suppressed categories, ordered offers and presets, availability, and the date window from your application. Slide dates use local noon and keep the first offer when multiple shifts resolve to the same date.
