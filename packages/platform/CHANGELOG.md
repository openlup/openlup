# Changelog

Notable changes to this public-source workspace package are recorded here.
“Unreleased” means no npm version carries the change yet; immutable OpenLup
source previews may already ship some changes, and their release notes say
which. Stable APIs follow SemVer from 1.0.0; experimental symbols and test-support
subpaths retain their declared limits. This file keeps the current release and the two previous ones;
earlier releases are recorded verbatim in `packages/platform/CHANGELOG-HISTORY.md`
in the source repository.

## [Unreleased]

## [1.11.0]

- Publishable on the npm `latest` dist-tag as `1.11.0`, from tag
  `openlup-platform-v1.11.0`.

### Account timeline states, storefront anchors and decimal offer formatting

- Added canonical account `action` and `state` members to `storefrontAnchor` and registered `account.renewal_upcoming`, `account.renewal_refused`, `account.repaired`, and `account.delivery_late` fixture states in `@openlup/platform/storefront/testing`.
- Extended `createFixtureBindings().readAccount(...)` to cover all `account.*` fixture states.
- Added `@experimental` `formatDecimalAmount(amount)` to `@openlup/platform/storefront`, added `SubscriptionLifecycleStatus` and `SubscriptionActionName` open union types plus `subscriptionFactsSchema.safeParse`, and changed `createQuoteSession().getSnapshot()` from applying expiry in place to returning a pure projection: for an expired quote it returns the expired view without evicting the cached quote, clearing the reviewed fingerprint or changing the session's state, while `checkExpiry()` (and the accept and submit paths that call it) still applies expiry.

Migration: All additions and open unions are backward-compatible. Consumers switching exhaustively over `storefrontAnchor.action` / `storefrontAnchor.state` should cover the added account members, and callers replacing explicit `string` annotations on `SubscriptionFacts.status` or `evaluateSubscriptionActionAvailability` may widen from `string` to `SubscriptionLifecycleStatus` / `SubscriptionActionName` (`"..." | (string & {})`). Before: `readonly status: string` and `action: string`; after: `readonly status: SubscriptionLifecycleStatus` and `action: SubscriptionActionName`. `getSnapshot()` on `createQuoteSession` is experimental; callers that relied on it to expire the session (the 1.10.0 behaviour) should call `checkExpiry()` explicitly.

### Hosted renewal refuses a stale due selection

- Refuse a stale hosted renewal selection before any write. `HostedRenewalDue`
  gains the optional `retryAttempt`: the retry generation the due reader
  selected (`0` for a term's first attempt, `N` for a selection whose rung-`N`
  retry is due). When it is present, `executeRenewalCycle` and
  `recordRenewalPreflightBlock` compare it with the cycle snapshot's
  `retryAttempt` right after `buildCycleSnapshots` and, on any mismatch, return
  `skipped` with the new exported reason `RENEWAL_SELECTION_STALE_REASON`
  (`renewal_selection_stale`) before creating an order, reserving stock,
  creating an intent, preparing an attempt or recording a failure. This
  closes a window in which a provider decline applied between due selection and
  the snapshot read advanced the generation and let the mechanism prepare the
  next dunning rung before its `next_retry_at`. The result carries the current
  `retryAttempt` and no cycle, order or intent ids; the next due selection reads
  the cycle at its current generation.

Migration: None required; the field is optional and additive, so a due reader
that omits it keeps the previous behavior without the guard. A hosted due reader
that selects `retry_scheduled` cycles should set `retryAttempt` to the cycle's
`retry_attempt` from the same read that selected the row (omit the field rather
than passing `null`, which always refuses), and treat
`renewal_selection_stale` as an expected non-error skip (no failure record, no
quarantine). No SQL migration.

### Settings catalogue and settings MCP teardown

- Refresh the stale `cap` reasons of `shipping.addressRegions`,
  `subscriptions.customPauseDurations` and `pricing.salesChannels`, add
  `market.minimumProductPayableMinor` (`COMMERCE_MIN_PRODUCT_PAYABLE_MINOR`) to
  the packaged settings catalogue, add a built-in connected `show` reader and
  validator for `subscriber_winback_policy`, and harden `openlup settings mcp`
  subprocess teardown so detached `settings-mcp-tool` process groups are
  reaped on `SIGINT`, `SIGTERM`, EOF or stdout overflow.

Migration: None required. The catalogue entry documents a setting that already
existed (`COMMERCE_MIN_PRODUCT_PAYABLE_MINOR` and its `public.commerce_settings`
mirror); no setting's meaning or default changes. No SQL migration.

### Internal refactors

- Internal refactors share the PostgreSQL transaction lifecycle and break internal
  import cycles between subscription entry modules. They change no export: the API snapshots differ
  only by the additions listed in the upgrade page.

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
