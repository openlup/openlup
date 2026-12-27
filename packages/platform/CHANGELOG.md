# Changelog

Notable changes to this public-source workspace package are recorded here.
“Unreleased” means no npm version carries the change yet; immutable OpenLup
source previews may already ship some changes, and their release notes say
which. Stable APIs follow SemVer from 1.0.0; experimental symbols and test-support
subpaths retain their declared limits. This file keeps the current release and the two previous ones;
earlier releases are recorded verbatim in `packages/platform/CHANGELOG-HISTORY.md`
in the source repository.

## [Unreleased]

## [1.22.0]

- Publishable on the npm `latest` dist-tag as `1.22.0`, from tag
  `openlup-platform-v1.22.0`.

- Added `runCarrierTrackingSweep`, `buildCarrierTrackingDeliveredIdempotencyKey`, `parseTimezoneExplicitIsoTimestamp`, and sweep defaults/contracts to `@openlup/platform/shipping` (`packages/platform/src/shipping/carrierTrackingSweep.ts`) to poll undelivered parcels via `CarrierTrackingPort` in bounded oldest/stalest-first batches with deterministic arrival idempotency keys and strict refusal of non-delivered statuses or missing/invalid `deliveredAtIso` timestamps.

- Delegate customer billing profile tax identifier normalization and validation strictly to the configured `BillingProfileTaxPolicy`, and coerce client-supplied verification assertions to `manual_unverified`.
- Derive deterministic short `correctionOid` values (`<= 40` characters) in `runInvoiceCorrectionJob` and honor `resolveReadbackId` / `providerSessionId` in `readInvoicePaymentEvidence`.

Classify payment-method tombstone refusal and adapter failure codes (`payment_method_ref_tombstone_invalid_input`, `method_ref_tombstone_failed`) in `@openlup/platform/payments` webhook failure reporting.

Harden payment webhook ingress and `@openlup/platform/payments/tpay` verification/reconciliation:

- Add optional `expectedMerchantId` and `securityCode` (`md5sum` verification) on `@openlup/platform/payments/tpay` webhook verification and adapter configuration, keeping omitted defaults unchanged.
- Add opt-in `requireExplicitZeroPaidOnFailure` on `@openlup/platform/payments/tpay` reconciliation to quarantine failed readbacks missing zero received-funds proof, keeping omitted 1.x defaults unchanged.
- Preserve optional `responseBody` and `contentType` on `PaymentIngressResult` and verified evidence so plain-text provider acknowledgements (such as `"TRUE"`) pass through `createVerifiedPaymentIngress` without breaking JSON callers.
- Export `errorText` from `@openlup/platform/payments` to extract readable text from plain PostgREST error objects (`code`, `message`, `details`, `hint`) and emit non-blocking `provider_payment_refund_manual_review_required` diagnostics when `payment.refunded` lacks automatic reversal evidence.

Migration: `PaymentIngressPort.receive` now returns `Promise<PaymentIngressResult>` (with optional `responseBody?: string; contentType?: string;` alongside `status` and `data`), and `createTpayPaymentReconciliationProvider` / `normalizeTpayTransaction` accept an optional second `TpayPaymentReconciliationProviderOptions` argument (`{ requireExplicitZeroPaidOnFailure?: boolean }`). Existing callers reading `status`/`data` or omitting the second argument require no changes; pass `{ requireExplicitZeroPaidOnFailure: true }` to opt into strict zero-paid failure readback checks.

Support optional `CRON_SECRET_PREVIOUS` secret rotation alongside `CRON_SECRET` across scheduler auth helpers and guards using constant-time comparison, reject non-ASCII and invalid opaque SKU path segments fail-closed in `@openlup/platform/fulfillment/omnipack` `listStockedSkus()`, record per-SKU stage and HTTP status diagnostics in `runFulfillmentProductSyncWorker`, isolate non-handover `state_conflict` errors in `verifyAndNormalizeFulfillmentObservation`, and safely percent-decode paths before sensitive-route checks in `createAnalyticsRoutePolicy`.

Migration: Existing two-argument `cronSecretMatches(presented, expected)` calls and `{ CRON_SECRET }` environments remain source- and runtime-compatible; `cronSecretMatches(presented, expected, previous?)` adds an optional third rotation parameter and `authorizeCron`, `verifyCronAuth`, `createVercelScheduler`, `createDeclarativeHttpScheduler`, `createNodeScheduler`, and `createScheduledJobHttpEntry` accept optional `CRON_SECRET_PREVIOUS?: string` alongside `CRON_SECRET?: string` (before: `cronSecretMatches(token, env.CRON_SECRET)` / `{ CRON_SECRET }`; after: `cronSecretMatches(token, env.CRON_SECRET, env.CRON_SECRET_PREVIOUS)` / `{ CRON_SECRET, CRON_SECRET_PREVIOUS }`). `ProductSyncResult` also adds optional `errors?: ProductSyncFailureDiagnostic[]` with no breaking change to existing callers.

Harden `@openlup/platform` customer-read governance, operator removal, PostgREST filter escaping, email rendering, magic-link return paths, and quote limits:

- Fail closed in `createPostgresCustomerSupportJourneyPort` when machine-actor read auditing fails, and mask `email`, `phone`, `displayName`, and journey `addresses` when `isMachineActor` is true.
- Require `isMachineActor === false` in `runRemoveAdminUserUseCase` and `createRemoveAdminUserGateway.findAdminUser` (`RemoveAdminUserGateway.findAdminUser` now includes `isMachineActor: boolean`).
- Double-quote and escape search terms passed to `.or()` in `createSupabaseRiskAdminPort`.
- Strip ASCII and Unicode control characters from email subjects in `renderEmail`, and export `escapeEmailMarkdown` from `@openlup/platform/communications/contracts`.
- Reject nested `returnTo` query parameters in `normalizeMagicLinkReturnPath`.
- Cap total quote units at `500` and reject duplicate SKUs (after trim/case normalization) in `createCommerceQuoteSchemas`.

## [1.21.0]

- Publishable on the npm `latest` dist-tag as `1.21.0`, from tag
  `openlup-platform-v1.21.0`.

### Require explicit opt-in for card-adapter absence search and track renewal progress gaps

- Require explicit `allowEventuallyConsistentAbsenceSearch: true` opt-in on `@openlup/platform/payments/stripe` reconciliation provider construction before exposing `findPaymentByLocalIntent`, keeping stranded prepared attempts in operator review by default instead of relying on eventually consistent PaymentIntent search results.
- Surface overdue stalled renewals without progressed attempts via `collectRenewalProgressGaps` and the flag-independent `renewal_progress_gaps` observability alert.

Migration: Calls passing `searchPaymentIntentsByMetadata` to `@openlup/platform/payments/stripe` previously exposed `findPaymentByLocalIntent` automatically. Keep the omitted default unless you explicitly want search-based absence reopening by passing `{ allowEventuallyConsistentAbsenceSearch: true }` as the second argument.

### Harden subscription pause, auto-resume, renewal fairness, and retry escalation boundaries

- **Portable PostgreSQL & adapters:** Eliminate head-of-line `LIMIT` starvation in pause reminder dispatch and `subscription_auto_resume_due` (`blockReasons`/`skippedRows` reporting), apply two-lane fairness to due renewals, surface `hasScheduledCycle` in `accountReadModels` / `AccountSubscription`, and surface timed-out prepared retry escalations in read-path retry decisions and `createPostgresSubscriptionAutoResume` (`db/platform/migrations/20261226120001_portable_renewal_pause_fairness_and_escalation.sql`).
- **Managed PostgreSQL & renewal orchestration:** Harden pause reminder/auto-resume fairness and payment-method checks, two-lane due renewal ordering with `retry_attempt` and operator-cleared absence re-admission, cycle-wide moved-money and recovery-authority guards in `commerce_payment_control_prepare_provider_attempt`, orphaned failed cycle repair (`subscription_repair_orphaned_failed_cycles`), drift-immune cycle snapshot replay (`subscription_read_cycle_snapshots`), and unified renewal `createIntent` metadata across preflight blocks and off-session charges (`supabase/migrations/20261226120002_managed_renewal_pause_dunning_hardening.sql`).
- **Account UI & starter verification:** Guard Account v2 schedule display on `hasScheduledCycle` with dated pause resume projection (`pauseResumePreview`), surface operator retry escalations, and verify owned `package.json` `@openlup/*` pins in `assertCompleteStarter`.

## [1.20.0]

- Publishable on the npm `latest` dist-tag as `1.20.0`, from tag
  `openlup-platform-v1.20.0`.

### Stop delivery contact changes on cancelled orders

- Native OMS refuses a new delivery contact correction after order cancellation. Refresh the order when a correction reports `order_cancelled`. Authorized exact replay still returns an earlier accepted receipt.

Migration: Apply the updated platform migration catalogue before using the updated order and fulfillment readers. Existing contacts and receipts remain in place.

### Finish activation when reconciliation settles a test card first

- A scoped test checkout can attach the original card when its signed success arrives after reconciliation. The original settlement stays in place. A payment read alone cannot supply a reusable card.

Migration: Apply the updated platform migration catalogue. Inspect pending paid orders with `activation-gaps`. Retry activation on the original order only after verified card evidence arrives. The migration does not replay orders or charge customers.

### Reserve managed automatic promotion capacity before payment

- Reserve active automatic promotion capacity (`public.commerce_promotion_claims`) atomically during managed checkout order-draft creation, include reserved capacity and canonical customer email aliases in `public.commerce_promotion_redemption_counts`, release unconsumed holds on cancellation/expiry/failure, and classify automatic promotion capacity errors cleanly in `createCommerceOrderDraftRpcPort`.

### Read an order after a delivery contact correction

- Native `control_plane_v1` detail keeps showing the order and its supported operations after a contact correction. Use the authorized rich order detail for the address correction audit.

### Process verified reversals after a reconciled initial card payment

- Scoped test checkouts can apply signed cumulative refunds and full disputes when reconciliation settled the initial payment before the signed capture arrived. A read alone cannot establish the charge. Direct retries of partial disputes on these initial payments now stay in review in either arrival order.

Migration: Apply the updated platform migration catalogue. Review previously refused events against the original payment before redelivery. The migration does not replay events or issue refunds.
