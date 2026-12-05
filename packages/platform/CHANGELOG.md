# Changelog

Notable changes to this public-source workspace package are recorded here.
“Unreleased” means no npm version carries the change yet; immutable OpenLup
source previews may already ship some changes, and their release notes say
which. Stable APIs follow SemVer from 1.0.0; experimental symbols and test-support
subpaths retain their declared limits. This file keeps the current release and the two previous ones;
earlier releases are recorded verbatim in `packages/platform/CHANGELOG-HISTORY.md`
in the source repository.

## [Unreleased]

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

## [1.5.1]

- Publishable on the npm `latest` dist-tag as `1.5.1`, from tag
  `openlup-platform-v1.5.1`.

- The package README now opens with what the platform runtime gives a subscription-first store, summarizes what is new in 1.5.0, and maps each capability to its subpaths. The npm description and keywords are sharper. No code, API or schema changes.

## [1.5.0]

- Publishable on the npm `latest` dist-tag as `1.5.0`, from tag
  `openlup-platform-v1.5.0`.

- `@openlup/platform/pricing`, `@openlup/platform/commerce`, `@openlup/platform/commerce/server`, `@openlup/platform/commerce/server/native-checkout`, `@openlup/platform/invoicing`, and `@openlup/platform/subscriptions` add opt-in support for tax-inclusive baskets containing multiple VAT rates in one store:
  - `DbBackedCommerceQuotePortDeps` adds optional `resolveLineTaxProfile` (validated against `supportedTaxProfiles`) with proportional ancillary delivery VAT splitting across distinct VAT rates while preserving byte-identical output for single-rate baskets.
  - `createCommerceQuoteSchemas` adds opt-in `allowMixedVatRates` (default `false` to preserve strict single-rate contracts; enabled by `native-checkout` and `expiredCheckoutRecovery`).
  - Mixed-VAT quotes refuse an order discount. `createDbBackedCommerceQuotePort` throws `CommerceQuoteError` with code `PRICING_INVARIANT_VIOLATION` and `details.reason` `mixed_vat_order_discount_unsupported`, and the `allowMixedVatRates` quote schemas reject such a quote. Native checkout and expired-checkout recovery validate quotes with those schemas, so recovery reports `unavailable`. The native order-draft writer allocates an order discount to the stored order items differently from the quote, so the stored item net amounts and the stored tax could disagree. Mixed-VAT quotes without an order discount, including those with only a shipping discount, and single-rate quotes are unchanged.
  - Known 1.5.0 boundaries (deferred to 1.6.0 under the 1.5.0 SQL freeze): `createDbBackedCommerceQuotePortV2` inclusive mode remains single-fiscal-profile per installation, and mixed-VAT quotes with an order discount stay refused until a 1.6.0 SQL forward matches the quote's allocation.

  These changes apply without the opt-in:
  - `deriveOrderMoney` no longer reports `"mixed_vat_rates"` for a mixed-VAT order it can allocate. It reconciles each line's VAT and the proportional delivery VAT, and reports `"tax_total_mismatch"` when the stored tax disagrees. `"mixed_vat_rates"` remains in `OrderMoneyIssueCode` for unallocatable zero-weight or malformed inputs.
  - `mapCanonicalIssueLines` accepts one `delivery` position per distinct VAT rate. Each delivery position needs `shippingGrossMinor - shippingDiscountMinor === totalGrossMinor`; when there are several, each also needs quantity 1 and matching unit and total amounts. A second `delivery` position previously failed with `accounting_invoice_canonical_position_cardinality_invalid`. That code now covers a repeated delivery VAT rate and a position that is neither `item` nor `delivery`.
  - `mergeSubscriptionAgreedQuote` merges subscription lines with different VAT rates. It previously threw `subscription_reprice_sized_agreed_price_unreadable`.

Migration: If your application relied on `"mixed_vat_rates"`, the single-delivery refusal or the agreed-quote refusal to stop mixed-VAT data, add that check in your own code. Handle `details.reason` `mixed_vat_order_discount_unsupported` where you handle the other mixed-VAT quote refusals.

- `@openlup/platform/catalog` releases the secondary snapshot probe connection in the catalog admission fence immediately after its visibility probe settles instead of holding it through the checkout read and commit.

Migration: None. Existing callers require no code or schema changes.

The dormant native catalogue price writer now requires a compatible subscription price for every active core SKU, including SKUs offered only as standalone purchases. An effective subscription pricing policy can supply that price when the resulting amount is positive.

Apply the normal ordered PostgreSQL migrations. Existing installations need no application or configuration change to keep using gross pricing.

Experimental v1 catalogue price preview now refuses exclusive lists. Select
an eligible gross list and retry the preview. Experimental catalogue activation
readiness reports per-SKU pricing and tax-class coverage on the sole effective
exclusive list.

Migration: Apply the ordered native migrations through the catalogue price
readiness forward and deploy the matching reader before using exclusive
readiness. Bind `CatalogInstalledReadiness.hasTaxClassMapping` to the checkout
class map. Gross use follows the normal ordered migration with no composition
changes.

- `@openlup/platform/pricing` and `@openlup/platform/pricing/contracts` add experimental version 2 basis-aware catalog base price setup contracts, schemas, handler (`createCatalogPriceSetupHandlerV2`), and PostgreSQL store (`createPostgresCatalogPriceSetupV2Store`) supporting both `net`/`tax_exclusive` and `gross`/`tax_inclusive` price lists while leaving version 1 gross-only APIs unchanged.
- `@openlup/platform/commerce`, `@openlup/platform/commerce/server`, and `@openlup/platform/commerce/server/native-checkout` add optional `taxMinor` / `taxLabel` support for paid-order emails and accept tax-exclusive `commerce.v0` quote envelopes with `taxIncluded: false` and `taxCalculationId`.
- `@openlup/platform/invoicing` extends `LOCAL_DOCUMENT_SQL` in `createPostgresInvoiceStore` to include a `sales tax` position when an order persists `tax_minor > 0`.

Migration: None. All additions are backwards-compatible with existing tax-inclusive callers.

- Batch catalogue publication projection queries across SKUs and price operations (GTIN conflict checks, ordered price-context locking, SKU inserts and updates, identifier upserts and compensation cleanup, and effective base-price verification) and deduplicate publication login checks and definition-pack inspection during installation.

- Added the experimental `readPublishedSkuTaxAssignments` server helper and optional `exclusive.publishedTaxClasses` quote port binding. Fresh exclusive quotes can resolve merchandise tax assignments for the exact SKU selection and its verified catalogue publications after plan admission.

Migration: Apply the native migration before configuring the binding. Return the trusted SKU IDs and an expected selection digest from `readSelection`. Use `null` to select the current publication. Handle catalogue refusals at `/plan/skus` and `/plan/expectedSelectionDigest`.

- `@openlup/platform/catalog` batches `createPostgresCatalogPublicationReads().reads.history` and `createPostgresCatalogDraftStoreV4().list` into constant-count PostgreSQL queries per page instead of per-row queries, preserving verification, ordering, cursor, byte-cap, and refusal semantics.

Migration: No action required; no public API or schema changes.

- `@openlup/platform/channels/server` batches listing offer-ref lookups and deduplicates historical bundle reads in `createManagedChannelPurchasedContextRead().contexts`, and reads order reservations and order items once per order in `createChannelExposureReservationRail` with `Map`-indexed lookups instead of per-line reads, preserving ordering, validation, and error semantics.

Migration: No action required; no public API or schema changes.

- New versioned checkout money requires verified destination evidence with checkout issuance and checkout order lineage. Connected restore retains the original live and erased money evidence.
- Native expired checkout recreation returns typed `unavailable` if either order has a versioned destination binding.

Migration: Apply the full platform migration chain before restarting native checkout recovery. Use READ COMMITTED for fresh admission and the native recreation transaction. Handle `unavailable` and route authorized requests for orders with versioned destinations through the owner's v2 order workflow. Continue to authorize payment and status recovery through their separate entry points.

- Native fulfillment dispatch can send marked parcels using their verified frozen contact and provider selection. On scoped contention, roll back and retry, and expect later contended list entries to be skipped for the current batch.
- Worker recovery validates the original provider acceptance and ACK keys before recording evidence, including after parcel contact is scrubbed.

Migration: Apply the complete platform migration chain through `20261129160020_fulfillment_verified_dispatch.sql` before restarting native fulfillment consumers. To branch on a retryable dispatch refusal, check `'refusal' in result && result.refusal?.reason === "destination_busy"` on the worker result; `result.refusal.retryable` is then `true`.

- `@openlup/platform/subscriptions`: added governed subscription offer policy guards (`assertGovernedSubscriptionOffer`, `assertSubscriptionDisclosure`, `assertActiveSubscriptionRepriceAllowed`, `GOVERNED_US_CADENCE_DAYS`, `MAX_SUBSCRIPTION_DISCLOSURE_BYTES`, `GovernedSubscriptionPolicyError`) and optional `pricingMode` on `RenewalRetainedTerms`.
- `@openlup/platform/payments`: added optional `afterProcessed` webhook hook on `createPostgresProviderPaymentRail`.

Migration: None. Existing callers require no code or schema changes.

- `@openlup/platform/communications/klaviyo` handles storage failures during HTTP `429` cooldown persistence in `events.exportEvent` by quarantining the account and returning `{ kind: "retryable", reason: "cooling", afterSeconds }` instead of `{ kind: "unknown", reason: "acceptance_ambiguous" }`, and trims and caps `Retry-After` cooldown values at 86,400 seconds (24 hours) across all adapter HTTP paths.

Migration: No action required; all exported symbols and signatures in `@openlup/platform/communications/klaviyo` are unchanged.

- Native privacy reconciliation refuses invalid contributor dispositions with `PRIVACY_RECONCILIATION_APPROVAL_UNVERIFIED`. Erasure replay continues to report incomplete coverage until the owner successfully reconciles the missing contributor.

Migration: `unverifiedPrivacyReconciliationApproval()` gains an optional
`reason` parameter, so existing calls compile and behave as before. Before:
`unverifiedPrivacyReconciliationApproval(): PrivacyRefusal`. After:
`unverifiedPrivacyReconciliationApproval(reason?: "binding" | "disposition"): PrivacyRefusal`.
Omitting `reason` keeps the approval-binding refusal. Pass `"disposition"` when
a contributor's reconciliation disposition cannot be verified; the refusal keeps
the same code and carries disposition-specific recovery facts.

Native payment recording refuses fresh attempts on cancelled intents and on unsettled cycle intents linked to a cancelled subscription, preserving settled behavior and exact replays.

Migration: Apply the complete native platform migration chain through the closed-settlement provider-attempt forward.

- `@openlup/platform/subscriptions`: added additive dynamic tax snapshot fields and `withTax` support on `createNativeRenewalCodec` for `net_fixed` renewals, `RENEWAL_TAX_DEFERRAL_CAP_MS`, `isRenewalTaxQuoteExpired`, `isRenewalTaxDeferralCapExceeded`, optional `dynamicTax` hook on `createNativeSubscriptionBinding` and `runOneAutomaticSubscriptionRenewal`, non-terminal snapshot reuse, pending tax transaction registration on renewal preparation, and no-dunning terminal refusal handling for `net_fixed` renewals.

Migration: None. Existing callers require no code or schema changes.

- `@openlup/platform/composition` hardens the Node host scheduler HTTP compatibility bridge by setting `redirect: "manual"` to refuse 3xx redirects without following, enforcing a default 60-second request timeout, and canceling the response body stream before clearing the timeout timer.

### Fulfillment HTTP transport hardening

- `@openlup/platform/fulfillment/omnipack` keeps the per-attempt request timeout active while streaming response bodies, enforces a 5 MiB response body byte limit with stream cancellation on overflow or abort, validates product SKUs in `productSync.addProductPack` before URL construction, and applies bounded backoff honoring `Retry-After` on retryable `GET` responses.

- The client now reads a response from the injected `fetchImpl` through `response.body` as a stream. It calls `response.text()` only when `body` is `null`.

Migration: Public signatures and wire contracts are unchanged. A host that
observes response bodies by replacing `text()` on the `Response` its
`fetchImpl` returns no longer sees those reads. Move the observation to the
stream: tee `response.body`, read one branch, and return
`new Response(otherBranch, { status, statusText, headers })`. A test that fakes
an unreadable body through `text()` should fake it with an erroring
`ReadableStream` instead. Hosts that pass `fetch` unchanged need no action.

- Resolve `@openlup/core` from `--root` or the installed sibling package before `process.cwd()` when delegating `openlup upgrade impact`, `openlup doctor`, and `openlup agents sync`, and add `1.5.0` portable SQL advisories for closed-settlement provider attempt fencing and renewal template freshness.

- Add `openlup upgrade impact`, `openlup doctor`, and `openlup agents sync` CLI subcommands delegating directly to the installed `@openlup/core` `openlup-context` tool.

- `@openlup/platform/payments/stripe` adds the experimental frozen `stripePaymentElementCsp` directive set for mounting embedded card elements without loosening framing or form targets.

Migration: None. Additive experimental export only.

- Hardened outbound payment HTTP transport to keep the request timeout active through response body consumption, set `redirect: "manual"` and reject `3xx` redirects without following them, and enforce streaming byte limits on response and failure bodies (1 MiB for JSON responses and 16 KiB for error diagnostics).

- Added standalone webhook verify-port factories and config types on `@openlup/platform/payments/stripe` and `@openlup/platform/payments/tpay` (with lazy root certificate resolution, default `redirect: "error"` certificate fetching, configurable `aliasPrefix`, and optional `eventIdentityDialect`), enabling verified webhook ingress without instantiating outgoing API execution clients.
- Added optional `usable?: boolean` on `PaymentWebhookMethodRefPort.upsertFromWebhook` results so `createVerifiedPaymentIngress` clears `event.reusableMethod` before `afterProcessed` when method registration is rejected (`usable: false`), while preserving default behavior when omitted or `true`.
- Added optional `aliasPrefix?: string` (default `"openlup_"`) to adapter configuration, execution adapter options, and alias helpers in `@openlup/platform/payments/tpay`.
- Added optional `providerCustomerRef?: string | null` to `VerifiedMethodEvidence` and `NormalizedProviderPaymentWebhook`, populated on verified method/setup payloads outside event fingerprints and `rawPayload`.

- Add sidecar `sql/portable-advisories.json` documenting portable PostgreSQL improvements that require managed adaptation, without altering `sql/manifest.json`.
- Add optional `resolveReadbackId` to `PaymentProviderReconciliationProvider` (`@openlup/platform/payments/contracts`), consult it in `verifyPaymentAttemptNow`, and implement it in `@openlup/platform/payments/tpay` so live readback resolves `providerSessionId` instead of falling back to a `TR-*` display title.
- Add once-per-process, fail-open, zero-PII `emitDeprecationNoticeOnce` (and `__resetDeprecationNoticeRegistryForTests`) to `@openlup/platform/observability`.

- Batch PostgreSQL queries in communications delivery reconciliation (`listEvidence`), communications sync (`claimBatch`), invoicing delivery claiming (`claimDeliveries`), subscription at-risk notice control checks (`runAtRiskNotices`), and ecommerce event projection (`project`) to eliminate per-row N+1 round-trips without changing query semantics or public contracts.

- `@openlup/platform/data`, `@openlup/platform/marketing/server/postgres`, and `@openlup/platform/commerce/server/native-checkout` pass the `discard` flag to `PoolClient.release(discard)` when a transaction `ROLLBACK` fails, preventing poisoned connections from returning to the pool.
- `@openlup/platform/commerce/server/native-checkout` orders promotion definition reads with `COLLATE "C"` and batches promotion lock acquisition into a single query in `COLLATE "C"` order to align lock ordering with SQL draft admission and avoid per-promotion lock round-trips.

Migration: No action required; no public API or schema changes.

- Removed unused experimental catalogue admission and order money v2 exports from `@openlup/platform`: `createPostgresCatalogAdmission` (`@openlup/platform/catalog`), `CatalogAdmissionInput` and `CatalogAdmissionPort` (`@openlup/platform/catalog` and `@openlup/platform/catalog/contracts`), `buildCatalogOwnerQuote` and `withCatalogAdmissionFence` (`@openlup/platform/catalog/testing`), and `OrderMoneyV2` and `PaidOrderMoneyV2` (`@openlup/platform/commerce` and `@openlup/platform/commerce/contracts`).

Migration: Remove imports of these retired experimental symbols; use the current experimental quote money contracts (`CommerceQuoteMoneyV2` from `@openlup/platform/pricing` or `@openlup/platform/pricing/contracts`, and `CommerceMoneyBodyV2` from `@openlup/core/pricing`) and `@openlup/platform/commerce/server` (`catalogAdmissionRefusal`) instead. No database schema or migration changes are required.

- Removed the unpublished experimental `createOrderDraftReceiptsPrivacyContributor` export from `@openlup/platform/identity` and the unpublished post-`1.4.0` governed origin cutover migration-runner hook (`assertGovernedOriginCutoverAuthority`, `CutoverAuthorityVerifier`, and the `verifyCutoverAuthority` parameter of `createBoundPostgresMigrationRunner` in `@openlup/platform/migrations`) alongside the unpublished post-`1.4.0` order draft receipt, money-v2 child guard, renewal occurrence, governed draft origin marker, and tax ledger storage migrations.
- Reverted `createDestinationDocumentPrivacyContributor` obligations to the `1.4.0` set so receipts do not attest order-money snapshot or delivery-bucket redaction without the pruned `20261129160002_order_money_v2_child_guards.sql` migration.

Migration: Remove any references to `createOrderDraftReceiptsPrivacyContributor`, the `"order-draft-receipts"` contributor ID, `assertGovernedOriginCutoverAuthority`, `CutoverAuthorityVerifier`, and the fourth `verifyCutoverAuthority` argument to `createBoundPostgresMigrationRunner`; use the supported native privacy contributors in `@openlup/platform/identity` and migration runner APIs in `@openlup/platform/migrations`. Published `1.4.0` database schemas are unaffected.

- `@openlup/platform/communications` enforces a 256 KiB streaming raw-body limit in the auth send-email hook and rejects oversized payloads with HTTP `413` before signature verification.
- `@openlup/platform/http` collapses multiple leading slashes on redirect normalization so protocol-relative `Location: //` redirects cannot be emitted, and guards cookie parsing against malformed percent-encoding (`URIError`) and prototype-polluting keys (`__proto__`, `constructor`, `prototype`).
- `api/csp-report.ts` bounds its in-memory deduplication map at `2_000` entries, pruning expired windows first and evicting oldest entries on overflow.

- Fixed a billing defect in the node-postgres renewal rail. In Platform 1.3.x, a v1 renewal snapshot built before an accepted bundle edit and first claimed after it could charge the pre-edit amount. With the forward installed, version evidence that proves the snapshot stale causes a first claim to return `subscription_renewal_snapshot_stale`. On the retained v2 rail, a first claim with a mismatched snapshot fingerprint returns `subscription_renewal_snapshot_fingerprint_mismatch`. A first billing claim carrying `frozenRevision` or `templateSnapshot` must carry a usable positive integer in `templateSnapshot.version`. Unusable version evidence returns `subscription_renewal_claim_invalid_snapshot`. Bare legacy claims without build-version evidence are admitted as before. The case-free late-arrival alignment fallback assumes that no runtime path creates native v3 renewal occurrences; this release installs no such producer.

Migration:

- Before applying the forward, follow **Reconcile stale native renewals** in the database upgrade guide shipped with `@openlup/core`. Pause and drain renewal snapshot building (including builds that graduate a subscription's terms), renewal claim creation, renewal and retry dispatch, including custom senders, and template-edit acceptance. Keep builds, claims and template edits paused through forward commit and keep verified evidence intake available. Reconcile listed renewal work and late-arrival schedules. Immediately before resuming dispatch, confirm that the alignment check is empty and that any remaining renewal rows list only `provider_state_open_after_cancellation`. Custom legacy callers build and claim in one transaction that holds the subscription row lock. Re-read and rebuild on `subscription_renewal_snapshot_stale`.

- `@openlup/platform/communications/resend` enforces a default 15-second request timeout across fetch and response body reading (while honoring caller `AbortSignal`), sets `redirect: "manual"` on outbound HTTP requests, caps response bodies at 256 KiB, and redacts bearer tokens, provider keys, webhook secrets, and email addresses from sanitized provider errors.

- `@openlup/platform/lifecycle` adds `storefrontCapabilities` and `StorefrontCapability`: each capability a selling store may need, whether this version supports it, who closes it and which stores it affects.

- `@openlup/platform/storefront/testing`: before each run, `clearClientState` (from `createPageHandle`) clears the client state `PageHandle`'s table lists for each path.

Migration: state a harness sets before `runStorefrontScenario` (cookies, local or session storage, IndexedDB, WebAuthn credentials) can be cleared; set it in the arrangement. A handle without `clearClientState` ends control scenarios `not_run` (`client_state_unisolated`). No earlier control-run verdict is comparable.

- `@openlup/platform/storefront/testing`: `createPageHandle`'s `fill` commits typed text by blurring the field. Every details fill of the runner (arrangement, its repeat after a reload, an edited payload, re-typing under an adapter's `arrange`) types the text fields, settles, ticks consent, settles and ticks it once more.

- `@openlup/platform/storefront/testing`: `createPageHandle`'s `find`, `perform` and `fill` count a target attached when their bound ends as appeared, so `timeoutMs: 0` checks for an attached match instead of usually missing it; `perform` and `fill` then act within the same bound and reject with the page's timeout error when they cannot. `find` also measures `fillable` (a box, `visibility: visible`, no `display: none` or `hidden` attribute up the tree; opacity is not judged), an optional `PageHandle` member. Wherever the runner types the buyer's details, one decision applies to every field it fills or ticks. Needed fields (the e-mail, every buyer field the proof file declares, and the field a rearrange step edits) must appear within `timeoutMs`, or the run ends `not_run` with `adapter_anchor_missing`; every other field, consent included, is filled when it appears within `quietMs` and skipped when it does not, which can leave the page's own default in that field. A field that resolves is never skipped: not fillable ends `not_run` with `anchor_hidden`, and gone or refused when typed or ticked ends `not_run` with `arrange_failed` (cause `field`); a rearrange `edit` naming no buyer field the runner types ends `arrange_failed` (cause `edit`). Runs on real pages now fill every field the form has, consent included, so a verdict that was `not_run` because those fields stayed empty may change.

Migration: none. Each best-effort field a form does not have costs up to `quietMs` per fill of the details; lower `quietMs` to shorten it. A hand-built `PageHandle` may return `fillable` from `find`; without it, a field is judged by a non-empty box and `hidden`.

- `@openlup/platform/storefront/testing`: a scenario's `budget.creates` counts distinct create commands: creates under a command key no earlier create of the run sent (a status read's key never counts). A create under a key an earlier create sent is a replay. Every act step of a scenario now states `submitsCreate` (required; `true` for place-order, `false` for `continue_payment` and `retry_payment`), and a scenario object whose act step omits it, or performs twice an act that submits no create, is refused as `storefront_run_input_invalid`. The first create of a step whose act submits a create is the action's own request: under a kept key it is free, unless a distinct create follows it in the same step, which makes it a replay once the step ends. The slot closes with the step, sent or not. Besides it, each action that submits a create may send one replay, blocked or not, in the clean and the control run, counted with every replay up to the next such action (an act that sends no create, a reload or a wait opens none), and more end the run `not_run` with `request_budget_exceeded`. A replay sent after an order existed, let through and followed by no new order in its step observed the existing order: it satisfies the read matcher, and under an `omit_action` control a negated state reached after it ends `not_run` with `auto_progress_undeclared`, as after a status read. A control that blocks status reads also blocks such a replay, and only a blocked status read or a blocked replay sent after an order existed applies a `block_read` control; a control that blocked only a distinct create ends `not_run` with `control_not_applied`. A replay that was withheld, blocked, sent before any order existed or followed by a new order observes nothing; the ledger checks report an order it made. `lost_response_reload` and `lost_response_edited_payload` now allow two distinct creates, one per place-order action. A verdict that was `not_run` because a store repeated a create under its key may change.

Migration: a caller that passes its own scenario object adds `submitsCreate` to each act step: `true` when the action sends the create command, `false` when it does not.

- `@openlup/platform/storefront` is stable: its identity types and constructors, `ContinuationRecord` and its storage, transport, identifier and failure-classifier bindings, the four continuation-record functions, `recoverAmbiguousSubmit` with `AmbiguousSubmitRecovery`, and `StorageFailurePolicy` follow the stable compatibility policy; every symbol tagged `@experimental`, including `createPurchaseContinuation` and the pending-resume functions, stays outside it.

- Destination v2 now verifies checkout acquisition before returning an inherited subscription selection or accepting a fresh edit. If the operation returns `destination_evidence_unavailable` on `subscriptionId`, repeat the authorized subscription lookup and resolve the evidence with the subscription owner before retrying the edit with the verified current revision.
- If a fresh inherited edit returns `destination_busy` on `subscriptionId`, end the transaction and retry the same scoped edit with the same authenticated evidence and request key.
- Checkout registration replays the original checkout binding. If it returns `destination_order_binding_occupied`, recover the original binding through the authorized order workflow. The document privacy export reports incomplete coverage when it withholds unverified order pins.
- The renewal destination writer has no production caller.

- Native destination v2 subscription reads and rechecks return a retryable database error when they cannot immediately acquire the shared acquisition-order lock. The error carries SQLSTATE `55P03`, message `destination_busy`, detail `subscriptionId`, and hint `Retry the same scoped operation.` The PostgreSQL destination port exposes that diagnostic through the error's `cause`.

Migration:

Apply the current native migration catalogue before serving destination v2 reads. On this diagnostic, roll back any open transaction and retry the same scoped read or recheck with the original authenticated inputs.

Native bundle edits can now add derived-only subscription SKUs and apply the
accepted price to future renewal terms. In Platform 1.3.x and 1.4.0, these edits were
refused with `subscription_edit_catalog_unavailable`.

Migration: Apply the subscription-edit derived prices forward through the
selected native migration catalogue.

- `@openlup/platform/subscriptions` eliminates redundant database reads in save-offer acceptance (`admitCommand` reuses prefetched `transaction_isolation` and `payment_blocker`) and provider renewal outcome observation (`observe` and `handoff` reuse prefetched operation rows, attempt records, and failure facts).

### Sealed adapter money for native tax calculations

Install the updated native completion writer and its PostgreSQL migration before
resuming adapter-backed completions. Each fresh adapter success seals the original
verified money in the same transaction as the outcome. The service-role read
returns the seal for a verified final calculation and returns hold for historical
rows without a seal. Connected-store transfers require matching schema versions.

### Private adapter money validator

The portable PostgreSQL schema adds a private validator for adapter money. It has no adopter-visible behavior yet.

- Added native-only PostgreSQL migrations enabling `openlup_catalog_publication` execution grants on the v2 catalogue price writer (`catalog_price_setup_apply_v2`, `catalog_publication_lock_effective_base_price_v2`), additive `tax_minor` and `tax_calculation_id` columns on `commerce_orders`, `tax_transactions` and `subscription_terms_acceptances` tables with `SECURITY DEFINER` RPCs, basis-aware (`tax_inclusive` / `tax_exclusive`) order draft, derived subscription pricing, renewal preparation, and paid-fact alignment, and opened native governed checkout for active published SKUs by changing `catalog_admission_requires_quote_authority` to return `false` (native `catalog/*` checkouts and expired-order recreations previously refused with `catalog_admission_quote_authority_required` in `1.4.0` are now admitted through `catalog_admission_guard_purchase_item`).

Migration: Apply the ordered native PostgreSQL migrations (`20261129160025_catalog_price_setup_v2_execute_grant.sql`, `20261129160026_commerce_orders_tax_columns.sql`, and `20261129160027_us_commerce_e2e_m1_m2_m3_foundation.sql`). Existing `tax_inclusive` installations default `tax_minor` to `0` and require no application or configuration changes; native `catalog/*` callers should note that `catalog_admission_quote_authority_required` is no longer emitted for active published SKUs.

- `@openlup/platform/payments/stripe` `readbackPort.readPayment` returns transient `client-confirmed` handoff payloads for `purpose: "active_checkout"` on unsettled intents (`requires_payment_method` with no issuer attempt, `requires_action`, or `requires_confirmation`) without persisting client secrets, enabling replay and reload-resume recovery on card checkouts. A declined intent that takes another payment method (`requires_payment_method` with `last_payment_error` and nothing received) still reads back as `failed` and also carries the same intent's handoff, so a buyer retries the one intent rather than a second one. `purpose: "recovery"` readback is unchanged.
- `@openlup/platform/subscriptions/contracts` adds optional `@experimental` `RenewalTaxPostingSnapshot` on `RenewalDynamicTaxQuote` and `RenewalPricingSnapshot` so tax commit and full-refund reversal reconstruct durably from persisted order metadata across separate processes and restarts.
- `@openlup/platform/commerce/server/native-checkout` exports `@experimental` `ExclusiveTaxBreakdown`, `ExclusiveQuoteLine`, `ExclusiveCommerceQuote`, `CreateExclusiveQuoteResponse`, `NativeCheckoutQuoteSnapshot`, `NativeCheckoutExclusiveDraftRequest`, and `NativeCheckoutExclusiveDraftResponse` with an additive `createExclusiveOrderDraft` method so tax-exclusive (`taxIncluded: false`) quotes typecheck without casts while keeping existing stable `NativeCheckoutDraftRequest`, `NativeCheckoutDraftResponse`, and `createOrderDraft` signatures unchanged.
