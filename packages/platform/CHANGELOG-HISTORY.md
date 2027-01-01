# Changelog history

Status: historical record, 2026-11-11.

Releases moved verbatim out of the packed `CHANGELOG.md`, which keeps the current release and the two previous ones.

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

## [1.24.0]

- Publishable on the npm `latest` dist-tag as `1.24.0`, from tag
  `openlup-platform-v1.24.0`.

- Configure custom validation messages through `BillingProfileTaxPolicy.errorCodes`.
  Set `rejectClientVerification` to reject client verification fields before
  writes. Existing callers retain the default sanitization behavior.

Make `StoreBrief.offer`, `StoreBriefProduct.oneTime`, and `StoreBriefProduct.permittedPurchaseModes` optional in `@openlup/platform/lifecycle` so `owned/brief.ts` files written on `1.23.0` continue to typecheck cleanly across upgrades while `checkStoreBrief()` still emits all three normalized fields at runtime. Also guard `openlup settings apply` pre-connection when an older starter `owned/settings-host.ts` omits `policyAuthority`, checking sibling `owned/store.config.ts` and defaulting to `"repo"` without changing independent non-starter hosts.

Migration: no action required for existing `1.23.0` stores or independent hosts. Consumers that read `brief.offer`, `product.oneTime`, or `product.permittedPurchaseModes` from a typed `StoreBrief` value outside `checkStoreBrief()` should guard optional access (for example `brief.offer?.leadingMode` and `product.oneTime ?? true`).

- Reconcile `checkStoreBrief` commercial profile validation so an explicit `offer.leadingMode: "one_time"` is refused with `brief_offer_invalid` at `/offer/leadingMode` whenever any product disables `oneTime` (`oneTime: false` in JSON or `one_time: false` in CSV), and derive `subscription_first` (`leadingMode: "subscription"`) when `offer.leadingMode` is omitted and at least one product is subscription-only.

- Extend `openlup.brief/v1` with commercial profiles (`one_time_only`, `one_time_with_subscriptions`, `subscription_first`), per-SKU `oneTime` eligibility (JSON and CSV `one_time`), optional `offer.leadingMode`, optional `returns` (`days` and `reasons`), explicit `us_exclusive_test_table` tax mode paired with `providers.tax: "local-test-table"`, optional intended initial `operator.email`, and `openlup brief schema`, `openlup brief check`, and `openlup create --brief` CLI commands.

  Migration: `StoreBrief["tax"]["mode"]` now accepts `"us_exclusive_test_table"` in addition to `"not_calculated_test_only"`, and normalized briefs now include `offer` (`profile`, `leadingMode`, `permittedPurchaseModes`) and per-product `oneTime` / `permittedPurchaseModes`. Narrow `brief.tax.mode` if your code previously assumed only `"not_calculated_test_only"`:

  Before:
  ```ts
  const mode: "not_calculated_test_only" = brief.tax.mode;
  ```

  After:
  ```ts
  const mode: "not_calculated_test_only" | "us_exclusive_test_table" = brief.tax.mode;
  ```

- Add optional `readbackPort.closeDeclinedRenewal` for one failed test card payment in USD. The adapter in `@openlup/platform/payments/stripe` checks the saved method and failed charge before cancellation and confirms zero collected afterward.

Migration: Existing clients need no change. To use the optional operation, supply verified `renewal` facts on the recovery read and recheck permission in `stillAuthorized`. Missing facts leave the payment for reconciliation. This does not enable automatic collection.

- The email adapter accepts custom message headers, including `List-Unsubscribe` and `List-Unsubscribe-Post`. Invalid or reserved headers fail before sending. Set `includeBlockedReason` to expose the validated block code on the outcome. A policy drop remains a terminal skip.
- Webhooks accept a per-request `createPort` instead of a fixed port. Optional `recordAttempt` records ignored signed events without opening a send port. Audit failures leave the acknowledgement unchanged.

- `@openlup/platform/fulfillment` adds `redactSkuRefs: true` to
  `runFulfillmentProductSyncWorker`. Enable it before logging push or pull
  results to set each failure's `skuRef` and `code` to `null` and its `reason`
  to `product_sync_operation_failed`. This prevents provider fields from
  echoing a SKU. The default keeps existing diagnostics. Use an opaque
  `syncRunId` since the worker returns that caller-supplied value unchanged.

- Pass `requireReadbackId` to `readInvoicePaymentEvidence` to require a payment ID or an explicit provider binding. Use `verifyReference` to compare the expected claim with the returned identifier or title. A failed comparison returns unknown without monetary evidence.
- Map the final ordered history with a second argument to `resolveInvoiceDocumentHistory`. Observe typed PDF validation errors through `onPdfError` on `runInvoiceDeliveryJob`. Delivery retries and finalization are unchanged.

- Apply managed migration `20261227140012_managed_renewal_predecessor.sql`
  to keep a competing preflight refusal from closing an automatic renewal
  charge. Diagnostics recognize `payment_control_preflight_attempt_changed`
  when the failure belongs to a different attempt. Reconcile the active
  attempt before retrying.

- Add opt-in `reconcileTpayMandateDecline` with durable cancellation receipts and a single deadline. A confirmed terminal zero capture carries no automatic retry advice.

  Migration: The HTTP factory adds optional `cancelTransaction(transactionId, signal?, beforeDispatch?)`. Existing clients and readbacks keep their behavior. A client without cancellation support leaves the attempt open.

  Use `reconcileTpayMandateDecline` with a durable receipt store for unattended renewals.
  Existing `getTransaction` calls keep their single argument. A read may outlast the
  decision budget but a late result cannot start cancellation. Custom clients must
  run the supplied guard synchronously just before sending and propagate any
  exception without sending or retrying.

- Opt into `multiParcel` on `runCarrierTrackingSweep` with the complete `trackingNumbers` for one carrier. Map each returned number to a distinct replacement in `replacements`. Include timestamped return evidence. The sweep records one arrival at the latest delivery only when every active parcel arrived. Never wire this callback to operator replacement confirmation.
- Use `buildIdempotencyKey` to retain existing delivery keys. With a stable listing order, pass `offset` and persist `nextOffset`. Optional `budgetMs` bounds reads and stops new work. Started writes still finish. Set `maxConsecutiveErrors` to stop on repeated lookup errors. `onSilent` reports unknown tracking with no checkpoints for check-in only.

Add optional `policyAuthority?: "repo" | "database"` to `SettingsAppBindings` (`@openlup/platform/operations/server`) so `openlup settings apply` refuses live database writes before connecting when an application declares repository policy authority (`policyAuthority: "repo"`).

Extend `AppVerificationReport` and `openlup verify --json` with a truthful readiness JSON contract (`formatVersion`, `mode`, `target`, `status`, `notForLive`, `profileExclusions`, `items`, `proof`, and `nextAction`), distinguishing supported, bound, and witnessed proof states (`true`, `false`, and `null`), blocking `satisfied` on unbound requested providers, disabled required renewals, absent or unanswered workers, empty stock, or missing/stale/mismatched proof, and emitting single-document JSON output with deterministic exit codes (`0` satisfied, `1` unsatisfied, `2` unknown).

Migration: all new fields on `AppVerificationReport` and `AppVerificationFinding` are additive. Stores previously reporting `ready` while naming unbound providers, disabled renewals, unanswered workers, or missing/stale/mismatched proof will now report `unsatisfied` or `unknown` until repaired.

- Keep an open payer session from authorizing a second charge on the same renewal cycle. Exclude failed payer sessions from automatic retry decisions. Apply native PostgreSQL migration `20261227140011_renewal_attempt_isolation.sql`. Reconcile the open session before retrying. Use the separate payment method setup flow for customer repairs. Existing retry dates and active subscriptions stay in place.

- Add optional server callbacks for a verified US test sale to the native retry job and payment rail. A prepared retry cannot be sent again through the job.

Migration: Leave `saleRetry` and `saleRetryLease` unset for existing installations. The new declaration members are optional. The experimental hooks require matching sale and dispatch migrations, a scoped test card adapter and independent payment and tax evidence. Missing evidence keeps the default manual route.

A trusted worker can recover the address-free request and final tax evidence for comparison after restart. Run the native migrations before using the optional reader. Existing stores keep manual handling.

The native migrations can now fence a replacement tax calculation for one enrolled US test renewal. Existing orders stay manual. Upgrade every reader and writer before opting in. The database changes alone send no payments.

- Add experimental `verifyRenewalTaxProbe` to `@openlup/platform/tax/stripe` for checking a US test renewal against an independently attested tax interval. The check cannot schedule or charge a payment.

Migration: Keep existing calls to `compareTaxRecalculationProbe` unchanged. The declaration reports now include the internal comparison result shared by both checks. To check a separately attested renewal window, import `verifyRenewalTaxProbe` from `@openlup/platform/tax/stripe`. No database or configuration changes are required.

- Pass `allowHistoricalCadence` to `createClassicPackageRepricer` to opt into
  standalone quotes that retain an above-limit stored cadence on an unchanged
  nominal plan. The default limit and PostgreSQL editor stay unchanged.

- Check full and partial return approvals against the same order balance. Apply native `20261227140005_return_approval.sql` or managed `20261227140006_managed_return_approval.sql`. Managed human administrator checks require an explicit admin role.

- Set `acceptUncollectedInvalidRequest: true` on `createStripePaymentAdapter`
  or the standalone verifier and reconciliation provider to record a
  signed `payment_intent.payment_failed` or matching readback with
  `invalid_request_error` as failed without issuer retry advice. The intent
  must require a payment method, report zero received and explicitly have no
  attached method. Accept an absent code, `payment_intent_authentication_failure`,
  `payment_method_provider_timeout` or `processing_error`. Conflicting charge,
  network decline, advice or action evidence prevents this decision.
  If your client uses `mapStripeIntent`, also pass the option to
  `mapStripeIntent(intent, false, "readback", { acceptUncollectedInvalidRequest: true })`
  so it verifies the original response before reducing provider fields.
  Omit the option for existing behavior. This decision does not cancel the intent.

- Keep accounting assigned to uncertain document deliveries and active retries until every fault clears. Apply native `20261227140013_support_document_delivery.sql` before updating the starter. Check the original transport evidence before taking action. Never send the document again on an unknown result.

- The bank payment adapter rejects repeated transaction and verification fields in form notifications. The normalizer raises a dedicated ambiguity error and the verifier keeps the existing `malformed` refusal class.
- For staging with production signing certificates, use `mode: "test"`, your production certificate trust configuration and `requireVerifiedTestMode: true`. Only notifications with an explicit signed `test_mode=1` qualify. Keep staging receipts separate from live receipts.
- Set `resolveRefundTruth` on the standalone verifier or adapter notification configuration to return a verified reversal, cumulative snapshot or event delta. Bind the provider reference and original money to an authoritative operation. Supply a stable, distinct operation ID per observation. The operation ID becomes part of the event key. Reconcile existing receipts before switching. Return null on ambiguity. Without a resolver the previous full reversal mapping and keys remain.

### Starter application (examples/neutral-store)

Migration: Before upgrading the starter, check `legal.returnsDays` in your store configuration. The server and worker now require a whole number from 0 to 365 inclusive. If your policy requires a longer window, keep your current starter until it can represent that policy.

Report `state: "skipped"`, `reason: "not_configured"`, and exit `0` with `OPENLUP_JOBS_NOT_MOUNTED` from `openlup jobs doctor --app <module> --json` when `createJobsInput()` throws `starter_store_jobs_not_mounted` on an extracted store with no `storeJobs` mount.

Refuse incompatible `openlupPlatformRange` manifests in `openlup recipe add` with exit `1` and `OPENLUP_E_RECIPE_PLATFORM_RANGE` before reading remaining recipe files or mutating the destination directory, matching `openlup recipe plan` and `openlup recipe verify`.

## [1.23.0]

- Publishable on the npm `latest` dist-tag as `1.23.0`, from tag
  `openlup-platform-v1.23.0`.

- Add an optional PostgreSQL capture review (`createPostgresCaptureReview`, `db/platform/migrations/20261227140004_capture_review.sql`) for cancelled or expired orders. Apply the full migration catalogue before enabling proposals and human confirmation of a verified external refund.

Order portable payment method registrations and lifecycle updates by provider event timestamp, record detach tombstones when revocations outrun registration, enforce CAS anti-revival guards in `payment_method_ref_upsert`, emit and scan immediate `subscription.payment_method.revoked` at-risk notices outside the day window while deduplicating across scans, and expose `"add_payment_method"` CTA on missing subscription payment methods across `@openlup/platform/account-support` and customer read models.

- Bound partial return approvals and add opt-in server ports for audited amount corrections (`ReturnAmountCorrectionPort`, `createPostgresReturnAmountCorrectionPort`, `createSupabaseReturnAmountCorrectionPort`, `createAdminReturnCorrectAmountHandler`). Apply the matching native (`db/platform/migrations/20261227140003_return_amounts.sql`) or managed (`supabase/migrations/20261227140002_managed_return_amounts.sql`) migration before enabling corrections.
- Require `row.attemptRef === reference` in `createPostgresProviderRenewalPaymentRecorder` before returning `{ kind: "recorded", result: "failed", replayed: true }` on refused-renewal failure readbacks, refusing mismatched or missing references instead of replaying unrelated failures.

Migration: Apply `db/platform/migrations/20261227140001_payment_method_lifecycle_ordering_and_tombstones.sql`, `db/platform/migrations/20261227140003_return_amounts.sql`, and `db/platform/migrations/20261227140004_capture_review.sql` on native PostgreSQL (and `supabase/migrations/20261227140002_managed_return_amounts.sql` on managed PostgreSQL). Callers handling `applyPostgresPaymentMethodLifecycleEvent` on absent `method_revoked` / `method_expired` / `method_suspended` events now receive `{ outcome: "tombstoned", reason: "method_ref_absent" }` and record a tombstone row instead of no-op skipping. Consumers of `AccountActionRequired["cta"]` may now receive `"add_payment_method"` for `payment_method_missing`.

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

## [1.19.0]

- Publishable on the npm `latest` dist-tag as `1.19.0`, from tag
  `openlup-platform-v1.19.0`.

### Verify release manifest, npm integrity, and pinned starter digests in `openlup create`

- Verify `manifest.json` (`schemaVersion: 2`, exact `@openlup/{core,outbox,platform}` release entries, and SHA-512 integrities), `package-lock.json` root and package pins, live npm registry package metadata, pinned `openlupStarterSnapshots` availability, and streaming tar entry paths and types before extracting archives to disk.
- Verify extracted starter files and helper scripts (`extractor` digest), `AGENTS.template.md` rules (`rules` digest), and when present in historical or current release archives, `release-inputs/.../snapshot.json` (`snapshot` digest) before invoking `extract.mjs`.

### Harden newsletter webhook permission processing and event-time ordering

- Process newsletter provider webhook events atomically inside `communication_process_newsletter_webhook_event` so failed or incomplete deliveries do not stall behind idempotent receipt replay.
- Enforce event-time chronology (`occurredAt` bounded to `now()`), equal-timestamp suppression precedence, advisory locking on permission updates, non-revivability of existing suppressions from provider subscribe webhooks, and outbox pre-dispatch checks (`communication_can_dispatch_marketing_sync`).
- Support separate `grantPurposes` and `withdrawPurposes` marketing purpose lists and forward `occurredAt` in `processNewsletterWebhookEvent` and `createSupabaseNewsletterWebhookPort` without breaking existing `NewsletterWebhookPort` implementations.

### Raise minimum Node.js runtime to >=24.22.1 (security-hardening)

- Raise the minimum supported Node.js runtime in `@openlup/platform` `engines.node` to `>=24.22.1` under `SECURITY.md`'s `security-hardening` exception.

Migration: Previously `@openlup/platform` declared `engines.node: ">=24"` (admitting Node `24.0.0` through `24.22.0`). This release narrows `engines.node` to `>=24.22.1` under `SECURITY.md` (`security-hardening`). Before installing or upgrading to this release, upgrade local, CI, and production Node.js runtimes to `>=24.22.1` (`24.24.0` recommended).

### Check purchase stock before settling a late capture

- Native PostgreSQL retains a verified capture for manual review when the purchase no longer has stock coverage. An elapsed hold awaiting cleanup can still settle when every line fits.

Migration: Apply the native migration catalogue before accepting payment results. Previously an elapsed hold could commit after another buyer reserved the stock, or a payment could settle after cleanup removed the hold. Use READ COMMITTED for purchase settlement. Direct settlement refuses an uncovered purchase with `commerce_settlement_purchase_stock_review`. Check `captureReviewRequired` on provider attempts and reconcile the original payment before any new charge or shipment. Review previously paid orders against their reservations separately. This migration does not rewrite them.

### Check renewal timing after an exchange

- A replacement can arrive after the original parcel already aligned a subscription. Automatic alignment now records a separate decision and ignores superseded parcels when calculating the latest arrival. The fulfillment read distinguishes an outstanding exchange from the earlier delivery.

Migration: Apply the native migration catalogue and update the fulfillment reader together. Existing modes remain unchanged. Review earlier exchanges against their recorded delivery and next renewal date. The migration does not recalculate past deliveries.

## [1.18.0]

- Publishable on the npm `latest` dist-tag as `1.18.0`, from tag
  `openlup-platform-v1.18.0`.

A valid report of the experimental `checkStoreBrief` has `images`: the SHA-256
digest, size and format of each image file, once by its path in the brief. Compare
the digest before you use a file, because it can change after the check.

The adapter in `@openlup/platform/payments/stripe` now reads a payment before it cancels it and reads it again afterwards. `close` answers `failed` only for a payment that is cancelled with nothing collected. A payment that is already cancelled is not cancelled again, a lost reply to the cancellation is resolved by the second read, and a cancelled payment with a collected amount stays `unknown`. A client that returns no `amount_received` for a cancelled payment therefore gets `unknown`.

A `payment_intent.canceled` event no longer carries the refusal of an older decline of the same payment. Before, a cancellation could change the recorded reason of a declined renewal and stop its retry.

`createPostgresProviderPaymentRail` saves the account and the mode of the adapter with each payment attempt, as `providerAccount` in the request payload, if the adapter has an `accountScope`. A host can compare them before it cancels an earlier payment.

The first signed success of a renewal payment without a saved reference now also closes a retry, also when it names an earlier payment of the renewal. If the event arrives before the reply to the same payment, the payment stays booked once, and the run of a retry reports no failure. If the reply names another payment, the run refuses it and records `subscription.renewal_payment_review` for the subscription. `createPostgresProviderRenewalSettle` then asks the provider about that payment, and returns it when it is proven to be a second one.

`npx @openlup/platform create my-store` creates a working store from the starter
of the release you run: it downloads the released inputs, extracts them, installs
the packages and prints how to start the store. It ends with the panel addresses
and, when the created release has them, the commands that create the first
operator and show a sign-in code. When the created release can start from a
brief, the output names that start before the example store. With `--json`,
`recommendedStart` is the command to run first, and `start` stays the start of
the example store. Each created store has its own Docker Compose project name in
`.env`, and the printed start commands use it, so stores on one computer share no
containers or data. Unset a `COMPOSE_PROJECT_NAME` that the shell exports before
you run other commands. `composeProject` in the JSON report has the name. `--release X.Y.Z` selects another release. If a release has no starter inputs yet, the command names the newest
earlier release that has them. The package READMEs and agent guides now begin
with this command.

`createPostgresLifecycleMessages` accepts an optional `reportDeclinedRenewals`, together with `reconcileChanges`. The customer then gets one `subscription.renewal_declined` notice about a declined renewal with tax added on top, which is never tried again and had no notice before. The payload names the renewal, its total and whether the refusal is `temporary`. A decline that is older than 72 hours, or that no longer stands, sends nothing. Enable the option only when your `bind` renders this kind. Without it nothing changes.

`createPostgresLifecycleMessages` accepts an optional `requireEnrollmentTerms`,
together with `reconcileChanges`. The confirmation of a new subscription then
waits for the renewal terms without using an attempt or a place in the batch, and
`run()` reports `waitingForTerms`. The payload gains `enrollmentCharge`, the next
charge from the estimate that serves the reminder, or `null`. The reminder's
charge gains `regularCadenceDays` beside `regularAmountMinor`. Without the option
nothing else changes. The e-mail status reader now removes the API key from a
provider's error text.

`openlup verify` reports incomplete package inventory as
`OPENLUP_E_APP_UNKNOWN` (exit 2) alongside any observed conflicts.
Pass a read-only host module with `--app` to verify the complete loader
inventory and resolve any remaining conflicts.

A renewal whose payment was taken, but whose run ended before the provider's reference was saved, now closes by itself. The first signed success that names the payment intent saves the reference and applies the result in one transaction. Before, the store answered 200 and lost the event. The provider, the account, the amount and the currency must match, and the open charge must have no saved reference. If the purchase fixed a provider account, the adapter must report that account for the event. Every other event keeps its earlier result. No path charges again.

- An event that an earlier release accepted without effect, or a refusal of a payment without a saved reference, has no effect of its own. `createPostgresProviderRenewalSettle` asks the provider about the payment that it names.
- If a fault stops the transaction, nothing is saved, the store answers 503, and the provider sends the event again.
- Pass `accountScope` of your adapter in the binding's `paymentRail.adapter`. Without it, an event that names an account saves no lost reference.

No migration is needed. The new members are optional. A payment rail that you wrote yourself keeps its earlier behaviour until its `controlFor(executor)` also returns `ingestPaymentEvent`.

- Let an operator refund a paid test order in full or by item. Add
  `previewOrderRefund` and `refundSimulatedOrder`, and `settle`, `recheck` and
  the `confirmed` amount to `createPostgresOrderRefunds`. The reference
  card adapter creates refunds when its client has `createRefund` and
  `listRefunds`. A payment adapter can add `findRefund` to resolve a lost reply. Recent orders
  with a refund that the store made itself no longer block price changes.

Migration: Apply `20261219231826_operator_order_refunds.sql` before the host
uses the new calls. Existing adapters and refund commands keep working. A
refund request for a gross order without a purchase selection is now accepted
instead of refused with `payment_refund_unsupported_order`.

An operator can now send a payment link for a declined renewal to a buyer who
never signed in. Before, `customer_support_issue_recovery` refused every client
with the stage `lead`. It now accepts such a client only for the client's own
open case, active subscription and unpaid renewal order.

Migration: Apply `20261219231831_operator_recovery_link_lead.sql`. It replaces one
function and changes no stored row.

Price reads now compare price windows in microseconds, as PostgreSQL stores
them. Before, a price that starts less than a millisecond after the quote's
time could already apply, and the price it replaces could already be over.

`createPostgresCommerceQuoteCatalogReadPort` takes an optional `skuCodes`: 1 to 100 unique codes. The port then reads and verifies only these active SKUs instead of the whole catalogue, and a fault in another product does not refuse the read. Without the option nothing changes.

An operator can now open the first parcel of a paid renewal order with
`createCommerceFulfillmentOrder`. Before, every renewal order was refused with
`order_mode_unproven`, because renewal orders record no order draft and their
charge already consumed their stock. The renewal operation now proves both. An
order without a draft and without a matching renewal operation is still refused. Provider
dispatch still refuses such a parcel with `dispatch_reservations_not_recorded`
when its charge consumed the stock. Record its label, handoff and delivery by hand.

The native commerce reads now show such a parcel. They take its SKU and title
from the catalogue, so a later rename changes what they show. Their database
role must be able to read `catalog_skus`. Before, one parcel of a renewal
order made the whole parcel list fail with
`native_fulfillment_line_snapshot_unavailable`.

Migration: Apply `20261219231827_renewal_order_first_parcel.sql`. It replaces one
function and changes no stored row.

`createPostgresProviderRenewalSettle` ends the renewal payments that have no final result. Run its `settlePayments` in the renewal job, before the retries. It reads every known payment of such a renewal with the adapter's `readbackPort`, finds a payment without a saved reference with the new optional `findPayments`, and records what the provider says. It starts no charge. Only the provider's complete list proves that a payment was never received.

- A refusal has the same effects as a refusal by event, and a payment that the provider reports as paid replaces a recorded refusal.
- If the adapter has `createRefund` and `findRefund`, a second collected payment of a renewal goes back once. A refund that ended as failed is sent again, once a day for 30 days. The subscription events `subscription.renewal_payment_review` and `subscription.renewal_payment_returned` record it.
- A payment is a second one only with a proof: the provider's replies to two charges named two payments, or the provider's list has both. The review event then holds its names as `proved`, and `payment_order_refund_balance` no longer counts its refund or dispute as evidence about the order. Without a proof the store returns no money, and the review event has no `proved`: show it to a person. Every refund or dispute event is ingested as before.
- A refund or dispute event of a renewal that ended unpaid is acknowledged and changes nothing. Before, it got 503 each time.
- With `heldAt` it records answers only and returns no money.

`createPostgresProviderRenewalPaymentRecorder` records one payment that a person names. It reads the payment once, applies a success through the same path as the provider's event and never charges.

A payment adapter proves which order a payment belongs to with the new optional `intentRef` of its readback. A refused refund with the new optional `alreadyRefunded` ends the return of a payment that a person returned at the provider. The packaged card adapter reports the order when its client has the new optional `retrievePaymentIntentForRecovery`, which also gives the time of the charge, and lists payments when its client has the new optional `listCustomerPaymentIntents`. The packaged bank adapter has no list and no refund.

After a payment that nobody could find for 72 hours (`provider_payment_unconfirmed`), only the customer's confirmation charges again. A renewal with a `net_fixed` price has no confirmation, so it stays open instead, and `settlePayments` counts it as `open`. Every refusal that the provider states follows the retry rule of its event.

Migration: apply `20261219231840_renewal_payment_settles.sql`. It adds two functions, replaces `subscription_retry_decision` and `payment_order_refund_balance`, and changes no stored row. The new members of the adapter contract are optional.

### Managed SQL: a captured amount before an order is marked paid

On the managed SQL chain, a successful payment result that names a provider
event now needs a positive amount on that event, equal to the payment intent.
Before, an event without an amount, or with the amount zero, was accepted. The
native chain already has this rule.

Without the amount, `commerce_payment_control_apply_result` refuses with
`payment_control_result_success_evidence_required`. The order and the payment
intent stay unpaid, and the event stays `received` for review. A different
amount still refuses with `payment_control_result_amount_mismatch`. A result
that was already completed still replays, and results without an event, such as
reconciliation, are unchanged.

Migration: Apply `supabase/migrations/20261219231825_require_captured_amount.sql`
on managed PostgreSQL. If your own code calls
`commerce_payment_control_ingest_event` for a successful payment, pass the
captured amount as `p_amount_cents`. A stored event does not gain an amount when
it is sent again; settle such a payment through reconciliation. There is no
setting that keeps the earlier behavior.

A store restored from a `pg_dump` backup starts and upgrades again. With 1.17.1
and earlier, the migration runner refused every restored database with `object
inventory SHA-256 mismatch`, on the same server or a new one, so
`./lifecycle up` and the next upgrade both failed. The orders, data and rights in
such a database are intact.

Update the packages and start the store again. If you cannot update yet, the
database upgrade guide has SQL that repairs a `qualified-v2` or
`qualified-admin` database. The guide now also names the login that must restore
a backup and what a plain dump leaves out.

A changed constraint, owner or permission is still refused. The migration files,
their checksums and the recorded inventories are unchanged. If your host pins its
own inventory digest for tables or schemas without stored grants, measure that
digest again.

The starter now names this mismatch and the guide section, instead of only its
general installation checklist. That text reaches an existing store with the
starter files upgrade.

The customer account now offers **Resume** for a paused subscription and the **Reactivate subscription** button for a cancelled one when a real provider's card pays for it. Before, the account read the card only for active subscriptions, so both buttons were off and an open-ended pause left only **Cancel**. They stay off when the card can no longer be charged. This concerns stores in every country and needs no change in the store.

The native subscription binding, the native retry driver,
`createPostgresSubscriptionAutoResume`, `createPostgresLifecycleMessages` and
`createPostgresSubscriptionWinback` accept an optional `skipSubscription`. Return
`true` to leave a subscription for another worker, for example when two stores
share one database. A skipped subscription is not charged, read back, resumed or
messaged, uses no attempt and takes no place in the batch. A job looks only at the
first 500 due rows, except in the scan for renewals at risk. Expired reservations and
superseded stock waits are closed for skipped subscriptions too, and a skipped
pause can still be resumed when a pause ends, changes or is locked during the pass. The automatic resume and the
messages need a second session from `withSession` for this. The win-back planner
still records its plan, and messages for operators are not skipped. Without the
option nothing changes.

`createPostgresLifecycleMessages` accepts an optional `spreadRetries`, together
with `reconcileChanges` and `hasPriorAttempt`. An event, reminder or stock notice
that used up its attempts is then tried once a day until it is 30 days old or the
transport has evidence of it. A warning about a missing payment method waits
longer after each failure, at most 6 hours, and the other warnings get its place.
The order of the notices is new in each run, so that one that always fails does
not keep the first place in a small batch. Without the option the order and the
final attempt limit stay as they were.

The starter can now back up and restore its bundled database.
`./lifecycle backup` writes one checked file while the shop runs, and never
replaces an earlier one. `./lifecycle restore <file>` loads the backup beside the
current database and installs it there before the shop stops. It keeps the
previous database under a dated name. The same file and the store directory move a
store to another server.

A restored store does not know the payments and cancellations after its backup.
It therefore starts with its recurring jobs on hold: it charges no renewal and
sends no order mail until you release them. See “After a restore” in the database
upgrade guide.

The file contains customer data and is readable only by its owner. The commands
work only on the store in the current directory. For an external database, they
refuse and name the general backup steps. An existing store receives the
commands with the starter files upgrade, followed by one `./lifecycle up`.

`evaluateStorefrontPublishGate`, `verifyApp` and the checkout goal can now admit
the storefront proof of a store that sells only subscriptions. In such a store a
usable quote is `consent_required`, never `quote_ready`, so three controls were
always refused. The new optional `purchaseModes` names what each configuration
sells. The gate takes the modes of its one configuration. The storefront
observation in `@openlup/core/readiness` takes them per configuration. Only a
configuration that sells nothing but subscriptions is judged by the subscription
form. Without the field, and for every other store, nothing changes.

Apply the database migrations before running renewal workers. Automatic retries
require a confirmed, eligible refusal. A method update alone leaves the
promised date in place. Keep customer recovery separate from unattended retries.
Reconcile conflicting evidence of collection before attempting another charge.
Migration: apply `20261219231833_retry_authority.sql`, or
`supabase/migrations/20261219231834_managed_retry_authority.sql` on managed
PostgreSQL.

`createManagedSurveyResponseSubmit` in `@openlup/platform/marketing/server`
accepts an optional `resolveClientIp`. Pass the address that your host trusts,
or `null` when it is unknown, so that the rate limit and the stored response do
not depend on a request header. Without it, the address comes from the request
headers as before.

- Let the operator panel refund an initial U.S. order with sales tax through a
  card adapter in test mode. A mixed subscription order can be refunded in full
  or by item, an ordinary one-time order only as a whole. The store reverses the
  tax after the signed refund event. A reversal that fails stays visible and is
  repeated without a second refund. A new request for a received return no longer
  repeats an earlier refusal.
- Add `taxFollows` to `createPostgresOrderRefunds().request`. Set it only in a
  host that reverses separately added sales tax after the refund settles.
  Without it, a refund of such an order is refused before the provider is called.

- Record which refund paid a received return. The operator panel and
  `returnRequestId` in `createPostgresOrderRefunds().request` and
  `refundSimulatedOrder` pay a return once, for its received units and up to the
  approved amount. Another refund of the same amount no longer closes a return,
  and a combined refund no longer leaves one open for a second payment. When an
  order refund already covers such units, the operator decides in the return
  whether it paid for it. In the starter, `enqueuePartialRefund` follows the
  recorded refund once the goods have arrived, and the earlier exact match before.
- Release the balance of an accepted refund after the provider reports that it
  failed. **Check the outcome** does this for exactly that refund.
- Leave sales that are not reported to a tax authority out of the list of
  missing tax records. A sale that carries tax but cannot be posted is listed as
  `tax_sale_not_postable`, without a call to the tax provider.

- Send an unconfirmed tax reversal again under the same `reversalRef`. A custom
  tax adapter must accept each reference only once, also when an operator
  repeats the reviewed procedure.

Migration: Apply `20261219231828_us_tax_order_refunds.sql` before updating the
host. Without a tax adapter that supports the reversal, these orders keep the
reviewed procedure. Refunds that an earlier version made for a return need the
operator's confirmation once, except partial returns that it already showed as
settled and whole orders that it refunded under the key of the return.

Native checkout, replacements and renewals now withhold consumed units until
the stock owner confirms a count that covers them. The reported warehouse
quantity stays visible. After the first consumption for a source and SKU,
ordinary syncs can reduce availability, but an increase above the safe limit
requires explicit confirmation. This includes restocking after a zero count.

Migration: Apply `20261219231832_inventory_consumption_coverage.sql` before
using the updated inventory reader. Drain writers and reconcile existing
discrepancies before resuming sales. Follow **Confirm a warehouse count**
in the checkout guide to update the stock adapter. No managed SQL change.

The failure record of a payment webhook names `starter_payment_intent_missing`
when a host throws it. Before, the starter's lookup gave `database_contract_mismatch`.

## [1.17.1]

- Publishable on the npm `latest` dist-tag as `1.17.1`, from tag
  `openlup-platform-v1.17.1`.

A new platform schema installs on PostgreSQL 16.16 again. With 1.17.0 and
earlier, PostgreSQL 16.16 and 17.12 stopped the installation at
`20261129160026_commerce_orders_tax_columns.sql` with `cannot alter table
"commerce_orders" because function catalog_order_line_sum_acceptance(...) uses
its row type`. PostgreSQL 16.15 and older 16 releases are not affected. An
existing database is affected only if it has not applied that migration yet,
which first shipped in 1.5.0.

If you cannot update yet, create the database on PostgreSQL 16.15. If an
installation on PostgreSQL 16 has stopped with this error, keep the database,
update the packages and run the migrations again: they continue from the stopped
step. An installation that stopped on PostgreSQL 17 cannot be completed; create
the database on PostgreSQL 16. A database that already has the 1.16.0 or 1.17.0
schema can move to 16.16 now.

The migration files, their checksums and the final schema are unchanged.

A new installation on another major version, such as PostgreSQL 17, is now
refused before the first migration. With the `legacy` installation, PostgreSQL
17.11 and earlier 17 releases were refused only after all of them had run, and
17.12 stopped at the step above. `status()` and a dry run on an empty database
now refuse as well. The qualified installations already refused at the start. An
existing database keeps its behaviour.

## [1.17.0]

- Publishable on the npm `latest` dist-tag as `1.17.0`, from tag
  `openlup-platform-v1.17.0`.

- Add `readStarterRenewalEstimate` to `@openlup/platform/subscriptions`.
  The account and upcoming reminder can show the next charge and the regular
  estimate for the third cycle using retained starter terms.

Migration: Pass the verified principal, client, subscription and scheduled
instant to the new read. Keep frozen payments authoritative. Existing
templates may ignore the optional `upcomingCharge.regularAmountMinor` field.

- Add `recheckDeliverySelection` to `@openlup/platform/shipping` for stores
  that verify a quoted service and pickup point before acceptance. Existing
  checkout bindings are unchanged.

Migration: Keep existing imports and stored destinations. To opt in, pass
the server-held quote and current selection port before accepting a new
order. Ask the buyer to reconfirm a changed service or pickup point.
Recover an accepted order from its receipt on replay. No schema change
is required.

- With `reconcileChanges`, opt into `reconcileDeliverySchedule` on
  `createPostgresLifecycleMessages` to report the current later cycle after
  parcel arrival. The existing reschedule template receives
  `payload.afterDelivery`. The first run includes eligible future dates from
  existing aligned cases. Omitting the flag preserves the previous scan.

Migration: The starter care worker opts in when upgraded. Review existing
aligned cases with a future renewal and the reschedule notice controls
before running it. Other hosts can omit the option to preserve their scan.

A subscription renewal that waits because its last paid order has no parcel now
has an exit. The hold ends when the last outstanding parcel of that order
reaches the customer. In `auto_align` the next cycle then moves to the arrival
plus the cadence, never earlier. In `protect` the date stays. Before, the hold
stayed after the delivery. When an order can never be sent, an operator's
release of the case now admits the renewal. Before, the next pass held it again.
An unsent order still holds its renewal until one of these happens. Open
dunning, an existing later cycle or unknown paid history still needs an operator.

Migration: Apply `20261219231824_alignment_missing_parcel_exit.sql`. It replaces
two functions, lets the service role call
`subscription_delivery_alignment_resolve_case` and changes no stored row. The
modes `off` and `shadow` open no new hold. An open hold keeps the mode it was
opened in. A release does not move the date. It
admits renewals until a later order is paid or a new parcel is created for the
released order. The renewal then waits for that parcel. A release is refused
while an active subscription has an undelivered parcel. A hold whose parcel was
delivered before this migration needs an operator's release.

The lifecycle runner's renewal-at-risk warnings no longer stop at the first
page of candidates. Before, the scan applied its limit before it removed
subscriptions with an open dunning case, and rows the runner skipped, such as
a subscription already warned for its renewal day or one without a recipient,
also used up the page. With more at-risk subscriptions than the run limit,
later ones never got a warning. The runner now reads
`public.dunning_lifecycle_scan_at_risk_page_service(integer,integer,integer,timestamptz,uuid)`,
which removes open cases first and pages by `(next_cycle_at, id)`, and it
continues past skipped rows until the run made `limit` attempts. Only
`service_role` may execute the new function. The existing
`dunning_lifecycle_scan_at_risk_service(integer,integer,integer)` is unchanged.

Migration: Apply `20261219231808_at_risk_scan_page.sql` before deploying the
updated package; the updated lifecycle runner calls the new function. The
forward only adds the function.

- Use `compareCommerceConversions` from `@openlup/platform/marketing/server`
  to compare buyer and server purchase and refund observations against a
  reconciliation batch. It sends no events and leaves ledger totals unchanged.

Payment adapters receive an `attemptId` in `execute`, new for every attempt.
Copy it to the provider's metadata under `PAYMENT_ATTEMPT_METADATA_KEY`, so that
a payment can be found after a lost reply. It does not prove a payment.

A custom adapter no longer loses a started payment when it reports a next action
the database does not know. The rail uses the handoff instead. A signed payment
event with the adapter's own text in `attemptRef` no longer fails: the exact
payment id finds the attempt.

`selectCheckoutMethodFamily` names the method family a checkout page can show
for an adapter's capture flows.

Compatibility: the new `attemptId` is optional. Existing adapters, stored next
actions and events without a text reference work as before.

A paid one-time order with a discount code no longer blocks price changes for
24 hours in a store without purchase selection version 2. The order needs
tax-inclusive prices and complete, matching payment records. Payment can come
from the sandbox, or from a qualified provider test account in one attempt with
a signed event. Live provider payments and refunded orders with a code still
block a price until they are more than 24 hours old.

Migration: Apply `20261219231823_promotion_review_guard.sql` together with the
updated checkout host. It replaces one check function and changes no order,
price or table. The host now records the reviewed code on each new order. Orders
with a code that were created before the host upgrade lack this record. They can
block a price until they are more than 24 hours old. Do not edit order history.

First prices, price changes and subscription price plans are blocked while a
store order from the last 24 hours cannot be verified. The check now recognises
more orders. All of them need tax-inclusive prices and complete, matching
payment records:

- one-time purchases made with purchase selection version 2 and paid through the
  sandbox, with or without a discount code
- new subscriptions paid through the sandbox, without a first-subscription
  offer, discount, box or purchase selection
- one-time purchases without a purchase selection, with one discount code, paid
  through the sandbox
- one-time purchases without a purchase selection, with or without a discount
  code, paid in a provider's test mode in one attempt and confirmed by a signed event from a
  qualified test account
- sandbox renewals on unchanged original terms without a discount, if the
  subscription started without a first-subscription offer. A renewal whose first
  retry succeeded is also recognised.
- settled partial or full refunds of a provider test payment, only for a
  purchase selection version 2 order with one line and no box or discount

Other orders can still block a price until they are more than 24 hours old, for
example:

- every order paid through a live provider. This check does not accept live
  payments.
- purchase selection version 2 orders paid in a provider's test mode and not
  refunded
- new subscriptions paid through a provider, also in test mode
- renewals that succeeded only on a later retry
- new subscriptions to a size for which you allowed subscriptions in the
  starter's product panel
- refunded orders outside the case above, disputes, unsettled reversals and
  orders with missing evidence

Migration: Apply these files in order, together with the updated checkout host:

- `20261219231817_one_time_selection_guard.sql`
- `20261219231818_direct_subscription_guard.sql`
- `20261219231819_provider_price_guard.sql`
- `20261219231820_renewal_price_guard.sql`
- `20261219231821_recovered_price_guard.sql`
- `20261219231822_refund_price_guard.sql`
- `20261219231823_promotion_review_guard.sql`

They replace check functions, and `20261219231819` and `20261219231820` also add
one function each. They change no order, price or table. Version 2 purchases,
direct subscriptions and orders with a discount code placed before the host
upgrade lack the evidence that the new checks read, so they can block a price for the same 24 hours. Do not edit
order history or issue another refund to clear a block. Compare the original
order and payment records, or wait and check again.

- Recheck native PostgreSQL newsletter permission before provider subscribe
  and update calls. Preserve suppression across subsequent preference edits.

Migration: Apply `20261219231809_account_sync_grant.sql` before upgrading
native workers. Record an explicit local grant before queuing positive membership
work. Custom stores can implement `CommunicationSyncStore.canDispatchMarketing`
to recheck eligibility after claim. Existing custom stores keep their policy.

`createPostgresPromotionSchedule` from `@openlup/platform/promotions` lets an
administrator schedule or withdraw two kinds of promotion:

- The installed first-subscription offer. It must be the only first-subscription
  offer in the store, and active when you first schedule it. You can schedule it
  again after a withdrawal. The older paired offers are not supported.
- A discount code created by the scheduler. It takes a whole percentage from 1
  to 99 off a whole one-time order, needs a total use limit and cannot be
  combined with another promotion. Its text and region cannot change later.

A code that already exists in the database cannot be taken over. Scheduling it
is refused with `promotion_schedule_unsupported`. A new scheduled code with the
same text is refused with `promotion_schedule_duplicate_code`.

- `preview(input, priceDigest)` returns the definition and a `reviewKey`.
- `apply(input, priceDigest, reviewKey)` saves the reviewed change.
- `replay(input, reviewKey)` returns the saved result, or `null` if there is
  none. Call it first when the reply to `apply` was lost.

Run all three in a transaction authenticated as a human administrator. The
service role cannot schedule promotions. If `apply` refuses with
`promotion_schedule_stale`, preview the change again.

Outside the approved dates, new buyers pay the ordinary price. A custom
`AcquisitionFinancialPolicy` can opt into this with `isManagedWindow(row)`.
Return `true` only for the exact approved definition. Without this method your
policy behaves as before.

Migration: Apply `20261219231815_promotion_schedule.sql`, then
`20261219231816_acquisition_window.sql`, before the updated package. The updated
checkout calls these functions even if you never schedule a promotion. The first
migration adds a receipt table and functions. The second lets price checks treat
a scheduled first-subscription offer outside its dates as inactive instead of
failing. Existing promotions stay unchanged until you schedule them. Codes that
you created without the scheduler keep their current management.

`createTestEmailSender` in the experimental
`@openlup/platform/communications/resend` subpath is a ready test-mode sender.
It reads the existing `OPENLUP_EMAIL_*` settings that you pass in and returns
`{ providerKind, sendTest }` for
`createOwnedTestEmailTransport`. It sends only to the one address in
`OPENLUP_EMAIL_TEST_RECIPIENT`. In test mode a missing or malformed setting
throws `provider_settings_invalid`, which names every wrong setting, its cause
and its fix without showing a value. There is no live mode.

`RECIPE_AST_GREP_RULES` again contains valid rules. In 1.16.0 the ambient
fetch rule lost its regex escapes, so ast-grep refused to parse it.
Regenerate any copies you wrote from this export.

`openlup recipe plan`, `add` and `doctor` now say whether your store calls the
seam that a recipe names. Before, they pointed to seams that the starter refuses
or does not have, and reported success. `doctor` now exits `1` with
`OPENLUP_E_RECIPE_SEAM_NOT_CALLED` for such a recipe. `plan` and `add` show
`OPENLUP_W_RECIPE_SEAM_NOT_CALLED`, the working seam if there is one, and how
else you can use the recipe. For a wrongly named tax or shipping seam, they show
the real name. `openlup recipe scaffold` now writes the real names too.

Migration: The commands read `providerSeams` in the starter's managed
`ownership.json`, which the managed upgrade adds. Until then, and in a custom
host, they report `OPENLUP_W_RECIPE_SEAM_UNKNOWN` and do not fail. If `doctor`
starts to fail in CI, call the recipe from your own store operation or store
job, or remove it.

Review requests, their follow-ups and one-time reorder reminders now wait for
all current parcels to arrive with tracking evidence. The planner and dispatch
claim count from the last arrival and ignore superseded parcels.

Migration: Apply `20261219231810_retention_delivery_window.sql`. Existing
message windows, winback policy, intent keys and permissions stay unchanged.

Native checkout now refuses a quote when its promotion no longer matches what
was approved. Request a fresh quote and ask the buyer to review it again.

- `acquisition_terms_not_effective`: the quote contains the scheduled
  first-subscription discount, but the offer was withdrawn or its dates ended
  after the quote. A fresh quote uses the ordinary price. The same code appears
  for new subscribers when the scheduled offer was edited outside the scheduler.
- `acquisition_terms_changed`: a scheduled promotion changed, or the dates of a
  discount code ended, after the quote, or the promotion behind a one-time
  discount is missing or inactive. This also covers inactive promotions that
  were never scheduled. A scheduled code is refused when the buyer did not enter
  it, when the order uses tax-exclusive prices, or when its definition was
  edited outside the scheduler. The starter shows
  `starter_quote_refresh_required`.

Active codes that were never scheduled keep working in checkout, and completed
checkouts still return their original result.

If a fresh quote is refused again, a scheduled promotion was probably edited in
the database. Another quote does not help, and the scheduler refuses to
reschedule or withdraw it with `promotion_schedule_unsupported`. Ask the
database owner to restore the last approved definition, revision and active
state. They are in the `response` of the newest row for that promotion in
`public.commerce_promotion_schedule_receipts`.

Migration: Once a promotion is scheduled, change it only through the promotion
schedule API or the starter's **Promotions** panel. Do not edit its database
row. Custom checkouts should handle both codes by requesting a new quote.

A buyer can ask for help with one upcoming subscription shipment, for example
to move its date. Staff can suggest a date. Only the buyer's own confirmation
moves the renewal. A request alone changes no order or subscription.

Migration: Apply `20261219231814_customer_shipment_requests.sql` before the
updated host, because the starter's support request list reads the new function.
The migration adds `public.customer_shipment_requests()` for `service_role`.
It changes no table and no existing request.

- The experimental `checkStoreBrief` reads each image path once, also when many
  products name it. A refused price or shipping amount names the largest accepted
  amount. Text with control characters, text direction marks or invisible spaces
  is refused. Emoji and languages that need a zero-width joiner or non-joiner stay
  valid. Refused delivery intervals are no longer also reported as repeated, and
  they no longer hide a repeated one. Each fix now names its place in a sentence of
  its own.

- Check a description of a new store with the experimental `checkStoreBrief`
  from `@openlup/platform/lifecycle`. It reads an `openlup.brief/v1` JSON file
  with products inline, in JSON or in CSV, works offline and writes nothing.
  Each finding names the file, JSON pointer, CSV row and column, cause and fix.
  `storeBriefJsonSchema` is the matching JSON Schema. No command creates a store
  from a brief yet.

The storefront proof looks once more for a skipped consent on the page before
checkout, when the checkout action is visible. Before, a quote that arrived
late could bring the consent after the proof had stopped looking, and the proof
then failed with a missing `email` field.

The storefront proof file accepts the optional string `buyer.address_region`.
The test runner types a declared region before the postal code and requires its
field on each delivery step, including after a reload. Without the declaration
the runner leaves the field alone. This additive contract requires a minor release.

Subscription package edits now check the deadline again when the buyer confirms.
A confirmation at or after the deadline is refused with
`subscription_edit_window_closed`, even if the preview was opened in time.
Nothing is saved. This applies to `createPostgresPackageEditor` and
`createPostgresSizedEditor`.

The preview now includes the subscription's own edit window. A preview made
before this upgrade, or before that window changed on the subscription, is
refused with `subscription_reprice_quote_not_accepted`. Show a new preview and
ask the buyer to confirm it. Edits that were already completed still return
their original result.

Migration: No database step is required. After upgrading, buyers with an open
preview must preview the change again. If you call these editors directly, handle
both codes. For a closed window, tell the buyer that this renewal can no
longer be edited.

Stores can assign support exceptions to staff without an external ticket system.
A case starts with the duty lead. An active administrator can claim it, transfer
it to a colleague who accepts it, and see its deadline and history. A case that
misses its deadline moves to a second administrator, the escalation contact,
once for that deadline. It also moves there when its owner is no longer an
active administrator. Only that contact can extend a deadline, and a reason is
required.

Migration: Apply `20261219231811_support_assignments.sql` before the updated
host and care worker, including when you keep an external ticket system. Both
call functions from this migration. Without it:

- **Exceptions** opens and pages, but every case has unknown ownership.
  **Overdue only** returns `support_queue_unavailable`.
- The care pass ends with `support_assignment_unavailable`, even when
  `subscriptionCare.enabled` is `false`.

The list behaves the same way in a store with assignment enabled when the duty
lead or the escalation contact is no longer an active administrator. Without an
active escalation contact the care pass fails too. Without an active duty lead
it leaves new cases unassigned. Before you remove either administrator, ask the
database owner to update the roster row.

The migration adds two tables, their functions and triggers on the payment
event, shipment, accounting document, document request, document delivery and
stock wait tables. It assigns no existing cases. Without a row for your store in
`public.support_assignment_roster`, the external ticket stays authoritative.

To opt in, have the database owner add one roster row with your configuration
ID, a duty lead (`lead_id`) and a different escalation contact
(`supervisor_id`). Both must be active administrators. Then schedule the care
pass for that store. With Compose, run it in the application container:

```sh
docker compose --project-name "$PROJECT" exec -T application \
  ./lifecycle care --configuration "$CONFIGURATION"
```

Outside the container, add `--database-url "$RUNTIME_URL"`. To change a shift,
update the roster row. Do not delete and reinsert it.

A verified payment webhook that ends in the generic 503 now records why. Each
failed delivery emits one `provider_payment_webhook_failed` event with the last
step that started and a fixed reason code, for example
`tax_transaction_commit_failed:tax_reference_conflict`. Without an
`operationalEvents` recorder the event is written to the server error log. It
never contains error text, an event or payment identifier, or customer data.
`createPostgresProviderPaymentRail` accepts an optional `operationalEvents`
recorder. Responses and provider retries stay unchanged.

## [1.16.0]

- Publishable on the npm `latest` dist-tag as `1.16.0`, from tag
  `openlup-platform-v1.16.0`.

Add persistent platform sessions, salted HMAC-SHA256 6-digit OTP and OIDC PKCE helpers, customer order history/detail ports (`encodeCustomerOrderCursor`, `decodeCustomerOrderCursor`, `readCustomerOrderSummariesPage`), `commerce_order_notes` with DSAR redaction, and PostgreSQL OMS read/notes/CSV export support (`formatOmsOrdersCsv`, 5,000-row cap) for the Customer Account and Admin OMS portals, alongside subscription package edit review (`createSubscriptionEditSession`, `createCareWriteTracker`), deliberate admin order decisions, derived renewal states, physical return receipts (`commerce_return_receipts`), original order refund balance reads (`payment_order_refund_balance`), and guarded test-mail reconciliation.

Migration: Apply native migrations `20261207140023_catalog_price_setup_v1_target_readiness.sql`, `20261207140024_platform_sessions_and_otp.sql`, `20261207140025_commerce_order_notes.sql`, `20261219231500_commerce_return_receipts.sql`, and `20261219231800_order_refund_balance.sql` in chronological order before deploying matching catalogue readiness, portal, return-receipt, or refund-balance handlers. Existing unpaginated customer order readers keep their defaults.

`20261207140023_catalog_price_setup_v1_target_readiness.sql` refuses a v1
base-price write through `catalog_price_setup_apply` with
`catalog_price_setup_readiness_would_fail` (detail
`["catalog_1490_legacy_1340_invalid"]`) when the write would leave a
previously ready SKU unready. 1.15.0 committed such a write when the
catalogue already reported that reason for another SKU. Keep the SKU's gross
one-time and subscription prices valid, or use the v2 price setup.

`20261219231500_commerce_return_receipts.sql` adds a trigger on
`commerce_return_lines`. It refuses to insert, change or delete a line of a
return request whose status is no longer `requested`
(`commerce_return_lines_decided`) and to move a line to another request
(`commerce_return_lines_request_changed`). In 1.15.0 a role with direct write
rights on the table, such as `service_role`, could change the lines of a
decided request. Create a new request instead of editing a decided one.

`20261207140024_platform_sessions_and_otp.sql` grants `service_role`
`EXECUTE` on `subscription_delivery_alignment_confirm_replacement`, which no
1.15.0 native migration granted. That function records that a replacement
parcel was delivered and moves the next cycle later. Call it only after the
replacement reached the customer, and revoke the grant if no service-role
code needs it.

The managed admin invite and client auth-link gateways in `./identity` look
up an auth user by e-mail with `identity_find_auth_user_by_email`, and page
through the user list as before when that function is missing.

`createAdminBffPreflight` again exempts direct (`node-postgres`)
operator-token writes from the machine-write fence, as in 1.15.0.

Native and managed installations now use one canonical customer e-mail for
promotion limits. Both rails add `public.commerce_canonical_customer_email`
in 1.16.0; 1.15.0 SQL on either rail counted per-customer use by client row
only. Besides trimming, lowercasing and removing a `+tag`, the function
removes dots from the local part of `gmail.com` and `googlemail.com`
addresses, folds `googlemail.com` into `gmail.com`, and returns NULL for
blank input. The counts that use it are described under "Promotion limits by
customer e-mail" in Security hardening below.
`createPostgresQuoteCustomerEligibility` now asks the database for that key,
so its `plus_normalized` match kind also covers Gmail dot folding; the wire
value is unchanged. Its exact match now ignores case and surrounding spaces
in the stored e-mail, so such a client reports `matchKind: "exact"` instead
of `plus_normalized`.

Migration: Native installations apply
`20261219090001_security_v5_native_remediation.sql` and
`20261219231805_canonical_customer_email_parity.sql`; neither needs a
backfill.

Version 2 checkout goals accept a box, renewal groups and an optional
expected purchase total. Check for a bundle before reading a line SKU.
Inspect the verification findings for missing component, promotion and
group evidence. A valid selection alone cannot establish readiness.

Migration: When inspecting a v2 line, replace unconditional reads of
`line.sku` with `line.bundle ? line.bundle.code : line.sku` for display.
Keep the full bundle choices when reporting a validated selection. Older
SKU-only goals and observations require no changes.

The US test-card checkout can sell subscriptions on separate schedules
in one order. The first delivery is shared. Each subscription then renews
on its own with the original card, its own address and tax calculation.

Migration: Apply `20261207140029_checkout_group_obligations.sql` before
updating the starter and renewal worker. Follow “Separate renewal intervals”
in the checkout guide. Existing single schedules keep their current method.
Set `offer.independentRenewals` to `false` to stop new grouped purchases.
Keep the migration and original account for servicing existing payments.
Revoking a shared card stops charges on every linked subscription.
`subscription_method_health_read` adds `groupMethod: true` when the method
is the card linked to a purchase group; allow the field in strict parsers.

The US test-card checkout can combine a virtual subscription box and a
one-time extra on one schedule. The catalogue accepts explicit net targets.
Existing callers keep gross pricing. One optional automatic fixed discount
can apply to a single loose unit with the configured SKU.

Migration: Apply `20261207140028_checkout_net_box.sql` and update the
starter host and renewal worker together. Follow the net pricing instructions
in the reader guide under “Sell a virtual bundle”.
Use the same account and tax configuration for existing subscriptions.
Disable new box sales with `offer.bundleSales: false`. Keep the migration,
receipts and catalogue available for servicing. Live sales, coupon entry and
merchant-initiated refunds stay outside this test profile.

The native starter can exercise a mixed USD net-price checkout with one
renewal interval on its offline card fixture. Account order details now
add destination tax to the agreed net amounts once. The existing account
reader signature and response shape are unchanged.

Migration: Apply `20261207140026_checkout_us_mixed.sql` before updating the
native checkout host. Previously a tax-exclusive cart used one mode per
order. Keep those carts unchanged. For the controlled mixed exercise, pass
`lineKey` and `mode` together on each invocation line and keep their order
through tax calculation. Update the worker and host together before accepting
the first mixed order. Keep the original offline adapter, tax bridge and
receipts available for renewal and repair even after disabling new sales.
For mixed US orders using `@openlup/platform/payments/stripe` in test mode,
also apply
`20261207140027_checkout_payment_scope.sql`. Update the host and renewal
worker together. Set the adapter's own account reference to the test account
in the store's USD payment limits. Keep that account available for recovery.
The operator can reconcile signed initial-order refunds against paid positions
with a tax adapter that supports line reversals and recovery. Live sales and
store-initiated provider refunds remain outside this flow.

`public.payment_order_refund_review_orders()` returns the `order_id` of each
order whose `payment_order_refund_balance` status is `payment_review`. It
computes the balance only for orders with a refund, dispute or held-group
fact, instead of for every order. Like the balance read, it runs as a
security-definer function and only `service_role` may execute it. The
starter's support exception queue now reads refund review through it, with
the same rows and order.

Migration: Native installations apply
`20261219231807_order_refund_review_orders.sql`. It only adds the function.

`public.customer_support_receipts()` lists customer support requests,
invoice correction requests and operator reviews from
`customer_account_events` with digests of their keys and details instead of
the payload. Only `service_role` may execute it. The starter reads support
request receipts through it.

Migration: Native installations apply
`20261219231803_customer_support_receipts.sql`. It only adds the function.

When PostgreSQL skips a locked or superseded prepared retry, the native retry
driver keeps the original diagnostic and withholds the escalation callback.
A still-prepared attempt remains eligible for readback after its lease expires.
This change does not authorize another payment attempt.

Set `reconcileChanges: true` on `createPostgresLifecycleMessages` to include
reactivations, checkout bundle edits and stock waits. The worker rechecks
current facts, recipients and applicable delivery controls after binding.
Stage notices marked `reconciled` until send. Use `discardBinding` to clear
temporary renderings after dispatch. Return true from `isObsoleteCapture`
only for a proven stale capture before transport or a changed frozen
recipient after a recorded attempt. The worker suppresses future dispatch
and reports a failure for reconciliation even if the native receipt is
missing. Preserve the capture and transport receipt. An unavailable receipt
read is transient. A still-eligible change with updated facts during
rendering is deferred under its original key.

If a transport keeps separate durable evidence, implement
`hasPriorAttempt(messageKey)` to report a recorded attempt when the native
receipt is missing. Return false for a deferred or unattempted notice.
Throw if evidence is unavailable so the worker can retry before recording
a suppression or policy refusal. A stop after an attempt counts as a
failure for reconciliation, including a recipient change detected after
binding an upcoming reminder. This check leaves native receipts unchanged.

Implement `reconcileAtRiskReceipt` to restore accepted warning receipts without
sending. The worker checks up to 100 unresolved keys per subscription and
cause under lock before applying the day cap. It fails that warning if
the callback throws or the backlog exceeds this bound.

Migration: Existing callers can leave this option unset. Before opting in,
bind these notice kinds and stop any other consumer of stock-wait notices.

When the previous payment attempt needs reconciliation, a replacement
payment method can no longer trigger a new recovery schedule. Both token
redemption and a method webhook return `scheduled=false` with
`recovery_reconciliation_required` from the recorded-method scheduler. Check
the original attempt with the provider before retrying. A saved method alone
does not confirm the payment outcome. A net-priced renewal returns
`scheduled=false` with `recovery_manual_review` and records no retry schedule,
because its retry is always manual.

Every `reconcile` result of `subscription_retry_decision` now carries a
`reconcileReason`: `prepared`, `payment_outcome_unconfirmed`,
`failure_evidence_inconsistent`, `attempt_history_gap`, `legacy_carrier` or
`refused_method_unknown`. Routing is unchanged. The operator payment-failed
notice is sent for `attempt_history_gap`, `legacy_carrier` and
`refused_method_unknown` when no success evidence exists. No customer
payment-failed notice is sent for any reconcile cause.

Apply `20261219231802_recovery_reconciliation_guard.sql` and
`20261219231804_retry_reconcile_reason.sql` before relying on these refusals.
The migrations preserve existing schedules and method bindings. Continue
reconciling attempts already in flight.

`subscription_retry_decision` now returns `reconcileReason`
`payment_outcome_unconfirmed` instead of `attempt_history_gap` or
`legacy_carrier` when the settlement intent has verified `payment.succeeded`
evidence or a capture awaiting review. Routing is unchanged. The operator
payment-failed notice is therefore no longer sent while a successful payment
may exist. Reconcile that payment with the provider before any retry.

The starter's `recoverSubscriptionPayment` now requests recovery details and
returns `support` for a `review_required` phase, so a reconcile obligation
never shows the authorized-retry text.

Apply `20261219231806_retry_reason_success_first.sql` before relying on the
changed reason.

A sandbox retry can now bind a method to its current evidence. Return
`methodEvidenceRef` from `readFrozenMandate` or include it in a direct
`NativeRetryRequest`. The neutral starter supplies it for scheduled and
operator retries. A change to that evidence before preparation prevents
dispatch, even when the method reference stays the same.

Apply `20261219231801_subscription_retry_decision.sql` before enabling
this check. Existing integrations that omit the optional field retain
their request shape. Reconcile previously prepared attempts as usual.

Set `freshOperationIds` on the driver or the binding's `retry` options
to restrict new attempts by canonical renewal operation UUID on each run.
An empty set still permits failure propagation and prepared readback.
Omitting it keeps the existing selection.

Recipe `server/` code may import only `node:crypto`, `node:buffer`,
`node:url` and `node:util`; move any other Node built-in behind a port the
application supplies, because the recipe isolation check now refuses it.

`createHardenedFetch` refuses `localhost`, private, loopback and link-local
addresses as allowed origins and request targets. When `fetchImpl` is the
global `fetch`, it also refuses hostnames that resolve to them. Use it only for
public HTTPS origins and reach internal services through another client.

Portable search and Customer 360 lookup, search and snapshot now have stable
schemas, types and version constants on `./account-support/read-contracts`.
Portable summary, detail and the combined read port remain experimental.
`stockWaitHealth` and its projection, state and notice types are stable.
The database reader, admin page, operator summary and timeline remain experimental.

Migration: Keep existing imports and v2 payloads. The PostgreSQL report now
refers to the shared read declarations in the read-contracts report. Compare
stock wait evidence at the same observation time without changing alert rules.
Use `./communications` for the stable `runCommunicationsAdapterConformance`
export. Its `./communications/testing` alias remains test support only.

Identity erasure through `createPostgresPrivacyUnitOfWork` in `./identity`
now also revokes the subject's platform sessions, redacts their order notes
and clears the contact's external reference and metadata. It calls
functions from `20261207140024_platform_sessions_and_otp.sql`,
`20261207140025_commerce_order_notes.sql` and
`20261219090001_security_v5_native_remediation.sql`, so erasure fails until
they are applied.

`createCustomerPreferencePrivacyContributor` also covers
`customer.communication_preferences`. Its export adds a `communication`
object and returns `{ payment: [], delivery: [] }` instead of `[]` for a
subject without a contact. Without the communication-preference functions
from `20261219090001_security_v5_native_remediation.sql`, the export reports
incomplete coverage with an `unresolved` obligation, and erasure refuses
with `PRIVACY_OWNERSHIP_UNDECLARED`.
Once an erasure prepares, writes to the communication preference tables
wait until its transaction ends.
`createIdentityPersonalDataContributor` now treats `external_ref`, and a
`metadata` object that holds only `checkout`, as owned contact fields. It
exports them and no longer reports them as unresolved, so an erasure that
1.15.0 refused for these fields can proceed.

Migration: Apply the three migrations before deploying a server that runs
privacy export or erasure. Update consumers that compare export payloads.

`createPostgresPackageEditor` and `createPostgresSizedEditor` in
`./subscriptions` now bind the preview `quoteHash` to the next cycle date.
A preview taken before the upgrade or before a reschedule fails apply with
`subscription_reprice_quote_not_accepted`. Previews of purchase-group
subscriptions also carry `packageEdit.shipping`.

Migration: Preview again after deploying, and do not keep quote hashes
across the upgrade. Allow the optional `shipping` field in strict parsers.

`createPostgresLifecycleMessages` rechecks every dunning notice before and
after `bind`. A customer notice is skipped with `notice_payment_ineligible`
when the subscription is no longer active, or the case, cycle, retry rung
or retry date has moved on. An operator notice that fails the first check
is skipped with `notice_policy_refused`. `payload.nextRetryAt` is removed
unless `subscription_retry_decision` routes the attempt to `retry`; before
`20261219231801_subscription_retry_decision.sql` it is always removed for
native retry obligations.

Migration: Make dunning templates work without `nextRetryAt`, and expect
fewer sends and the new skip reasons in monitoring.

`createNativeRetryDriver` dispatches a fresh retry only when
`subscription_retry_decision` routes it to `retry` or `authorized`, also
for rows selected for failure propagation. Without
`20261219231801_subscription_retry_decision.sql` it uses a conservative
filter: fewer than four attempts, no customer-action, hard-decline,
mandate-dead or webhook failure, and a recorded method that can be charged
unattended and was not already used for this attempt. A skipped row adds no
result entry.

Migration: Apply the migration before upgrading workers, and expect fewer
automatic retries.

`createPostgresRetryStore` in `./subscriptions` applies the same decision
once `20261219231801_subscription_retry_decision.sql` is applied.
`candidates` returns only obligations that `subscription_retry_decision`
routes to `retry` or `authorized`, so obligations that need customer action,
reconciliation or operator review, including net-priced renewals, are no
longer listed. `prepare` refuses every other route with
`subscription_retry_recovery_not_authorized`; 1.15.0 refused only from the
fourth attempt, or after a hard decline, without a recovery authorization.
For a subscription without recorded payment method references, `prepare`
can also fail with PostgreSQL `lock_not_available` while another transaction
updates the subscription's method state.

Migration: Send obligations that the store no longer lists, or that
`prepare` refuses, to customer recovery, reconciliation or operator review
instead of charging them. Retry after `lock_not_available`.

`createPostgresPaymentMethodStore().schedule` in `./payments`, with its
default `method_ref_webhook` entry, starts a recovery retry without a
redeemed recovery link only when `subscription_retry_decision` routes the
obligation to `retry`. After a customer-action, authentication or
dead-mandate failure, or with a method that was refused or cannot be charged
unattended, it now returns `scheduled=false` with `recovery_not_ready`.
1.15.0 refused this entry only without a pending retry date, from the fourth
attempt, after a `hard_do_not_retry` failure, or for a method updated before
the case opened. `schedulePostgresRetryOnDurableMethodUpdate` uses this
entry and then returns `not_scheduled` with the same reason, so
`consumePostgresPaymentMethodDelivery` schedules no retry either.
`createPostgresPaymentWebhookMethodRefPort` is unaffected by this change: it
schedules with the `recovery_redeem` entry, which already needed a redeemed
recovery link in 1.15.0, and returns only `replayed`. Redeeming the recovery
link can still schedule the retry after such a webhook.

Migration: Send the customer the recovery link after these failures instead
of relying on a saved method alone. Apply
`20261219231804_retry_reconcile_reason.sql`.

`createPostgresCommerceOmsPort` in `./commerce/server/postgres` now answers
`listOrders`, `getOrderDetail` and `addNote` instead of throwing
`CommerceOmsPersistenceError`. Detail and notes need
`20261207140025_commerce_order_notes.sql`. `listOrders` accepts the page,
page size, search, status, mode, date range and withdrawn-order selectors
with the created or updated sort. It throws a validation error for the
`attention_priority_desc` sort and for the payment, fulfilment, inventory,
accounting, provider, attention and next-action filters. Remove any fallback
that relied on the error.

The native checkout and acquisition persistence in
`./commerce/server/native-checkout` refuse a new tax-exclusive order that
carries a purchase selection with `CommerceOrderDraftPersistenceError`
(`exclusive_purchase_selection_unavailable`) until
`20261207140026_checkout_us_mixed.sql` is applied.

`createDbBackedCommerceQuotePort` in `./pricing` throws `CommerceQuoteError`
`PRICING_INVARIANT_VIOLATION` with reason
`included_vat_quote_total_negative` instead of returning a negative net or
tax total. Its quotes also carry the `subscription_price_fallback`
component described for `@openlup/core`.

`editCutoff` in `./account-support` subtracts the edit window in absolute
hours, as PostgreSQL does. In a process outside UTC the result can move by
one hour across a daylight-saving change. Customer order detail from the
PostgreSQL store can include `paidActivationGaps`, and provider audit
payloads from `@openlup/platform/payments/stripe` add `cardOnly`, `providerChargeId`, `livemode` and
`providerAccountRef`. Allow these fields in strict parsers. OMS order money
derivation no longer logs mismatch diagnostics with `console.warn`.

Experimental subpaths and options also change:

- `./observability`: attribute keys containing `private_key`, `tax_id`,
  `pesel`, `magic_link` or `session_id` (with `_`, `-` or no separator) and
  keys with an `otp`, `pin` or `nip` segment, such as `user_pin` or
  `smsOtp`, are redacted. String values also redact URL passwords, JWTs and
  `sk_`, `rk_` and `whsec_` keys. Keys containing `ssn` or `cvv` stay
  redacted.
- `./recipe-guardrails`: recipe egress patterns and CSP directives refuse a
  wildcard over a public suffix, such as `*.vercel.app` or `*.co.uk`, and
  need at least two host labels. The ambient-fetch and environment-read
  rules also refuse bracket, aliased and destructured access and network or
  `process` module imports. Use explicit origins and ports.
- `./lifecycle`: `evaluateCheckoutGoal` reports `checkout_promotion_unproven`
  for a `mixed_extra` capability and new fix text for a refused v2
  selection. Invalid v2 goals give different validation paths. `openlup
  verify --app` adds `checkout.recheck` to JSON output and requirement and
  recheck lines to text output.
- `./adapter-kit`: `createHardenedFetch` also refuses `.localhost` names,
  reports `PRIVATE_IP_REJECTED` when a name resolves to a private address
  and `UPSTREAM_NETWORK_ERROR` when that lookup fails.
- The `expectedOneTimePromotion` option of
  `createPostgresAcquisitionCheckoutPersistence` also requires the
  promotion to be inside its validity window, otherwise
  `acquisition_terms_changed`.

`expandCheckoutBundles` and `resolveCheckoutBundles` remain experimental and
gain overloads with an optional `amountKind`. The API report lists the old
signatures as removed, but calls without `amountKind` compile unchanged and
return gross amounts.

`createPostgresLifecycleMessages` can include the next renewal's items,
cadence, shipping, discount, tax status and prior paid renewal in
`payload.upcomingCharge`. Obsolete or blocked reminders are suppressed.

Migration: Set `requireUpcomingCharge` to opt in. Existing hosts retain
their current payload by default. Hosts with immutable captures can supply
`isObsoleteCapture` to classify a proven pre-send mismatch during binding.
A proven mismatch permanently stops dispatch for that source. The worker
preserves any failed receipt and reports the need for reconciliation.

### Security hardening

1.16.0 is the first release that applies the
security-hardening exception of the stable compatibility policy
to the 1.x compatibility contract. Each change below narrows documented
behaviour of a stable subpath or of the shipped SQL to close a security
weakness. Each entry states what 1.15.0 did, what 1.16.0
does and the action your application takes, and names the setting that keeps
the earlier behaviour where one exists.

The hardening spans native SQL, managed SQL, authentication redirects, the data gateway, outbound egress and storage adapters:

- Native SQL (`20261219090001_security_v5_native_remediation.sql`): adds `commerce_canonical_customer_email`, advisory-locked promotion redemptions accounting for active reservations, privacy export/erasure coverage for `customer_communication_preferences*`, and SHA-256 `grant_digest` lookup on `subscriber_review_access_grants`.
- Managed SQL (`supabase/migrations/20261219090000_security_managed_closure_and_recovery.sql` and `supabase/migrations/20261219220000_revoke_default_browser_select.sql`): pins `pg_temp` in `SECURITY DEFINER` search paths, tightens role and function ACLs plus admin RLS policies, validates payment method chargeability on expired dunning recovery redeem, adds `identity_find_auth_user_by_email`, and revokes default `public` table `SELECT` grants from `anon` and `authenticated` for newly created tables.
- Runtime: checks auth e-mail redirect origins and paths, refuses filterless query-builder updates, pins data gateway claims to their lane, requires 256-bit customer session tokens, adds `createHardenedFetch` SSRF/DNS-rebinding protection, and validates blob list prefixes and content types. Workspace dev dependencies update `vite` to `8.1.7` and `minimatch` to `11.0.18`.

Migration: Apply `20261219090001_security_v5_native_remediation.sql` in chronological native order (and `supabase/migrations/20261219090000_security_managed_closure_and_recovery.sql` followed by `supabase/migrations/20261219220000_revoke_default_browser_select.sql` on managed PostgreSQL) before deploying the `1.16.0` server runtime.

#### Auth send-email hook redirect origin

In 1.15.0 the Auth send-email hook in `./communications` accepted a
`redirect_to` on another origin and did not check the path. It also set
permissive CORS headers on its JSON responses and on `OPTIONS`.

In 1.16.0 the hook checks `redirect_to` before it sends. Its configured
origin is the first that is set of `APP_BASE_URL`, the composition's
`legacyBaseUrl`, `CUSTOMER_AUTH_REDIRECT_ORIGIN` and `SITE_URL`, otherwise
the host's default origin. The hook answers 500 with `Email origin policy
failed: invalid_email_origin` and sends no mail when:

- `redirect_to` has a different origin or carries user credentials;
- the configured origin uses `http` on a host other than `localhost`,
  `127.0.0.1` or `[::1]`;
- the redirect path fails the magic-link return-path rules.

An empty `redirect_to`, when the request has no `site_url` and the
composition no `defaultRedirectTo`, falls back to the default origin
(`EMAIL_DEFAULT_ORIGIN` or the composition's `defaultOrigin`), and the hook
refuses it in the same way when that origin differs from its configured
origin.

A callback with one `returnTo` passes when the callback path and the decoded
`returnTo` value each pass those rules and the target has no `returnTo` of
its own. A hidden preview origin error still reports the origin resolver's
own code, as in 1.15.0. The hook no longer sets CORS headers, including on
`OPTIONS`. The auth service calls it server to server.

Migration: Before upgrading, set the configured origin to the `https`
origin of every `redirect_to` the application sends, including `www` and
apex variants and preview hosts, and make the auth provider's site URL use
the same origin. A deployment accepts one origin, so give each preview
deployment its own setting. Add your own CORS headers on the host route only
if a browser caller relied on them.

#### Webhook signature versions

In 1.15.0 `verifyStandardWebhookSignature` in `./communications` compared
the digest after any version prefix.

In 1.16.0 a signature matches only as `v1,<base64>` or as a legacy bare
digest. Any other version prefix, such as `v2,<base64>`, no longer matches,
and the Auth send-email hook answers 401 for it. Space-separated signatures
for key rotation remain supported.

Migration: Use `v1,<base64>` for HMAC-SHA256 signatures.

#### One-time code verification

In 1.15.0 `createCustomerVerifyOtpHandler` in `./identity` did not check the
`Content-Type` or `Origin`, did not limit attempts, and did not compare the
verified session e-mail with the request e-mail.

In 1.16.0 the handler allows 10 verification attempts per client address and
e-mail in a 15-minute window, then answers `RATE_LIMITED`. A successful
verification releases the budget. Each process keeps its own count, so every
instance of a multi-instance deployment allows its own 10 attempts. The count
is best effort: a process tracks at most 50,000 address and e-mail pairs and
drops the oldest when full. When `APP_BASE_URL`,
`CUSTOMER_AUTH_REDIRECT_ORIGIN` or `SITE_URL` is set, a request whose
`Origin` matches none of them gets `FORBIDDEN`. Without them the handler does
not check `Origin`. A `Content-Type` that is present and not JSON gets 400,
and the handler returns 401 when the verified session e-mail differs from the
request e-mail.

Migration: Behind a proxy or load balancer, pass `extractClientIp`, as for
the magic-link handler. Otherwise every request counts against the proxy
address, and one party's failed attempts can exhaust the budget for another
customer's e-mail. Send `application/json` and the e-mail the code was
issued for.

#### Customer session token length

In 1.15.0 a custom `generateToken` for `createPostgresCustomerSessionBinding`
or `resolveCustomerSessionBinding` in `./identity` could return a token of
any length.

In 1.16.0 it must return a base64url token of at least 43 characters
(32 bytes); a shorter token makes `requestChallenge` throw
`customer_challenge_token_entropy_insufficient`.

Migration: Lengthen short tokens in test fixtures and proofs that supply
their own `generateToken`.

#### Magic-link request checks

In 1.15.0 `createCustomerMagicLinkHandler` and `createAdminMagicLinkHandler`
in `./identity` checked neither the `Content-Type` nor the `Origin` of a
request.

In 1.16.0 both handlers answer `BAD_REQUEST` for a `Content-Type` that is
present and not JSON, and `FORBIDDEN` for an `Origin` other than the
resolved magic-link origin or one of `redirectOrigins`. Requests without
these headers pass as before.

Migration: Add every storefront origin that posts to a magic-link route to
`redirectOrigins`, and send `application/json`. Listing an origin in
`redirectOrigins` keeps accepting its requests.

#### Direct admin sign-in configuration

In 1.15.0, on `node-postgres`, `resolveAdminAuthBinding` in `./identity`
continued with operator identity sign-in alone, when that was configured,
if `PLATFORM_OPERATOR_TOKEN` or `PLATFORM_OPERATOR_ID` was set without a
valid operator configuration.

In 1.16.0 that combination resolves to `direct_admin_auth_config_invalid`.

Migration: Complete the operator token configuration, or unset both
variables to use operator identity sign-in alone.

#### Admin user handler error text

In 1.15.0 the admin user handlers in `./identity` returned internal error
text.

In 1.16.0 an invite that fails without a mapped code, or with
`IDENTITY_ACTION_FAILED`, answers `Admin user invite failed`. A removal that
fails without a mapped code, or with `UPSTREAM_UNAVAILABLE`, answers
`Admin user revoke failed`. Mapped refusals such as `SELF_REVOKE_FORBIDDEN`
keep their message.

Migration: Branch on the error code rather than the message text.

#### Request body parsing

In 1.15.0 `adaptRequest` in `./http` parsed any buffered body that started
with `{` or `[` as JSON, whatever its `Content-Type`.

In 1.16.0 it parses a buffered body as JSON only for `application/json`, an
`application/*+json` type or `application/csp-report`, or when the
`Content-Type` is absent or empty and the body starts with `{` or `[`. Any
other type leaves `req.body` as the trimmed text.

Migration: Send a JSON content type, or parse a string `req.body` in the
handler. For example, `navigator.sendBeacon` with a string body sends
`text/plain`.

#### BFF request URLs

In 1.15.0 `createBffDispatcher` in `./bff` routed a request URL that
contains a backslash or starts with `//` by its path and threw on malformed
percent-encoding in a route parameter. `rewriteBffRouterRequestUrl` accepted
those URL shapes. Both read the `Host` header.

In 1.16.0 the dispatcher answers 400 `BAD_REQUEST` with `Invalid request
URL` for these URLs and for malformed route-parameter encoding.
`rewriteBffRouterRequestUrl` throws `URIError` for the same URL shapes.
Neither reads the `Host` header any more.

Migration: Send normalised request paths. Handle the 400 answer where a
client built such URLs.

#### Data gateway queries and claims

In 1.15.0 `PgGatewayClient.rpc` in `./data` resolved a function name through
`search_path`, `PgQueryBuilder` compiled an update without a filter, and
`createPostgresDataGateway` passed a supplied `role` claim on the actor lane
and set no claims for anonymous or service work.

In 1.16.0 `PgGatewayClient.rpc` calls `public.<name>(...)`, so a function
outside `public` no longer resolves, and tests or proxies that match the SQL
text see the qualified name. `PgQueryBuilder` refuses an update without a
filter. `createPostgresDataGateway` clears `request.jwt.claims` for anonymous
work, sets the `service_role` claim on the service lane, and always sends
`role: "authenticated"` on the actor lane, ignoring a supplied `role` claim.

Migration: Call RPC functions in `public`, add a filter to every update, and
do not rely on a custom `role` claim on the actor lane. Update tests or
proxies that match the SQL text.

#### Blob prefixes and content types

In 1.15.0 the blob adapters in `./blob` did not check list prefixes or
upload content types.

In 1.16.0 `list` on `createSupabaseBlobStorage`, and `list` and
`listDetailed` on `createVercelBlobStorage`, refuse a prefix that fails the
key rules (`blob_prefix_invalid`); an empty prefix still lists everything.
`createS3BlobStorage` refuses an empty content type or one with control
characters on `upload` and signed uploads (`blob_content_type_invalid`).
Other adapters and methods are unchanged.

Migration: Pass list prefixes that follow the key rules, and set a
non-empty content type without control characters.

#### Literal bundle search

In 1.15.0 the bundle catalogue stores in `./catalog` treated `%`, `_` and
`\` in the `listBundles` `query` as wildcards.

In 1.16.0 they match these characters literally.

Migration: Do not rely on wildcards in a bundle search query.

#### One-time code after an e-mail change

In 1.15.0 `public.customer_identity_challenge_redeem` redeemed an unexpired
customer challenge without comparing it with the client's current e-mail.
A code issued before the customer's e-mail changed still signed in, and a
client without an e-mail made the store in `./identity` throw.

In 1.16.0, with `20261219090001_security_v5_native_remediation.sql`, the
function returns NULL and leaves the challenge unused when the client's
current e-mail is missing or no longer matches the e-mail the code was
issued for. `createPostgresCustomerChallengeStore` then returns `null`,
`verifyChallenge` returns `null`, and `createCustomerVerifyOtpHandler`
answers 401 `UNAUTHORIZED`.

Migration: Ask customers to request a new code after changing their e-mail
address. Treat a `null` result from `redeem` or `verifyChallenge` as an
invalid or expired code.

#### Promotion limits by customer e-mail

In 1.15.0 the promotion SQL counted per-customer redemptions and
reservations by client row only, on managed and native installations. On
native installations the paid-order counts behind first-order and
paid-history conditions also used that one client row, a quote's global
count included only redeemed claims, and an order draft counted expired
reservations that were not yet swept.

In 1.16.0 these counts span every client row whose
`commerce_canonical_customer_email` equals the customer's, so `+tag`
variants, dotted and undotted Gmail spellings and `googlemail.com` addresses
count as one customer. A client row without an e-mail still counts alone.

- Managed: `private.commerce_promotion_code_claim_checked`,
  `commerce_promotion_codes_quote_candidates` and
  `commerce_promotion_codes_quote_candidates_v2` count reserved and redeemed
  claims across those rows. A claim takes a lock per code and customer.
- Native: `commerce_promotion_paid_order_counts`, the per-customer count of
  `commerce_promotion_redemption_counts` and
  `commerce_create_promoted_order_draft_with_outbox` count across those rows,
  which reaches `./promotions` and `./commerce/server/native-checkout`. An
  order draft takes a lock per promotion and customer e-mail. A quote's
  global count also includes unexpired reservations, and a draft no longer
  counts expired reservations.

The refusal codes are unchanged.

Migration: Expect a customer with several client rows for one mailbox to
reach a per-customer limit, or to fail a first-order condition, sooner, and
expect a quote to report a global limit while reservations are held. No
setting restores counting by client row.

#### Managed payment recovery methods

In 1.15.0 `subscription_resume_after_expired_dunning` stored the supplied
payment method reference and kind, then checked only that the subscription
had some chargeable stored method.
`subscription_record_payment_recovery_before_expired_resume` stored the
supplied reference and kind without checking a stored method row.

In 1.16.0 `subscription_resume_after_expired_dunning` refuses with
`subscription_resume_after_expired_method_not_chargeable` unless the supplied
reference is an active stored method of that subscription and client that
permits unattended charges and has not expired. It stores the stored
method's kind and ignores the supplied kind.
`subscription_record_payment_recovery_before_expired_resume` refuses with
the same code when a stored method with that reference belongs to another
client or subscription, is inactive or expired, or does not permit
unattended charges. When a stored method exists, its kind replaces the
supplied kind in the subscription and in the recorded event. Without a
stored method row, it continues as before.

Migration: Record the replacement method before you resume an expired
subscription with it, and pass the provider reference of that method.

#### Managed feedback and signup-attempt functions

In 1.15.0 `submit_feedback_by_hash` updated a feedback row again after it was
submitted, stored `p_photo_urls` and stored `p_open_feedback` at any length.
An out-of-range rating failed on the table's check constraint.
`public_record_signup_attempt` counted both quotas before deciding and
returned the e-mail count on an IP refusal.

In 1.16.0 `submit_feedback_by_hash` refuses a second submission with
`feedback_already_submitted` and a rating outside 1 to 5 with
`feedback_invalid_rating` (SQLSTATE `22023`). It ignores `p_photo_urls`
and keeps the first 4,000 characters of `p_open_feedback`.
`public_record_signup_attempt` serializes attempts per endpoint and hashed
address and e-mail. On an IP quota it returns `ip_quota` with
`attempts_by_email` 0 and does not count e-mail attempts.

Migration: Submit feedback once, store photos through another path, and
limit free text to 4,000 characters. Do not read `attempts_by_email` after an
`ip_quota` refusal.

#### Managed definer search paths and account-event keys

In 1.15.0 the managed SQL left the `search_path` of each SECURITY DEFINER
routine as it was and accepted repeated account-event idempotency keys.
`20261219090000_security_managed_closure_and_recovery.sql` pins `pg_temp`
in those search paths and adds a unique idempotency index on account
events. It aborts for some routines, as listed below, and on duplicate keys.

Migration: Before a managed installation upgrades to this release, run this read-only
preflight as the migration role. It reports what
`20261219090000_security_managed_closure_and_recovery.sql` will refuse or
change. The first query lists SECURITY DEFINER routines in `public` and
`private` whose `search_path` does not end in `pg_temp`:

```sql
WITH definer AS (
  SELECT n.nspname AS schema_name, p.proname AS routine_name,
    pg_catalog.pg_get_function_identity_arguments(p.oid) AS identity_args,
    pg_catalog.pg_get_userbyid(p.proowner) AS owner_name,
    (SELECT pg_catalog.substr(cfg, 13) FROM pg_catalog.unnest(p.proconfig) AS cfg
      WHERE cfg LIKE 'search_path=%' LIMIT 1) AS search_path
  FROM pg_catalog.pg_proc p
  JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
  WHERE n.nspname IN ('public', 'private') AND p.prosecdef
    AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_depend dep
      WHERE dep.classid = 'pg_catalog.pg_proc'::regclass AND dep.objid = p.oid AND dep.deptype = 'e')
), parsed AS (
  SELECT definer.*, ARRAY(
    SELECT token.value
    FROM pg_catalog.unnest(pg_catalog.string_to_array(definer.search_path, ',')) WITH ORDINALITY AS raw(value, ordinal)
    CROSS JOIN LATERAL (SELECT pg_catalog.btrim(pg_catalog.btrim(raw.value), '''') AS value) AS token
    WHERE token.value <> '' ORDER BY raw.ordinal
  ) AS tokens
  FROM definer
)
SELECT schema_name, routine_name, identity_args, owner_name, search_path,
  pg_catalog.cardinality(tokens) = 0 AS no_search_path,
  '""' = ANY (tokens) AS empty_token,
  owner_name <> current_user
    AND NOT (SELECT rolsuper FROM pg_catalog.pg_roles WHERE rolname = current_user)
    AND NOT pg_catalog.pg_has_role(current_user, owner_name, 'MEMBER WITH ADMIN OPTION') AS owner_not_administered
FROM parsed
WHERE pg_catalog.cardinality(tokens) = 0
  OR pg_catalog.lower(tokens[pg_catalog.cardinality(tokens)]) <> 'pg_temp'
ORDER BY schema_name, routine_name, identity_args;
```

- `no_search_path`: the upgrade sets `pg_catalog, pg_temp`, which breaks
  unqualified references to `public`. Set an explicit `search_path` that
  ends in `pg_temp` first.
- `empty_token`: the upgrade aborts. Replace the empty `''` entry with an
  explicit `search_path` that ends in `pg_temp`.
- `owner_not_administered`: the upgrade aborts. Transfer the routine to the
  migration role, or grant that role ADMIN on the owner.

Rows without a flag are rewritten safely. The second query lists account
events that would abort the new idempotency index:

```sql
SELECT client_id, event_type, payload ->> 'idempotencyKey' AS idempotency_key, count(*) AS row_count
FROM public.customer_account_events
WHERE payload ->> 'idempotencyKey' IS NOT NULL
GROUP BY client_id, event_type, payload ->> 'idempotencyKey'
HAVING count(*) > 1
ORDER BY client_id, event_type, idempotency_key;
```

Keep one row for each listed key and remove the others before upgrading.

The migration sets `lock_timeout` to 2 seconds and aborts when it waits
longer for a lock; run it again when fewer sessions hold locks.

#### Managed browser access

In 1.15.0 the browser roles held the table grants listed below and could
execute `public_record_signup_attempt`, both `submit_package_ratings_by_hash`
overloads, `get_feedback_by_hash` and `catalog_publication_require_human_admin`.
Admin policies on legacy tables accepted any `admin_users` row.

In 1.16.0 `authenticated` loses `INSERT` and full `SELECT` on `public.customer_account_events`, and the customer insert policy is dropped; browser sessions keep `SELECT` on `id`, `client_id`, `event_type`, `entity_type`, `entity_id`, `occurred_at` and `created_at` only. `anon` loses `SELECT` and `INSERT` on `public.admin_users`. Admin policies on the legacy tester, waitlist, business inquiry and e-mail webhook attempt tables and one legacy event table now require `public.is_admin_user()`, an active membership with the `admin` role, so inactive and non-admin members lose browser access to them. Only `service_role` may execute those five functions, and only `service_role` may execute `commerce_canonical_customer_email` and `identity_find_auth_user_by_email`, which are new in 1.16.0. Where the `openlup_mcp_reader` role exists, it loses `EXECUTE` on these functions except `commerce_canonical_customer_email`, and on `submit_feedback_by_hash`. It also loses table-wide `SELECT` on `public.feedback` and `public.commerce_order_feedback` and keeps `SELECT` on named columns only: every `feedback` column except `hash`, and every `commerce_order_feedback` column except `token` and `effect_token`. Tables that `postgres` creates in `public` no longer grant `SELECT` to `anon` and `authenticated` by default; existing tables keep their grants.

Migration: Move any browser write or `payload` read of account events, and any browser call to the functions above, to a server path. A reader query on the two feedback tables must select named columns instead of `*`. Any newly added managed-rail table intended for direct browser reads must declare an explicit `GRANT SELECT` alongside RLS policies.

## [1.15.0]

- Publishable on the npm `latest` dist-tag as `1.15.0`, from tag
  `openlup-platform-v1.15.0`.

Customer account mutation schemas accept a ten-digit local phone number
when configured with calling code 1. Existing nine-digit policies are unchanged.

Migration: No database change is required. Select the new policy in the
account host when serving this numbering plan.

New subscription drafts using the acquisition adapter protect campaign
selection through commit, including an empty region. A concurrent definition
write can require a fresh quote even if it concerns another region. Saved
receipts retain their original terms.

Migration: Apply the native forward `20261207140022_promotion_scope_lock.sql`
before upgrading the checkout server. The runtime needs execute access to
`public.commerce_lock_promotion_scope()` through the service role. No direct
write grant is required.

- The scheduler HTTP entry refuses malformed bearer headers with 401 and treats blank or non-string cron configuration as missing (503). The shared comparison refuses empty credentials.

Migration: Set a nonblank string for `CRON_SECRET`. Whitespace-only configuration previously returned 401.

- Offer pricing excludes a product for missing prices only when no sibling quote fails for another reason.
- Classic package edits refuse a currency change between current and desired prices, including frozen comparisons.
- When a changed quote has no context, `mergeSubscriptionAgreedQuote` accepts an optional complete `fallbackContext` from the host. A live context wins as a whole. Without either, the default subscription context uses the requested cadence and an empty list of promo codes.

Migration: No action required. Supply only trusted subscription context when opting into the fallback.

An automatic renewal with a prepared payment attempt now returns
`awaiting_provider` when the original payment channel is unavailable.
Restore that channel to reconcile the original attempt on a later run.

Settlement reads now require an active activation record before counting a
subscription purchase. They reject malformed typed refund evidence and include
verified native sandbox renewals in test reports. Repeat affected reads to
refresh saved totals.

Migration: Grant the dedicated reporting role read access to
`subscription_renewal_outcomes` before updating the reader. No schema change
is required.

The PostgreSQL reconciliation reader can match cumulative and incremental
refunds against complete statements, distinguish confirmed zero from missing
coverage, and report disputes and refund allocations separately.
The card adapter now retains signed mode and account scope for new disputes.
Existing events without scope are not backfilled.

Migration: Existing settlement reads are unchanged. To opt in, grant the
dedicated reporting role read access to payment provider transitions and
order refund requests. Configure a trusted statement source for exact totals.
See the orders guide. No schema change is required.

Native subscription hosts can use `admitStockWaitShipment` to create the
shipment and resume a paid stock wait in one transaction. `stockWaitTimeline`
summarizes an operator case and suggests the next check.

## [1.14.0]

- Publishable on the npm `latest` dist-tag as `1.14.0`, from tag
  `openlup-platform-v1.14.0`.

- Add `@experimental` `createDeclarativeHttpScheduler`, `createPollingWorker`, `ScheduledJobFencing` (`"outer_lease"` / `"self_fenced"` enforcement), `{ preserveOutcome: true }` on `scheduledJobsFromContribution`, `SCHEDULER_CAPABILITIES` / `resolveSchedulerCapability` in `@openlup/platform/kernel`, extended `createScheduledJobHttpEntry` options (`resolveInvocation`, `timeoutMs`, `backstop.readState`), and `createManagedJobRunV3Calls` / `{ protocol: "v2" | "v3" }` in `@openlup/platform/job-ledger`, while defaulting `createNodeHost` scheduler timezone to `"UTC"`.
- Preserve 100% SemVer 1.x behavior and signatures for `createVercelScheduler`, `authorizeCron`, `PLATFORM_BUNDLE_DESCRIPTORS`, `scheduledJobsFromContribution` (default 1-arg form), `createManagedJobRunCalls().finishJobRunV3` (`Promise<void>`), and default `createSupabasePlatformJobRunLedger` calls.

Migration: None; additive TypeScript runtime and port capabilities using existing v2/v3 job-run ledger RPCs.

Use `openlup verify --app ./verification-input.ts --checkout checkout.json --json`
to check an example purchase against matching package versions, installed capabilities, observed
bindings and matching storefront proofs. Existing calls without a selection
keep their previous verification scope. Pass the same checkout goal and trusted
observations to `evaluateStorefrontPublishGate` to require its complete proof set.

An opt-in `schemaVersion: 2` checkout goal verifies a local sandbox selection
with keyed one-time and subscription lines. It requires a matching host
observation, buyer review and PostgreSQL evidence. A mixed order also needs
two settled renewals matching the recurring subset. Install the additive
purchase selection migration before enabling the sample. Existing v1 orders
retain their original interpretation and replay.

When reporting an accepted checkout selection, include the configuration,
lines and any selected cadence. A generic acceptance flag cannot confirm a
different cart. One-time verification checks host acceptance and the required
flows. It does not certify settlement of that exact cart.

Migration: Existing 1.x v1 checkouts remain compatible without changes; stores enabling v2 mixed-order or purchase-selection flows must apply `20261207140011_checkout_purchase_selection.sql` first.

- Add `@experimental` domain `StoreJobDefinition` builders on `@openlup/platform/composition` (`createOutboxDispatchStoreJob`, `createSubscriptionRenewalStoreJob`, `createSubscriptionCareStoreJob`, `createCheckoutRecoveryStoreJob`, `createPromotionClaimSweepStoreJob`, `createPlatformWatchdogStoreJob`, `createJobRunsPruneStoreJob`, `createCustomerDiagnosticPruneStoreJob`, `createEmailHealthWatchdogStoreJob`, `assertHostBudgetMargin`) enforcing single lease ownership, 2s host margins, SQL gap constraints, and 6-fact `policyRefs`, plus additive optional `scheduleId` on `createSubscriptionContribution`.
- Add `@experimental` dunning retry attempt separation helpers (`buildDunningRetryAttemptKeys`, `classifyDunningRetryPrepareTransition`) on `@openlup/platform/subscriptions`.

Migration: No breaking change for existing 1.x `@openlup/platform/composition` or `@openlup/platform/subscriptions` consumers.

Use `activateNativePurchaseGroups` from `@openlup/platform/subscriptions` for
native sandbox orders with several renewal intervals. The first payment,
consent and delivery are shared. Retry registered groups by order ID with
`resumeNativePurchaseGroups`. Existing single-plan integrations keep their
activation function.

Use `orderPurchaseLines` from `@openlup/platform/account-support` to read
the accepted lines from order metadata. For independent renewals,
`AccountOrderSummary.purchaseLines` includes the original `cadenceDays` on
each subscription line. One-time lines and single-plan orders omit it.

Migration: Apply `20261207140014_subscription_purchase_groups.sql`,
`20261207140015_group_delivery_alignment.sql` and
`20261207140016_group_destinations.sql` in order before upgrading readers
and workers, even with new sales disabled. Upgrade every renewal worker
before offering independent intervals. Keep the new readers and workers
when disabling new sales. A simulated group refund only records evidence
in the sandbox.

- Add the `@experimental` `platform_job_runs_prune` migration (`20261207140009_job_run_ledger_prune.sql`) and owner-only `platform_runtime_identity` + `platform_runtime_identity_matches` migration (`20261207140010_platform_runtime_identity.sql`), mirrored into `@openlup/platform/sql` alongside the paired managed forward `20261207140008_managed_job_ledger_fence_prune_identity.sql` (which also pins lease-token fencing and trailing `pg_temp` search paths on managed `platform_finish_job_run` / `_v2` / `_v3`).
- Add `@experimental` helpers on `@openlup/platform/job-ledger`: `JOB_RUN_LEDGER_PRUNE_SQL_URL` (appended as the 4th `JOB_RUN_LEDGER_MIGRATIONS` entry), `prunePostgresJobRuns`, `pruneManagedJobRuns`, `checkPostgresRuntimeIdentity`, and `checkManagedRuntimeIdentity`, while keeping all 1.x ledger interfaces and defaults unchanged.

Migration: Existing 1.x callers need no change. Adopters must apply `20261207140009_job_run_ledger_prune.sql` + `20261207140010_platform_runtime_identity.sql` (or `20261207140008_managed_job_ledger_fence_prune_identity.sql`) first.

- Add `@experimental` versioned `v4` job-ledger migrations (`20261207140017_job_ledger_v4_controls_receipts.sql` and managed `20261207140018_managed_job_ledger_v4_controls_receipts.sql`) enforcing `paused_until` on `v2`/`v3`/`v4`, operator-only pause override, `min_interval_seconds`, auto-reverting `base_runtime_config` + `override_runtime_config` overrides, owner-only `platform_job_config_receipts`, and TypeScript adapters/helpers (`JOB_RUN_LEDGER_V4_SQL_URL`, `protocol: "v4"`, `createManagedJobRunV4Calls`, `computeJobConfigPatchDigest`, `readPostgresJobConfig`/`readManagedJobConfig`, `applyPostgresJobConfig`/`applyManagedJobConfig`, `readPostgresJobConfigReceipt`/`readManagedJobConfigReceipt`).

Migration: Apply `db/platform/migrations/20261207140017_job_ledger_v4_controls_receipts.sql` (or `supabase/migrations/20261207140018_managed_job_ledger_v4_controls_receipts.sql`) before invoking `protocol: "v4"` or the `platform_control_*_job_*` RPC helpers.

- Add the packaged `jobs-catalog.json` artifact covering all nine domain background-job builders (`outbox-dispatch`, `subscription-renewal`, `subscription-care`, `checkout-recovery`, `promotion-claim-sweep`, `platform-watchdog`, `platform-job-runs-prune`, `customer-diagnostic-prune`, `email-health-watchdog`) with default schedules, fencing modes, constraints, and 6-fact `policyRefs`.
- Add the experimental read-only `openlup jobs list|show|explain|doctor` CLI subcommands (`@openlup/platform`) for offline catalog discovery, alias lookup, diagnostic explanation, and `--app` composition health inspection.

Migration: No breaking change for existing 1.x `@openlup/platform` consumers or CLI invocations.

- Add `@experimental` operator change-control subcommands `openlup jobs diff`, `openlup jobs apply`, and `openlup jobs receipt` (`packages/platform/src/lifecycle/openlup-cli/jobsControl.mjs` wired through `jobs.mjs`) with single-instance `--app` resolution, `--approve-digest` binding to canonical `computeJobConfigPatchDigest` payloads, critical-job and `codeLocked` refusal guards, required `--ttl` or `--permanent-base` on runtime config edits, `--dry-run` rollback, `--export-sql`, and receipt recovery.
- Add `@experimental` content-hash CAS (`--expected-digest <sha256|absent>`) and absent-row atomic `INSERT ... ON CONFLICT DO NOTHING` / advisory-locked RPC semantics to `openlup settings apply` and `SettingsHost.apply` (`--export-sql --expected-digest absent` emits a concurrency-safe absent guard), plus `digest` output on `openlup settings diff` `override` observations.
- Add opt-in `policyAuthority?: 'repo' | 'database'` (default `'repo'`) to `examples/neutral-store/` installation seeding, startup drift verification, and scheduled renewal cadence configuration so adopters opting into DB-managed policy edits preserve installed settings across restarts and re-installs.

Migration: Apply `db/platform/migrations/20261207140017_job_ledger_v4_controls_receipts.sql` (or `supabase/migrations/20261207140018_managed_job_ledger_v4_controls_receipts.sql`) before running `openlup jobs diff|apply|receipt` against a database. No breaking change for existing 1.x `SettingsHost` callers or `'repo'`-authority starter configurations.

- Add additive migration `20261207140007_outbox_claim_aggregate_batch.sql` defining `public.outbox_claim_aggregate_batch(text,uuid,text[],text[],integer,integer,integer)` (`SECURITY INVOKER`, pinned `pg_catalog, pg_temp` search path, conditional `service_role` execute grant) for bounded single-aggregate outbox claims with per-aggregate ordering and dormant-type preservation.

Migration: Apply `20261207140007_outbox_claim_aggregate_batch.sql` before deploying callers of `public.outbox_claim_aggregate_batch`. Existing `outbox_claim_batch` callers remain unaffected.

Hosts can supply `beforeRenewalCompletion` to `activateNativePurchaseWithRenewal`
to record acceptance against the actual subscription before the renewal
attachment completes. Keep the write idempotent. A retry can repeat it when
the first acknowledgement was lost.

Use the optional `initialPurchaseIssue` check on `createNativeSubscriptionBinding`
to defer a fresh charge while the original purchase is under review. Return a
safe reason code or `null`. Keep reconciliation available for prepared attempts.

Use `createPostgresCommerceSettlementReadPort` from
`@openlup/platform/commerce/server/postgres` on a dedicated reporting connection
to reconcile up to 100 orders with payment evidence. See Orders for coverage
and account selection. Unknown refund amounts remain explicit.

Tax adapters retain coverage for free shipping while omitting zero-basis shipping
tax positions. Native checkout can require a verified absence of an acquisition
campaign when the trusted host has disabled the initial offer.

Migration: Apply `20261207140021_tax_calculation_posting.sql` before deploying
the updated starter. This adds a service-only read for recovering tax posting
references on replay. Existing calculations and orders stay unchanged.

Harden native commerce, delivery-alignment, and job-ledger SQL routines:

- Fix `subscription_write_purchase_group` so bundle rows set `is_addon = false`
  and non-bundle rows aggregate `bool_or((p->>'isAddon')::boolean)` instead of
  failing with `21000` on Hamilton price-split SKUs.
- Update `catalog_bound_obligations_v2` to validate single-attachment editable
  virtual bundle templates against `subscription_renewal_term_lines` without
  falsely marking them `'unknown'`.
- Add partial index `idx_platform_job_runs_prune_keep` and precompute per-job
  latest `success`/`failed` run protection once in `platform_job_runs_prune`.
- Guard `subscription_purchase_group_links` calls in
  `subscription_delivery_alignment_open_exception_case` and
  `subscription_delivery_alignment_on_delivery` with `has_function_privilege`.
- Fall back to quantity/equal shipping weights on 0-minor items in
  `payment_order_refund_positions` and coalesce `jsonb_agg` so `positions` is
  never `NULL`.
- Lock `subscriptions` before `commerce_orders` and guard bundle
  `subscription_lines` insertion in `subscription_complete_renewal_attachment`.
- Handle active and released `fulfillment_exception` holds in
  `subscription_delivery_alignment_on_group_activation` while preserving the
  monotonic cycle clamp.
- Enforce `read committed` isolation and cap `lock_timeout` at `50ms` in
  `subscription_edit_bundle_template`.
- Read active row count and identity fields in a single statement in
  `platform_runtime_identity_matches`.

Migration: Apply `20261207140019_stab_1_14_commerce_and_job_ledger_hardening.sql`
after `20261207140017_job_ledger_v4_controls_receipts.sql` on native hosts (and
apply `supabase/migrations/20261207140020_managed_job_ledger_prune_and_finish_v3.sql`
after `20261207140018_managed_job_ledger_v4_controls_receipts.sql` on managed hosts).

Harden commerce restore, bundle subscription editing, group price-list resolution,
delivery-alignment precedence, and rolling-upgrade order history reads:

- Guard `createPostgresPackageEditor` and `createPostgresSizedEditor` against
  editing subscriptions backed by a `bundle_template`, mapping
  `subscription_edit_bundle_not_allowed` to HTTP 409 conflict in both preview
  and apply phases.
- Fall through to `catalog_facts_v1` in `resolveNativePurchasePriceList` for
  v1 groups inside mixed v1/v2 multi-interval orders.
- Rank `manual_review` ahead of `protected` in `readDeliveryAlignment` so a
  protected sibling never masks a manual-review case on shared multi-group parcels.
- Guard `public.payment_order_refunds` in `createPostgresCustomerOrderHistoryReadStore`
  against SQL `42883` during rolling upgrades.
- Filter misconfigured choice bundles in `listCheckoutBundles`, validate
  `editWindowHours` and warn on unresolved group price lists in
  `nativePurchaseGroups`, group `readEffectiveBundles` feed rows by bundle ID,
  and document `bundlePricing[].priceReference` input-shape semantics.

Migration: None required.

- Fix `@openlup/platform/composition` multi-population `composeStoreJobs` identity and target resolution (`instanceKey` primary with unambiguous `definitionId` shorthand, rejecting ambiguous `definitionId`, unincluded `overrides`/`replace`/`locked` targets, and duplicate alias-resolved targets), scope `createSubscriptionRenewalStoreJob`'s default `subscriptions-renewal` alias to `population === "default"`, ignore database `activeOverride` values on `codeLocked` entries in `projectStoreJobsDeployment`, emit `cron_cadence_unsupported` in `projectCronManifest` and `evaluateJobHealth` when non-divisor cadences fall back to `"* * * * *"`, reject `NaN`/negative numeric observations, pass `ScheduledJobContext` through all 9 domain builders (stopping prune loops on `signal.aborted`), reuse `prunePostgresJobRuns`, gate `min_host_margin_seconds` on `marginSeconds >= 1`, and enforce `lease` exclusion on `createPlatformWatchdogStoreJob`.
- Fix `@openlup/platform/scheduler` (`summaryFromPreservedOutcome` unwrapping plain-object `OutboxScheduleResult.detail`, `createPollingWorker` `try/catch` callback isolation + `unrefTimers`, `createScheduledJobHttpEntry` `onError` isolation + bounded `backstop.readState()` deadline), `@openlup/platform/lifecycle` (`evaluateBackgroundWorkPublishGate` deduplicated `durationByTier`, missing-duration check under `maxDurationMsByTier`, and `negativeControlPassed === true` filtering for `requiredEffects`), and `@openlup/platform/job-ledger` (export `PLATFORM_RUNTIME_IDENTITY_SQL_URL` and include `20261207140010_platform_runtime_identity` in `JOB_RUN_LEDGER_MIGRATIONS`).

Migration: None required.

Harden `openlup jobs`: support colon-suffixed error lookup in `jobs explain`, cover all `BackgroundWorkPublishGateFinding` and missing composition/scheduler diagnostic codes, reject disallowed flags per subcommand with exit `64`, and catch evaluation errors in `jobs doctor` with structured `exitCode: 74` output.

Migration: None required.

- Add `@experimental` store background-job composition and projection APIs on `@openlup/platform/composition`: `composeStoreJobs`, `projectStoreJobsDeployment`, `projectCronManifest`, and `evaluateJobHealth`, keeping `definitionDigest` static and independent of `asOf` timestamps and code build IDs (`codeIdentityDigest`), preserving migrated aliases and shared effects without invoking handlers.
- Add `@experimental` `@openlup/platform/lifecycle` background-work publish gate APIs: `parseBackgroundWorkVerdict` and `evaluateBackgroundWorkPublishGate` (evaluating store/build/config digests, CI provenance, tier-bound observers, negative controls, required effects, and separate per-tier duration budgets without importing composition or scheduler modules).

Migration: No breaking change for existing 1.x `@openlup/platform/composition` or `@openlup/platform/lifecycle` consumers.

Use `resolveCheckoutBundles` from `@openlup/platform/catalog` to expand each
eligible box into priced physical positions. Retain the purchase keys and
allocations through order placement, reservation and renewal. Use
`createPostgresOrderRefunds` from `@openlup/platform/payments` to reserve
paid positions and reconcile verified provider events before posting tax
corrections.

Migration: Apply `20261207140012_checkout_bundles.sql` and
`20261207140013_order_refunds.sql` in order before deploying account and
operator readers, even with bundle sales disabled. Upgrade renewal workers
before enabling sales. Original SKU-only calls need no new options. For virtual boxes,
pass the expanded keyed lines and server-only `bundlePricing` to the quote
port. Preserve the original and expanded selections in the accepted snapshot.
Keep the optional `vatAllocation` field on a bundle quote so validators use
the same rounding as the invoice. The fixed composition feed excludes
choice offers. Use `listCheckoutBundles` to discover their groups and
pricing rules.

## [1.13.0]

- Publishable on the npm `latest` dist-tag as `1.13.0`, from tag
  `openlup-platform-v1.13.0`.

- `@openlup/platform/lifecycle`: Added `@experimental` storefront client DX guardrails (`createStorefrontEslintConfig` and associated types) for flagging accidental server/database/host/Node imports (`require()`, `import = require()`, dynamic `import(expr)`, Node environment reads), direct `/api/actions/*` `fetch()`/`Request`/`sendBeacon` calls, and minor-unit monetary arithmetic (`* 100`, `/ 100`, `* 0.01`, `/ 0.01`) across `.ts`/`.tsx`/`.js`/`.jsx`/`.mjs`/`.mts`, while permitting `React.lazy`, third-party UI libraries, and ordinary UI math.

Migration: None required; all additions to `@openlup/platform/lifecycle` are additive `@experimental` exports.

- `@openlup/platform/payments` & `@openlup/platform/subscriptions`: Added `PaymentReadbackDiagnostic`, optional `PaymentReadbackEnvelope.diagnostic`, and `PaymentReadbackPort.read(..., { includeDiagnostic })`, plus widened `GovernedSubscriptionPolicyErrorCode` with `"subscription_disclosure_mismatch"` and added server-side expected disclosure text verification options to `assertSubscriptionDisclosure`.
- `@openlup/platform/storefront`: Updated `createQuoteSession` (require recurring consent whenever `recurringTotal` or `disclosures` are present regardless of `mode`, accept `tax_calculated_at_address`, and bound `validUntil === null` to a 15-minute session TTL), `evaluateSubscriptionActionAvailability` (fail closed on `skip` when `nowMs === null`, require `paymentMethodChargeable` before allowing `resume`), and `formatAmount` (derive default currency fraction digits cleanly even on invalid locale strings such as `JPY`/`KWD`).

Migration: Backward-compatible for callers; exhaustive switches over `GovernedSubscriptionPolicyErrorCode` should handle `"subscription_disclosure_mismatch"`.

- Native renewal retry scheduling shares one bounded batch between due retries, prepared-attempt readbacks and retained failure handoffs. If the batch has fewer slots than eligible work types, the leading type rotates across runs. A readback is reserved for its exact generation and provider attempts are correlated to the stored request before observation. The neutral starter's opt-in renewal diagnostics distinguish stalled work from an idle or disabled run without exposing provider payloads.

Migration: Apply the new native subscription retry queue forward before starting the updated renewal worker. Existing payment, retry and recovery receipts are unchanged. An older worker can still use the migrated schema after rollback.

- Native starter package edits acquire the same command-key lock as lifecycle commands before locking the subscription. A completed edit replays under verified ownership even after the active offer switches to the sized editor.
- The optional PostgreSQL apply scope in `createOfferDispatchedSubscriptionEditor` keeps ownership, historical receipt replay and new edit admission on one transaction. Existing non-PostgreSQL or custom dispatcher bindings can keep their existing composition.
- The experimental `pausePostgresSubscriptionAfterExhaustion` operation lets an authorized adoption host opt into pausing after the current native renewal exhausts its three-rung retry schedule. Existing renewal and dunning behavior stays in effect unless the host calls it.

- Escalate crashed or structurally unrecoverable prepared retry attempts past
  the configured timeout out of the 30-second readback loop with an explicit
  actionable status (`prepared_timeout_escalated`) and callback alert, while
  preserving `prepared` as an irreversible dispatch fence.
- Bound stock-wait candidate selection and stale-case cleanup cursor scans with
  `LIMIT`, and restrict scheduled renewal provider method loading to due
  subscriptions and active retry/stock-wait obligations.

Migration: Apply `20261207140006_subscription_retry_prepared_escalation_and_stock_wait_bounds.sql`
before starting the updated native subscription job.

- Bound native renewal stock-wait selection and stale-case cleanup by the
  configured batch size on each pass. A busy wait is left eligible for a later
  run so other stock waits and normal due renewals can progress.

Migration: Apply `20261207140005_subscription_stock_wait_job_limits.sql` before
starting the updated native subscription job.

## [1.12.0]

- Publishable on the npm `latest` dist-tag as `1.12.0`, from tag
  `openlup-platform-v1.12.0`.

- Promote `@openlup/platform/storefront` display-amount (`DisplayAmount`, `toDisplayAmount`, `displayAmountSchema`, `formatAmount`, `formatDecimalAmount`, `toReportingNumber`), quote (`QuoteView`, `projectQuoteView`, `quoteViewSchema`, `QuoteDisclosure`, `QuoteDisclosureKind`, `QuoteNotAcceptableReason`, `createQuoteSession`, `QuoteSession`, `QuoteSessionBindings`, `QuoteSessionSnapshot`), and subscription action availability (`evaluateSubscriptionActionAvailability`, `subscriptionFactsSchema`, `SubscriptionFacts`, `SubscriptionActionPolicy`, `SubscriptionActionAvailability`, `SubscriptionLifecycleStatus`, `SubscriptionActionName`) exports, along with `productWithOffersLd` (`ProductOfferFacts`, `UnitPriceSpecificationLd`, `ProductOfferLd`) in `@openlup/platform/marketing`, from experimental to stable.

Migration: None required; existing imports and call sites remain source- and runtime-compatible.

- `@openlup/platform`: Added `openlup settings diff`, CLI-only `openlup settings apply` (`--dry-run`, `--expected-revision`, and `--export-sql --rail native|managed`), `--database-url-file <path>`, and `openlup settings check --all-configurations` backed by a unified 19-key installed-settings registry with `pg_catalog` rail probing, `FOR UPDATE` + revision-reuse/CAS guards, savepoint-isolated `diff` reads, and kill-switch protection (`operational_control_forbidden`), while keeping `openlup settings mcp` strictly read-only. Added `@experimental` type export `SettingWriter` (`@openlup/platform/operations/server`), plus six documented refusal codes.

Migration: All `@openlup/platform/operations/server` additions (`SettingWriter`, `writers`, `diff`, `apply`, `--database-url-file`, and `check --all-configurations`) are backward-compatible; existing `runSettingsCommand` and `SettingsAppBindings` callers require no code changes (`Before: import type { SettingDescriptor } from "../contracts/settings.js";` -> `After: import type { SettingDescriptor, SettingRefusal } from "../contracts/settings.js";` in `operations-server.api.md`).

- `@openlup/platform`: Added `@experimental` settings binding helpers `defineAppSetting` and `bindInstalledSettings` (`@openlup/platform/operations/server`), added `@experimental` `taxDeferralCapMs` override on `AutomaticRenewalRunDeps` (`@openlup/platform/subscriptions`), widened `SubscriptionSaveOfferPresentation` pause presets with `"2_months"` (`@openlup/platform/subscriptions/contracts` and `createPostgresSubscriptionSaveOfferAcceptor`), and catalogued `subscriptions.renewalTaxDeferralCapHours` and `identity.operatorInvitationTtlSeconds` in `settings-catalog.json`.

Migration: All additions are backward-compatible. Consumers switching exhaustively over `SubscriptionSaveOfferPresentation` `pausePreset` (`Before: "2_weeks" | "1_month" | "indefinite"`; `After: "2_weeks" | "1_month" | "2_months" | "indefinite"`) should handle `"2_months"` (`{ unit: "days", value: 61 }`); existing `AutomaticRenewalRunDeps` and `SettingsAppBindings` callers require no changes.

- Admit optional declared channel widths alongside tier-required widths when
  evaluating storefront readiness verdicts in `evaluateStorefrontFlow`, while
  keeping unsupported widths refused and preserving planted-defect reporting for
  admitted optional widths.

Migration: None required; existing `postgres_sandbox` verdict sets continue to
require `1280px`, and supplying additional `320px` verdicts now validates cleanly
without spurious width-incompatibility findings.

- Add the experimental `evaluateStorefrontPublishGate` verifier on
  `@openlup/platform/lifecycle` to evaluate externally collected browser
  proof verdicts against expected build digests, `ci` build provenance,
  default zero-adapter observation, and package-owned database observers.

Migration: None. Additive experimental export `evaluateStorefrontPublishGate`
plus its input, finding, and report types on `@openlup/platform/lifecycle`.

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

## [1.4.0]

- Publishable on the npm `latest` dist-tag as `1.4.0`, from tag
  `openlup-platform-v1.4.0`.

- @openlup/platform size growth: The native PostgreSQL catalogue adds migration forwards, and the package adds runtime and declarations for catalogue lifecycle, commerce destinations and new adapter subpaths.

Eleven acquisition and partner acquisition definer functions now pin `pg_temp` last on their search path.

Added `@openlup/platform/adapter-kit` (`experimental` rail) exporting shared zero-dependency provider adapter primitives: `createHardenedFetch`, `createOAuth2TokenManager`, `parseRetryAfter`, `createRetryAfterCooldown`, `verifyHmacSha256`, `verifyHardenedStandardWebhook`, and `verifyEd25519Signature`.

- Managed renewal reporting can classify prepared, acknowledged and settled payment attempts independently of the legacy cycle result.
- Managed operator support can opt into up to three attempts for rolled-back subscription actions and recovery commands on returned PostgreSQL `40P01`.
- Watchdog ledger adapters can batch up to four already-admitted alert observations over their existing store transition.

Adds partial indexes for active `public.outbox_events`
rows and consolidates `recordLabel` (`createPostgresFulfillmentShipmentSpinePort`)
and `upsertAddress` (`createPostgresCustomerSavedAddressPort`) into single-round-trip
atomic PostgreSQL RPCs (`public.fulfillment_record_label_atomic` and
`public.customer_saved_address_upsert_atomic`).

Migration: apply the two additive native forwards
`20261124100000_outbox_active_partial_indexes.sql` and
`20261124110000_shipment_label_and_address_upsert_atomic.sql` before deploying
the updated `@openlup/platform` package. Historical per-step idempotency keys are
preserved, and failed `upsertAddress` or `recordLabel` calls now roll back
atomically instead of leaving partial commits.

- Added the experimental `readPostgresCatalogActivationReadiness` catalogue export. It reads activation readiness for published SKUs after any in-flight publication; SQL decides price readiness and installed rules add other reasons afterwards.
- Apply the complete catalogue through `20261124140000_catalog_publication_readiness.sql` before calling the reader.

The governed offer membership reader adds a private `admission_issue` mode that returns authenticated issue evidence for one offer. Earlier modes, grants and the TypeScript reader are unchanged.

Native PostgreSQL installations retain and validate owner-stamped catalogue drafts and their companion rows. Connected-store restore refuses captures containing stamped drafts or their marked draft-created events. Governed checkout writes remain closed.

- Add opt-in native catalogue drafts v4 and governed publication readback v3. Withdrawal closes both fresh-sale channels while retaining SKU facts and offer memberships. A parent-only restore leaves its SKUs unavailable for fresh sales.
- Select governed drafts at genesis. A predecessor without certified lifecycle state needs explicit adoption. Archive is refused until the commerce barrier is available.

Migration: Install the complete native migration catalogue before composing the
v4 draft handler and store. Keep existing v3 compositions for previously
issued lineages. Consumers of the experimental publication result can branch on
`schemaVersion` to recover original v2 or governed v3 receipts.
Hosts should stop sending the removed experimental `CatalogPublicationEvidence.lifecycle.skus[].demandPolicyRef` field.

Use the experimental `catalogInternalGtin` export from `@openlup/platform/catalog`
to assign a store-local trade identifier to a SKU without a globally assigned GTIN.
Product JSON-LD omits 13-digit restricted-circulation numbers with prefixes
`02`, `04` and `20`–`29` from `gtin13`.

Native base and promoted legacy drafts take the same catalogue locks.
`public.catalog_admission_check_legacy_draft` ignores its last argument, so a
direct call with `false` or `NULL` now takes write-transaction row locks and
refuses in a read-only transaction with `25006`. A fresh promoted draft now
takes these locks before validating its money. Its `SHARE` lock waits while a
publication holds the catalogue fence. A wait that exceeds the caller's
`lock_timeout` returns `55P03`. After a completed wait at `READ COMMITTED`, a
draft whose demand the publication made governed returns `55000` before money
validation. At `REPEATABLE READ`, the stale product-row guard returns `40001`.
Only the publisher uses `NOWAIT`, and its fence returns `55P03` while a fresh
draft holds the lock. Exact replay and uncontended results are unchanged.

Migration: Apply the native forward
`20261125120000_catalog_legacy_draft_fixed_locks.sql`. It changes no grant,
table or TypeScript caller. Retry a `40001` draft in a new transaction.

### Readiness with verified native orders

Price Setup and Publish can evaluate readiness with verified native one-time orders, including undiscounted orders with free shipping, and activated initial subscription orders with standalone acquisition terms under offer policy v2. Both require direct sandbox capture and matching checkout evidence. A claim-bearing refusal can clear when you complete an eligible pending activation or restore a valid, unambiguous acquisition schedule with the same source definition. Other hard refusals clear only after the blocking order ages past the inclusive 24-hour window.

Migration: Apply the native forward `20261128010000_catalog_order_checkout_protection.sql`.

Native publication applies fresh basis-aware price edits atomically with issuance. Advisory assessment and dormant locked readback share the owner-only decision. Prepare wiring, its read-only snapshot, and runtime grants follow in a later change.

Issuance and locked readback require `READ COMMITTED READ WRITE`. A SKU gaining an effective selling mode or its first admitted offer requires a fresh edit.

The recorder checks receipts against the approved settlement context and locked price history. If a receipt's current entry changed or expired, reload the effective price and submit a fresh edit.

- Fresh native gross base-price edits require an inclusive price list. Use an effective inclusive list for v1 and replay previously completed edits with their original command keys. There is no application or configuration migration for existing gross lists.

- Added forward migration `20261124170000_catalog_publication_commit_perf.sql` building on `20261124160000_catalog_canonical_ascii_order.sql`: inlines leaf scalars, empty containers, and one level of flat pure-ASCII child objects in `public.catalog_publication_canonical(jsonb,integer)` while confining the numeric-overflow subtransaction to the number branch, and adds a single-pass fast path with `jsonb_path_query` fallback to `public.catalog_publication_carriers_valid(jsonb,uuid)`. Preserves canonical wire output, depth and prototype guards, carrier validation, and `search_path = pg_catalog, public, pg_temp`.
- Apply the platform migration catalog through `20261124170000_catalog_publication_commit_perf.sql`; no API or caller changes are required.

- Publish retains its readiness and dependency refusal codes. Known failures now include the readiness class as the subject, the `pricing.readiness` path and a fixed message with a repair and recheck. The starter HTTP response adds an issue and includes the class as `reason` for `publication_price_readiness`. Watchdog refusals can include approved failed-job names in the issue when matching run evidence is available. The documented fix text for `catalog_publication_price_readiness` now says to repair the reported issue and retry the same approved request while its draft and head still match, and the fix text for `publication_authority_unavailable` now asks the publication owner to verify the required authority and evidence before retrying.

- Added the experimental `readPostgresCatalogMembershipPage` catalogue export. It reads governed offer memberships and their sealed evidence using one caller-owned statement.
- Apply the complete catalogue through `20261124120000_catalog_publication_reads.sql` before calling the reader.

- Add the experimental `validateTypedSkuAmounts` contract and exact count,
  volume and independent gross diagnostics for a later typed publication path.
  Existing installation and publication continue on the gram path.

### Preserve accepted catalogue identity through commerce and transfer

Native owner transactions can retain accepted SKU references on orders, edits
and subscription templates. Renewals retain those references beside their
existing pricing snapshots. The archive census reports outstanding obligations
and incomplete evidence while archive remains unavailable.

Migration: connected-store restore admits only the target's current inventory.
An earlier capture or a source whose column was dropped or retyped is refused
with `schema_conflict`. The remedy is
`capture the source and restore it with the same OpenLup version on a pristine target of the same profile; upgrade the source within its installed profile first if it is older`.
If no such target can be provisioned, connected-store restore is unavailable for that pair.

### Add a bounded owner lock hook to the native admission fence

The catalogue testing fence accepts an optional `prelock` callback for owner
locks before receipt and catalogue acquisition. Read and authenticate replay
after the visibility probe. Confirmed contention, visibility changes and budget
expiry direct callers to retry with the same key. Infrastructure failures
direct callers to the native binding, connection, privileges and migrations.

On fence expiry the writer is discarded. The fence key is released within the
fence budget plus 50 ms plus two writer round trips. Writer latency delays
delivery of the timeout settings and the lock request. In the no-injected-latency
witness the bound is budget plus 50 ms.

When upgrading a call without a hook, pass an integer budget of 1 to
2147483647 milliseconds covering the whole pre-read phase. The fence snapshots
its input and options at entry. Update fake drivers and trace assertions for
guarded writer queries, timeout capture and restoration, and the probe's
remaining allowance. Handle the existing same-key retry and checklist hints
and the `40001` visibility refusal.

### Guard selected catalogue reads during checkout

The private native checkout fence holds catalogue, price and exact-client guards
through the transaction. Fresh governed purchases remain unavailable.

Native migration admission recognizes a later guarded checkout-owner EXECUTE grant for three issued catalogue routines. Both qualified PostgreSQL installers validate the host login and project its routine grants after the guarded unit commits.

Adds `openlup catalogue project --trusted-packs` for explicitly trusted local
catalogue modules. It projects deterministic JSON to an external scratch file and
runs one offline check with the registered content validators. Draft schemas
through v3 check supplied draft data and operation and price shape.
Finding pointers for v1 dimensions now resolve in the saved subject.

Migration: Existing `catalogue check --packs` invocations still read inert JSON.
Use the reported replay command to inspect the scratch subject without loading
application code. Installed rules, price execution and publication require
separate evidence.

### Handle typed catalogue definition install refusals

`installCatalogDefinitions` and `withCatalogPublicationRules` now report named
domain refusals as `CatalogDefinitionInstallError` from the experimental
`@openlup/platform/catalog` entry. Check the class and use its `code`, `path`,
`observed`, `causeText`, `fix` and `recheck` fields. Migrate catches that inspect
SQLSTATE, driver messages, DETAIL, the former SQL `issue` or publication
diagnostics. The operational isolation error propagates with its original
driver shape. Success signatures and the SQL install authority stay the same.

The installer checks the declaration and manifest before rules verification.
A declaration refusal now always includes the typed `issue` on
`invalid_catalog_pack`, including former bare install-only refusals. Call
`catalogPackInstallIssues` on a bound pack for these findings before writing.

- Catalogue conformance findings show the observed fixture value and report definition issues alongside fixture issues for valid types. Five new advisory codes flag publication and listing limitations without changing the report state or exit code.

Native migration admission recognizes one exact ledger-guarded `EXECUTE` grant for the subscription profile identity lookup. The definition and its `PUBLIC` revoke must already be issued in a hash-pinned native-store forward.

The catalogue publication refusal for non-mass net content now directs authors
to enter the net mass in whole grams and use a quantity variant option for a
labelled volume or count.

The offline catalogue checker names the Prepare codes in its advisories for
missing unit identifiers, legacy draft versions, and non-mass net content.

Catalogue conformance redacts path-like strings and keys in Observed previews.
A pack with findings in its own definition skips fixture evaluation and
trusted validation. If the pack supplies fixtures, the checker reports one
skip advisory. A cross-pack duplicate identity alone still allows fixtures and
trusted validators to run. Fix the local definition findings, then rerun the
same check.

- Qualified-v2 installations can use the catalogue publication login to read governed offer memberships and activation readiness. Apply the complete catalogue through `20261124180000_catalogue_read_grant.sql`. Where provisioned, `service_role` remains supported.

### Add native catalogue purchase admission

The native base and promoted draft owners refuse fresh governed demand with
`catalog_admission_quote_authority_required`. Existing legacy purchase and
authenticated draft replay stay available. Install the complete native
catalogue for the matching runtime. The experimental catalogue assertion
and `quoteDigest` helper check owner evidence. No governed purchase entry
is enabled.

- With `buildCatalogReleaseDraftV3`, publish release, price SKUs, then activate.

- Use `openlup catalogue schema --json` to inspect the installed catalogue authoring schemas, units, limits, caps and refusal fixes. The formatVersion 1 report supports additive changes.

- Added experimental `readPostgresCatalogStorefrontPage` to `@openlup/platform/catalog` for displaying published offer SKUs with current prices. Checkout continues to resolve its own prices.

Declare each variant option once with the experimental `catalogVariantOptions`
helper in `@openlup/platform/catalog`. The offline checker reports the actual
fixture locations for combination issues and advises on unmatched variant
attributes and Platform version ranges.

Migration: Check pack definitions before upgrading. Definition admission,
including registry construction and definition digest calculation, now refuses
axes with mismatched declarations or repeated attribute assignments. This
includes declarations with overlapping choice IDs or units. For example, an
axis with `[a,b]` on its dimension and `[a,c]` on its attribute previously
accepted `a` as an individual option. This release cannot register an installed
type version with either issue. There is no in-place migration. A corrected
new version still leaves the upgrade blocked while the affected version stays
composed. If your pack is affected, stay on the previous release.

### Let the runtime evaluate the checkout abandonment predicate

A forward adds `public.commerce_checkout_abandonment_safe_runtime(uuid)`, which
returns the unchanged `public.commerce_initial_checkout_abandonment_safe(uuid)`
predicate and is executable by `service_role` where that role exists. A
qualified runtime login can then check whether an unpaid initial checkout is
safe to cancel before it asks for the cancellation. The predicate itself keeps
its definition and ACL; PUBLIC, `anon` and `authenticated` cannot execute
either function. Apply the forward with the rest of the catalogue; it needs no
operator action.

- The checkout-attempt migration provides private PostgreSQL admission storage. Native connected-store transfer and the experimental `/portability` utility can preserve the attempt digests and timestamps.

Qualified PostgreSQL installations can record an issued checkout-owner grant while the login is absent. The experimental `applyPlatformCheckoutOwnerGrant` operation lets the definition owner apply it later. Verified checkout permissions are local to the database and leave its canonical inventory unchanged for connected-store restore.

Migration: Ordinary qualified upgrades need no checkout login. Use the [database upgrade handoff](https://github.com/openlup/openlup/blob/openlup-core-v1.4.0/docs/platform/DATA_AND_MIGRATIONS.md#closed-native-store-forwards) to prepare the role, preserve TEMP access and verify the grants on a supported opt-in installation.

### Opt in to native quote composition

The experimental commerce server quote port binds an owned destination, a resolved pricing plan, installed payment limits and the host's native privacy registry. A physical delivery can return `destination_contact_incomplete` at `/destination/contact`. Collect the recipient name and phone, then issue a new destination snapshot. Exclusive recovery verifies the owned destination and its cutoff before reading pinned coverage history. Existing installations can continue using their current quote binding.

- Add experimental native PostgreSQL payment limits with owner installation, revisioned rollback and a restricted active reader.
- Discover `commerce.money_limits.v2` offline. Connected show requires an owner inspection binding and returns `money_limits_reader_unbound` when that binding is absent.

Migration: Apply the native PostgreSQL forward during the normal upgrade. Existing checkout requires no settings changes. To opt in to installed limits, install terms for a qualified rail and bind owner inspection in the settings app.

Published `@openlup/platform/communications/testing` with `runCommunicationsAdapterConformance` (`mode: "full"` egress-admission, canary scanning, and authenticated scripted transport fault certification), `createScriptedCommunicationsFake`, `ScriptedCommunicationsTransportError`, and `createInMemoryEmailTransport`, while keeping `@openlup/platform/communications` backwards-compatible.

Migration: No adopter action is required. `@openlup/platform/communications` continues to export `runCommunicationsAdapterConformance` with backwards-compatible runtime and type signatures (additive optional options and fields); only the internal declaration file relocated from `dist/communications/testing/adapterConformance.d.ts` to `dist/communications/adapterConformance.d.ts`.

- Quote acceptance verifies bounded, canonical v1 envelopes. Existing issuers
  retain their signing bytes and key rotation behavior. Refresh a quote to
  replace a malformed acceptance token.

Conformance finding paths now encode a dotted SKU id as a single escaped token; earlier releases split it at dots.

Seventeen channel and customer self-service definer functions now pin `pg_temp` last on their search path.

Adds JSDoc `@deprecated` notices to legacy 1.x
surfaces scheduled for removal or simplification in 2.0.0: the 11 experimental
payment reference-support exports under provider payment subpaths, the
7-generic `RenewalCyclePolicy` interface, `createFulfillmentCommandLedger`, and
the legacy hosted-bundle default in `DEFAULT_PLATFORM_BUNDLE`.

Migration: no runtime or type changes in 1.x. Existing 1.x replacements
(`PaymentAdapter` / `PaymentProviderRegistry` from `@openlup/platform/payments/contracts`,
`createPaymentProviderRegistry` from `@openlup/platform/payments`,
`createDefaultRenewalCyclePolicy`, `createPostgresFulfillmentDispatchStore`,
and explicit `PLATFORM_BUNDLE`) are already available in 1.x.

Subscriptions bought at a derived price keep their price-list context after
the base price is replaced.

Migration: Apply the derived-subscription-price retired-base forward through
the selected native migration catalogue.

- Preserve the price-list context for purchases that use the derived subscription pricing policy. Subscription editing and starter-offer graduation can use the context after checkout and renewal.

### Validate checkout destination addresses with a host policy

- Use the experimental checkout schema and address policy to admit subdivision,
  normalize postal codes and classify destinations. Discover native issuance
  readiness with `destinationV2Capabilities` and find the host binding through
  the read-only `shipping.addressPolicy` setting. Managed v2 issuance and v2
  saved addresses report unsupported. Existing v1 checkout commands retain
  their address contract.

### Store native checkout destination snapshots

Native installations can retain and verify scoped checkout snapshots with a
24-hour database cutoff. The new experimental identity factories compose
private document and receipt export and erasure with the existing privacy
registry. Connected-store transfer carries the snapshots and current
selections. Checkout issuance remains dormant.

### Experimental native destination port

Native hosts can use `createPostgresDestinationPortV2` on the destinations
server subpath with their own executor. It supports retained reads, exact replay,
rechecks and order binding while preserving the native owner's decisions.
Fresh issuance remains disabled in the host and starter.

### Retain native order destination evidence

Native order and shipment reads use the original verified destination binding.
Privacy erasure clears sealed checkout pins. Checkout issuance remains dormant.

Migration: Apply `20261125130000_commerce_destination_v2_order_bindings.sql`.

### Preserve destination receipt replay and privacy

The native migration adds private destination receipts with a scoped replay key
and an audit record. The native privacy contributor exports subject evidence
and erases its payload while retaining the replay tombstone. Connected-store
capture and restore carry both dispositions. Fresh destination issuance remains
unavailable until its owner is installed.

### Handle native destination snapshot and read refusals

- Check for `outcome: "refused"` in the returned JSON before handling success.
  Roll back any caller-owned snapshot transaction before returning a refusal.
  Direct receipt routines retain their SQL diagnostics.

### Native tax evaluation privacy

Native stores can transfer evaluation rows and compose their privacy obligations.
PostgreSQL refuses a new erasure receipt that lacks `tax-calculations` with
the message `PRIVACY_CONTRIBUTOR_MISSING` and SQLSTATE `55000`. If a guarded
native handler reaches this insert refusal, it returns HTTP 503 with
`PRIVACY_ASSESSMENT_UNAVAILABLE` and the native prerequisite facts.

Migration: Apply the native catalogue that declares `tax-calculations`. Add
`createTaxCalculationPrivacyContributor()` from `@openlup/platform/identity`
to every serving native privacy registry as described in **Export and erasure**
in the **Personal data** guide. Retry the original erasure request after rollout.

Add the experimental `@openlup/platform/tax/stripe` adapter for exclusive tax
quotes and qualified fee-free reporting. Applications supply an account-bound
client, a versioned market pack and read-only callbacks for reporting evidence.
Use `tax.adapter` and `tax.classMap` to discover composition and class mapping.
The tax port also adds a recalculation-probe capability and a comparison helper.

Use `makeStripeTaxRequestDigest` with `StripeTaxRequestBinding` and
`StripeTaxCaptureBinding` to bind the reservation before dispatch. Commit requires
the accepted evidence's `providerLines`, including merchandise lines without tax
assessments. The experimental verifiers check integrity first and give a fixed
remedy and a JSON Pointer for each refusal.

Adds experimental tax calculation contracts, strict document decoding, quote
request preparation and merchant coverage reconciliation.

On the native rail, `public.fulfillment_advance_shipment`
acquires the parent `public.subscriptions` row lock before locking
`public.fulfillment_shipments`, matching the canonical delivery-alignment lock
order (`subscriptions` -> `fulfillment_shipments` -> `subscription_delivery_alignment_cases`)
and preventing `40P01` deadlocks against concurrent renewal admission.

Migration: apply the additive native forward
`20261124090000_fulfillment_advance_shipment_lock_order.sql`. No data rewrite,
privilege change, or TypeScript caller change is required.

### Fence legacy dispatch for destination v2

On native installations, legacy provider-command polling skips parcels bound to destination v2.
Fresh enqueue and submission for those parcels return `destination_adapter_unsupported`.
Use the qualified native dispatch workflow for the original order.
Existing command replay and reconciliation remain available. Upgrades require no operator action.

Installer-owned `public` functions that pin a search path now list `pg_temp` last on every profile. Only the search path changes.

- Install and inspect append-only tax coverage on qualified native PostgreSQL.
  Use the migration-owner installer to record a revision and bind the runtime
  settings reader to the intended installation and account. Connected owner
  transfer preserves the full revision history.

- `readInvoicePaymentEvidence` reports a payment identity refusal from `@openlup/platform/payments/stripe`, `@openlup/platform/payments/tpay`, or a custom reader throwing `PaymentReadbackIdentityMismatch` as `providerStatus: "unknown"` with `providerEvidence.unavailableReason: "provider_payment_identity_mismatch"`.
- If your invoice flow can issue during a provider outage, block issuance on `provider_payment_identity_mismatch`. Outages still report `provider_read_failed`.

Native PostgreSQL job finishes return `false` when the submitted run is no
longer current. The finish marks its own running row `skipped` with
`job_lease_lost` and empty result metadata. Duplicate finishes preserve the
first terminal result.

Migration: Apply the pending forward through the selected native catalogue or
through the existing application migration chain that consumes
`JOB_RUN_LEDGER_MIGRATIONS`. Pre-upgrade checkpoints remain historical records
eligible for selection. The resume guarantee applies to checkpoints written
under the fence.

- Updated `OMS_OPERATIONAL_LADDER` `missing_shipping_address` `sqlPredicate` to `shipping_address_id IS NULL` to match the optimized managed `commerce_oms_admin_list_queue` forward migration.
  If you mirror or byte-seal the `missing_shipping_address` predicate, refresh your copy to `shipping_address_id IS NULL` when you apply the matching managed `commerce_oms_admin_list_queue` forward.

Eliminated a redundant full-catalog SQL read and SHA-256 hash pass in `platformRunner` (`readMigrations` + `readManifest`) and removed redundant re-locking and double `LEDGER_IDENTITY` probes on forward units already holding `SHARE ROW EXCLUSIVE` in `postgresRunner`.

Migration: PUBLIC loses EXECUTE on the base activation entry and commit. Run activation with the qualified runtime login (inherits `service_role`) or the owner login. Custom roles are unsupported because the runner pins function ACLs and qualified installs refuse outside grants. See [operator guidance](https://github.com/openlup/openlup/blob/openlup-core-v1.4.0/docs/platform/DATA_AND_MIGRATIONS.md#native-activation-execute-grants).

- Native acquisition checkout now checks the nested starter marker's second-delivery discount against the selected acquisition terms.

- Native checkout now accepts a subscription quote whose derived price matches
  the effective catalogue base and policy. Generate a fresh server quote and
  retry if the pricing evidence changed.
- This fix adds no refusal code, export or setting. Quotes without
  derived-policy evidence keep the existing price lookup.

Migration: Apply `20261128000000_native_derived_subscription_price.sql` through
the selected native migration catalogue.

### Retry failed fulfillment polling pages

When an item fails, native fulfillment polling keeps the page for the next
acquired polling tick. After three consecutive failures on the same page,
polling advances and records the operator remedy in the failed job run.

### Native erasure receipt coverage

Native erasure retries verify required coverage before returning the original
receipt. An uncovered receipt returns HTTP 503 (`UPSTREAM_UNAVAILABLE`) with
`PRIVACY_RECEIPT_COVERAGE_INCOMPLETE` in `error.details.privacyCode` and these
facts in `error.details`. Here `<owners>` lists the required contributor IDs
with missing coverage, separated by commas.

- `observed` — A prior erasure is missing recorded coverage for the required owners (`<owners>`).
- `cause` — The original receipt and verified owner approvals do not establish their local disposition.
- `fix` — Ask the data privacy owner and contributor owners to reconcile the missing coverage against the original receipt.
- `recheck` — Retry the original erasure request after reconciliation.

Migration: Forward `findErasureReplay` on the held transaction in native store
wrappers, returning the original receipt and its covered contributor IDs.
Update strict clients to accept the coverage refusal and its four facts. Run
`reconcilePostgresPrivacyErasure` in an owner session for each missing contributor
with verified approval for the original receipt, as described in **Reconcile
coverage of a native erasure receipt** in the **Personal data** guide. Retry the
original subject and idempotency key once coverage is complete. Follow
**Rehearse native privacy cutover for each store** before reopening native
privacy traffic.

### Native privacy contributor declaration

Native export and erasure check the installed declaration before processing the
subject. The handler returns HTTP 503 (`UPSTREAM_UNAVAILABLE`) with the refusal
code in `error.details.privacyCode` and four facts in `error.details`.

For `PRIVACY_CONTRIBUTOR_MISSING`, `<owners>` is the comma-separated list of
missing installed contributor IDs.

- `observed` — Required installed owners are absent (`<owners>`).
- `cause` — The installed declaration requires those owners.
- `fix` — Register their working owner ports in the serving composition.
- `recheck` — Retry the original request after rollout.

An unavailable or invalid declaration returns `PRIVACY_ASSESSMENT_UNAVAILABLE`.

- `observed` — Native privacy prerequisites could not be verified.
- `cause` — The native store or its installed declaration or receipt evidence is unavailable or invalid.
- `fix` — Check the native handler and store binding, driver, connection and
  TLS, and CONNECT, schema USAGE and EXECUTE privileges. Ask the installation
  owner to recover the exact declared catalogue and its approved migration
  history or the original verified receipt evidence, as applicable.
- `recheck` — Retry the original request.

Migration: Apply the complete native catalogue for the installation profile.
Declare each new required contributor ID in the ordered migration for its
owner feature. Register every installed contributor in the serving registry.
Forward `readRequiredContributorIds` on the held transaction in native store
wrappers. Update strict clients to accept both codes and all four facts. Follow
**Upgrade native privacy operations** in the **Personal data** guide for
handler binding and cutover.

Adds an optional 3-rung `p_cadence` parameter
(`{"backoffHours":[h1,h2,h3]}`) to `public.payment_provider_result_apply`
(forward `20261124150000_native_provider_retry_cadence.sql`) and optional
`retryCadence?: { readonly backoffHours: readonly number[] }` to
`PostgresPaymentTruthOptions` (`createPostgresProviderPaymentControlPort`),
bringing provider-recorded renewal failure timing into parity with
`subscription_retry_apply_failure` while preserving default `[24, 72, 168]`
timing, immutable receipt replay, and the 3-rung (`retry_attempt >= 4`)
exhaustion invariant.

Migration: Apply `20261124150000_native_provider_retry_cadence.sql` before
passing `retryCadence` to `createPostgresProviderPaymentControlPort`. Existing
callers that omit `retryCadence` continue invoking the 11-argument overload with
default `[24, 72, 168]` hours.

Adds an optional bounded `concurrency` option
(default `1`, max `16`) to `runRenewalBatchRows` and
`createNativeSubscriptionBinding` in `@openlup/platform/subscriptions` so hosts
can overlap provider RTT across normal due renewals within a batch while
preserving deterministic result ordering, per-row error isolation, `55P03`
busy omission, and monotonic cycle advancement.

Migration: No action required. Existing callers keep sequential `concurrency: 1`
execution by default. Passing `concurrency > 1` to
`createNativeSubscriptionBinding` requires a pool-backed executor and fails
closed with `subscription_renewal_concurrency_requires_pool` if given a single
`PoolClient`.

Settings-only reviewed forwards may pin search paths of `acquisition_private` functions and `auth.uid()` installed by OpenLup.
The remaining OpenLup-installed functions now pin `pg_temp` last in `search_path`.

### Plan and validate commerce quote money offline

- Use the experimental pricing functions to rank resolved promotion and delivery
  alternatives, compose the winning money with tax evidence and check a v2
  quote's digests and totals. Shared quote and order types are available from
  the pricing and commerce contracts entries.

Add the experimental `openlup recipe scaffold --domain <domain> --provider <slug> [--dest <dir>] [--force] [--verify] [--json]` subcommand to `@openlup/platform`'s `openlup` CLI for generating schema-valid, recipe-contract-isolated starter provider recipes across all eight supported adapter domains.

Added the experimental Agent-DX `openlup recipe list|show|add|verify` CLI subcommands to the `openlup` bin (`packages/platform/src/lifecycle/openlup.mjs` and `packages/platform/src/lifecycle/recipeCli.mjs`) for discovering, inspecting, copying into `owned/adapters/<domain>/<provider>` with provenance tracking, and offline-verifying (manifest parity, recipe-contract static isolation, `@openlup/platform` SemVer compatibility, and Stages 1–3 Vitest conformance/mount-proof suites) provider recipes.

Migration: Additive CLI subcommand under the existing `openlup` binary; no breaking changes for existing `openlup upgrade`, `verify`, `catalogue`, or `settings` invocations.

### Parcel contact privacy coverage

The `fulfillment-parcel-contacts` contributor advances from `fulfillment.parcel-contacts.v2` to `fulfillment.parcel-contacts.v3`. Its export coverage now explicitly includes parcel contacts projected from retained destination bindings. The existing export shape and contact erasure also cover those parcels.

Native migration admission allows one exact slot that adds a nullable receipt reference and widens the subscription quote preview acceptance CHECK to allow receipt-backed no-ops. The admission requires the issued CHECK preimage and keeps both existing acceptance states valid.

- Added the reserved nullable `price_lists.amount_basis` column with the `price_lists_basis_check` constraint (`tax_inclusive` or `tax_exclusive`). `NULL` keeps the legacy gross basis; no released path reads or writes the column yet.

On the native rail, closed-from-open provenance can
only be set by a guarded close or a native restore.

Migration: apply the additive native forward with the matching connected-store
restore implementation. Existing readers can continue to verify stored policy
tuples. No data rewrite is needed. Use the updated restore implementation for
targets that have applied the forward. An earlier restore implementation
refuses the new INSERT trigger.

Migration: `CATALOG_MIGRATIONS` gains `20261123192000_subscription_price_policy_close_provenance` as its last entry. Code that pins the registry's length or index positions must stop doing so.

Managed divergence design: a managed twin could add the same INSERT guard to
the policy revision table and use a transaction-keyed capability table with
RLS. A trusted restore role could hold the narrow table grants and policies
needed to restore and clear the capability in one transaction. Ordinary
writers would have no capability privileges. The managed rail does not supply
this feature.

`@openlup/platform/pricing/browser` also exports `acquisitionTermsSchema` and `deriveSubscriptionUnitPrice`, the same objects as on `@openlup/platform/pricing`. Browser code should import them from the browser entry. `deriveSubscriptionUnitPrice` is a display estimate; the quote is the amount charged. The module that defines it sets zod to `jitless`, as the server entry does. Tree-shaken production bundles that import only the entry's earlier symbols do not contain that call. Evaluating the whole entry applies the setting, which changes no parse result; that covers dev pre-bundling, unbundled ESM and Node.

- Added experimental `projectPublishedCatalogOfferPage` and `PublishedCatalogOfferPage` to `@openlup/platform/catalog`. The projection carries public presentation, filters attributes against exact installed definition evidence and flags primary identifiers for local use. The raw storefront read distinguishes an unpublished offer with a typed issue.

Native migration admission allows one exact grant of the two catalogue read entry points to the qualified-v2 catalogue publication login when the local migration ledger records the applied authority migration.

Native migration admission allows one exact ledger-guarded `SELECT (amount_basis)` grant on `public.price_lists` to the qualified-v2 catalogue publication login in a dedicated grant-only slot. The column and any basis CHECK must first be issued in an earlier hash-pinned native-store forward.

Native migration admission allows one exact guarded `EXECUTE` grant to the qualified-v2 catalogue publication login for the two price setup wrappers. Both definitions must already be issued in earlier native slots with matching file and definition hashes.

### Bind acceptance to a final v2 quote

- Use experimental server helpers to issue and verify quote acceptance tokens
  bound to a final quote and its all-in presentation, including applicable fees.

The `openlup recipe` messages now name the provider recipe contract instead of an internal decision-record number; the rules are unchanged. The contract is documented in the platform architecture documentation, and the reader guide's provider recipe page summarizes it.

Migration: None; only message wording changed.

- The native schema adds an owner-only renewal destination writer and classifier. The writer has no production caller. Retained order and shipment reads verify renewal documents at their issued scope and use the order's preparation to verify the binding and service.
  Use `documentPurpose` to narrow `DestinationVerifiedReadV2`. Subscription documents return `"subscription"` with null expiry. Checkout documents keep their timestamp, including when inherited by a renewal.
  When retained renewal coordinates differ, recover the original binding from the order's preparation through the authorized order workflow.

Add `memoizeCommerceQuoteCatalogReads` to share one catalog authority read across an offer projection and its quotes.

Migration: Existing callers can retain their current composition. To opt in, create one wrapper per request and pass it to the projection and its quote ports.

Breaking change from Platform 1.3.0. When `cron` is supplied on a `node-cron`
bundle, `createNodeHost().serveNode` defaults to `lockMode: "cluster"`.
Cluster mode refuses with `OPENLUP_E_SCHEDULER_CLUSTER_LOCK_REQUIRED`
before registering timers unless the resolved `AdvisoryLock` declares
`durability: "cluster"`.
Direct `createNodeScheduler` calls default to `lockMode: "process"`.

Migration: Supply a session-affine `AdvisoryLock` declaring `durability: "cluster"` as `advisoryLock`, or set `lockMode: "process"` for an intentional single-instance host whose scheduler profile permits it.

Adds experimental stock-wait reads for operators, operational evidence, and
owned customer accounts. Operators can page through cases, see complete shortage
totals, and distinguish recorded payments from missing intent evidence. The
health check uses current shortage, check time, and persisted notice progress.

Migration: No database changes are required. Bind the server-side reader to
the native or managed subscription graph with a request-authorized executor
that opens one read-only repeatable-read transaction per invocation.

### Compare selected catalogue quotes under the checkout fence

The comparator verifies the issue evidence. Fresh governed purchases remain unavailable.

### Add callback entries and single-row installed policy readers

Added eight `callback` entries (`checkout.offerAdmission`, `shipping.rateResolver`,
`subscriptions.afterRenewal`, `subscriptions.editTermsAdmission`,
`subscriptions.lifecycleCommandAdmission`, `pricing.acquisitionFinancialPolicy`,
`subscriptions.sizedPortionProposal`, `bundles.compositionRules`) and three
`installed` policy entries (`subscription_minimum_base_units`,
`subscription_sized_intro_phase`, `shipping_flat_minor`) to the packaged settings
catalogue, with built-in SQL readers wired in `openlup settings`.

### Point settings catalogue cap and invariant entries to domain guides

Replaced all 47 self-referencing `settings-catalogue.md` links on `cap` and
`invariant` entries with direct links to their owning reader-guide pages.

### Include configuration error details in settings check

When app loading or startup validation fails, `settings check` appends
the error's nonempty, single-line string cause in parentheses when it has at
most 300 characters and contains no control characters. This lets startup
assertions identify which field to edit.

### Improve settings CLI and MCP diagnostics and live-edit reloading

`openlup settings mcp` now runs each tool invocation in a fresh child process
with stdout/console redirected to stderr so on-disk application configuration
edits take effect immediately without restarting the MCP server. Added per-command
`--help` (including `check`, `preview`, and `mcp`), optional `appBindingWarning`
and `partialMatch` fields on `list`, rule `messages` on invalid `check` rows,
distinct remediation when no connected reader is registered, `Default: none`
text formatting, full `preview` input validation before app-key `unsupported`
refusals, and `checkout` search synonyms.

### Clarify `commerce.manualHoldReasons` fixed vocabulary

Updated the `commerce.manualHoldReasons` catalogue entry to state that native
order controls enforce a fixed six-reason hold vocabulary (`payment_not_succeeded`,
`inventory_review`, `risk_review`, `address_review`, `fulfillment_exception`,
`manual_support`) rather than a single manual hold reason.

### Discover fiscal profile inputs in the settings catalogue

Use `show market.fiscalProfile --json` with the starter's settings script to
find the existing fiscal country, tax category, VAT rate, and legal basis
inputs, including how blank values fall back and which inputs the reader refuses.

### Add packaged code settings and multi-row installed readers

Added five packaged `code` settings to the settings catalogue
(`checkout.resumeWindowMinutes`, `inventory.offerLowStockThreshold`,
`catalog.bundleAvailabilityPolicy`, `market.settlementProfile`,
`communications.terminalPayloadRetentionDays`) along with runtime numeric
validation for `resumeWindowMinutes` and `lowStockThreshold` options. Added
multi-row `installed` entries (`pricing.subscriptionPricePolicy`,
`communications.nativeDeliveryControls`) with aggregate SQL readers in
`openlup settings`.

- Settings preview recognizes application settings declared by the selected app and points to `show` and `check` when a preview is unavailable. This refusal is also returned by the settings MCP tool.
- When a settings goal matches no entries, text output suggests changing or omitting the goal.

### Install method expiry warning and promotion claim hold policies

Added `installed` policy entries `payment_method_expiry_warning_days` (default
`30` days, `1..365`) and `promotion_claim_hold_hours` (default `24` hours,
`1..720`) to the packaged settings catalogue, wired their SQL readers in
`openlup settings`, and exported experimental SQL-parity validation, install,
and read helpers from `@openlup/platform/payments` and
`@openlup/platform/promotions`.

Migration: Platform SQL migration
`20261126010000_settings_wave1_method_expiry_and_claim_hold.sql` installs strict
JSONB validators and fail-closed `commerce_settings` readers for both policies,
and updates `public.subscription_method_health_read(uuid)` and
`public.commerce_create_promoted_order_draft_with_outbox(text,jsonb,jsonb,uuid)`
to read the installed thresholds with unchanged 30-day and 24-hour absence
fallbacks and fail-closed `22023` refusals on malformed rows.

### Install subscription retry schedule and payment decline notice timing policies

Promoted `subscriptions.retrySchedule` (`subscription_retry_schedule`, default
`[24, 72, 168]` hours, strictly 3 positive integers `1..2147483647`) and
`payments.declineNoticeTiming` (`payment_decline_notice_timing`, default
`delayMinutes: 3` (`0..1440`) and `linkLifetimeHours: 24` (`1..168`)) from `cap`
to `installed` in the packaged settings catalogue, wired their SQL readers in
`openlup settings`, and exported experimental SQL-parity validation, install,
and read helpers from `@openlup/platform/subscriptions` and
`@openlup/platform/payments`.

Migration: Platform SQL migration
`20261126020000_settings_wave2_retry_schedule_and_decline_timing.sql` installs
strict JSONB validators and fail-closed `commerce_settings` readers for both
policies, updates 3-argument `public.subscription_retry_apply_failure(uuid,text,jsonb)`
to forward `public.subscription_retry_schedule_read()`, and updates 12-argument
`public.payment_provider_result_apply(text,uuid,uuid,text,timestamptz,text,text,text,text,text,text,jsonb)`
to fall back to `public.subscription_retry_schedule_read()` when `p_cadence` is
`NULL` (while preserving explicit `p_cadence` precedence) and to read
`public.payment_decline_notice_timing_read()` for one-time recoverable decline
notices and recovery link expiration.

### Install operator slide max days and edit quote TTL policies

Promoted `account_support_operator_slide_max_days` (default `60` days, integer
`3..365`) and `subscription_edit_quote_ttl_minutes` (default `15` minutes,
integer `1..1440`) as `installed` entries in the packaged settings catalogue,
wired their SQL readers in `openlup settings`, added optional `quoteTtlMinutes`
(default `15`, validated integer `1..1440`) to `PackageEditorOptions` and
`SizedEditorOptions`, and exported experimental SQL-parity validation, install,
and read helpers from `@openlup/platform/account-support` and
`@openlup/platform/subscriptions`.

Migration: Platform SQL migration
`20261126030000_settings_wave3a_operator_slide_and_quote_ttl.sql` installs
strict JSONB validators and fail-closed `commerce_settings` readers for both
policies, updates
`public.customer_support_apply_subscription_action_v1(uuid,uuid,text,jsonb,integer,text,timestamptz)`
to read `public.account_support_operator_slide_max_days_read()`, updates
`public.customer_subscription_preview_bundle_as_actor(uuid,text,jsonb,jsonb,jsonb,integer,integer)`
and
`public.subscription_command_preview(uuid,uuid,text,uuid,text,jsonb,timestamptz)`
to read `public.subscription_edit_quote_ttl_minutes_read()` consistently for
both `quote_hash` and `expires_at` while failing closed on malformed policy rows,
and revokes public execution while granting `EXECUTE` on the helper functions to
`service_role`.

### Install return reasons and payment method preference policies

Promoted `commerce.returnReasons` and `shipping.paymentMethodPreferences` from `cap` to `installed`, added `returnReasonsPolicy` and `paymentMethodPreferencesPolicy` helpers, and extended `CustomerPreferencePolicy` for custom codes.

Migration: Platform SQL migration replaces closed enum `CHECK` constraints with anchored format checks (`^[a-z][a-z0-9_]{1,63}$`), installs `*_validate`/`_read` helpers (`SET search_path = pg_catalog, pg_temp`), and enforces active lists in `commerce_return_request_create_owned` and `customer_preference_save` while preserving historical reads.

### Install subscription reschedule time zone policy

Promoted `subscriptions.rescheduleTimeZone` (`subscription_reschedule_timezone`, default `"UTC"`) from `cap` to `installed`, added `rescheduleTimeZonePolicy` helpers and `postgresCommandStore` time-zone support.

Migration: Platform SQL migration updates the four reschedule functions (`SET search_path = pg_catalog, pg_temp`) and installs `subscription_reschedule_timezone_validate`/`_read`.

Added the provider-neutral `CarrierRateQuotePort` contract and helpers to `@openlup/platform/shipping` and `@openlup/platform/shipping/contracts` (type-only), along with the offline `@openlup/platform/shipping/testing` conformance runner (`runShippingRateAdapterConformance`) and authenticated scripted transport fake (`createScriptedShippingRateFake`).

- Opt into immutable native subscription profile installation with `subscriptionProfileDefinitions`. Manifests and offline checks use Core's declaration validator. The owner can read the exact installed profile and policy pins with `readInstalledCatalogSubscriptionProfile`.
- Connected-store capture refuses stores with profile receipts until connected-store restore supports them (RS-1).

Migration: Handle `subscription_profile_receipts_unsupported` in exhaustive
switches over `PostgresTransferFailure`.

### Select a fixed-day subscription cadence

The pure selector intersects the declared choices from the store, SKU, offer,
command and optional profile. Supply profile and policy identity pins from your
binding. The selector reports declaration remedies and preserves the native
prepaid refusal for unprofiled requests.

- Native catalogue Prepare reports missing or ineffective price lists at each affected draft operation's `priceListId` field. Publish still checks the list when issuing the publication.

- Add the experimental `createPostgresCatalogPublicationReads` factory on `./catalog` for current heads, exact version 2 pages, authorized receipt recovery and history.
- Qualified-v2 installations gain a dedicated restricted catalogue publication login. Native publication failures can report the rejected price-list ID as `subject`.

`@openlup/platform/storefront` also exports `recoverAmbiguousSubmit` and its result type `AmbiguousSubmitRecovery`, which replay a failed submit at most once, with the same request, only when the host's failure classifier reports a timeout or a transport failure, and send nothing after an in-flight refusal or an unrecognized failure.

`@openlup/platform/storefront` also exports `getOrCreateContinuationId`, `readContinuationRecord`, `advanceAttempt` and `clearContinuationRecord`, which keep the continuation record's reuse rule and payment-attempt sequence through the host's storage and identifier bindings. `getOrCreateContinuationId` returns `null`, so nothing may be sent, when its storage does not keep a new identity, unless the caller passes the deprecated `storageFailure: "continue_unpersisted"`.

- `SubmitOutcomeClass` in `@openlup/platform/storefront` gains `declined`, a definitive decline of the payment attempt that leaves the purchase payable, and `closed`, the server's statement that the purchase under the key is terminal and no payment under it can still settle; a classifier written earlier never returns either.

`@openlup/platform/storefront` also exports the experimental `checkPendingResume`, `decidePendingResume`, `applyPendingResume` and `PendingResumeDecision`, which decide what a pending provider action means from the host's status read, clock and provider facts, never drop the marker on an unreadable status, block a switch to another provider only before the open attempt was sent to its provider and only when that attempt admits no new one, and run exactly one effect per decision.

- `@openlup/platform/storefront/testing` adds `createPostgresStorefrontObserver`, a storefront observer that reads each run subject's ledger, and with `exclusive` the database's payable orders, from the platform's own PostgreSQL tables through an injected SQL executor.

- `@openlup/platform/storefront` adds the experimental `createPurchaseContinuation`, `PurchaseContinuation` and `PurchaseContinuationSnapshot`: one controller a store's UI renders a purchase from, composing the continuation-record, ambiguous-submit and pending-resume functions through host bindings; `ClientEventReporter` gains the event `stored_continuation_rejected`.

- `@openlup/platform/storefront/testing` adds `runStorefrontScenario`, which runs a storefront proof scenario clean and under its control, checks its own harness and returns a format-1 verdict, and `storefrontScenarios` with `lost_response_reload` and `duplicate_submit`.

- `@openlup/platform/storefront/testing`: four more scenarios; `runStorefrontScenario` gains an outcome driver, the `omit_action` and `other_policy` controls, declared auto-progress and `stopAt`.

Migration: the result is now a union on `kind`; narrow before reading `verdict`.

```ts
const result = await runStorefrontScenario(options);
if (result.kind !== "verdict") throw new Error(result.kind);
const { verdict } = result;
```

- `getOrCreateContinuationId` in `@openlup/platform/storefront` takes an optional per-call `storageFailure` policy and returns `ContinuationId | null`. By default it reads a newly minted record back once and returns `null`, so nothing may be sent, unless the record names the identity and fingerprint it just wrote; reuse and a write that throws read nothing back. `createPurchaseContinuation` keeps its statuses and still sends nothing when storage does not keep the record.

Migration: Hosts built from `main` that call `getOrCreateContinuationId` directly
now receive `ContinuationId | null`. Handle `null` by sending nothing and letting
the buyer try again once storage is available. To keep the earlier behaviour, which
continues with an identity its storage did not keep and can create a second order,
pass the deprecated `storageFailure: "continue_unpersisted"` and still narrow the
result, which includes `null` under every policy.

Added `@openlup/platform/storefront` (`experimental` capability): browser-safe types for a storefront's purchase continuation (identity roles, the continuation record, host bindings and declarations), the identity constructors `toContinuationId`, `toCommandKey` and `toAttemptNumber`, which return their argument unchanged, and the `storefrontAnchor` constant of `data-openlup-*` markup anchor names. As in any experimental entry, only the export names are fixed once a release carries them; their shapes may still change in a minor release, and the changes that add their first readers follow this one.

- New `@openlup/platform/storefront/testing` (maturity `testing`, Node only): the storefront scenario, adapter, observer and page-handle contracts, `createPageHandle` over a Playwright page, and `serializeStorefrontVerdict`.

The lifecycle entry adds the storefront verdict and proof-file contracts (format version 1) with their parsers and JSON Schemas, and `digestStorefrontFiles`, the one client-build digest. Format version 1 may still be amended without a version bump until the first release that carries the storefront runner; afterwards fields are only added, and a removed field or changed meaning raises `formatVersion`.

- The experimental native destination port reads and rechecks an authorized subscription's sealed destination. Read with a null binding for current coordinates, or supply the exact binding for the retained document. Use a writable read-committed transaction.
- Recovery through direct address selection requires a qualified edit rail.

- Store experimental future subscription destination selections on native PostgreSQL.
  The edit is available to the migration owner. Existing runtime callers can keep
  using the current subscription and checkout entries after upgrade.

Add a private read-only lookup for the frozen renewal agreement by operation and commercial generation.

Native hosts can opt into the experimental `createPostgresSubscriptionSaveOfferAcceptor` from `@openlup/platform/subscriptions`. Bind a trusted actor, lifecycle timing and offer policy, ordinary command admission, and a transaction callback that commits or rolls back on one READ COMMITTED connection.

Batch owned IDs with `readPresentations`. A returned null means the offer is unavailable for that subscription. To accept a `SubscriptionSaveOfferPresentation`, echo its generation, kind and the displayed reschedule target or chosen pause terms. Use a fresh action key for a new acceptance and recover a lost reply with the original key and input. Refresh the presentation after a stale or unavailable refusal. A consumed refusal means the kind was already accepted for that renewal occurrence.

Presentation and fresh acceptance require the retained renewal date and request time to fall in UTC calendar years 1970–9999. The reschedule offset, slide bounds, pause days and subscription cadence have a ceiling of 36,500 days. The pause month count has a ceiling of 1,200 months and the edit window has a ceiling of 876,000 hours. Exact retries and consumed occurrences retain their existing results.

### Native tax evaluation claims

Native tax evaluations can now claim and seal an owned destination and replay a verified outcome. The 300-second lease governs qualified recovery. Definitive service unavailability directs the caller to request a new quote when service returns. The experimental tax store wrappers require a restricted transaction lane. Existing quote hosts require no setup changes.

### Quote composition evidence in native tax evaluations

The native tax evaluation store can retain the original quote composition and verify its binding to a sealed outcome. Existing evaluations remain replayable and exportable. Existing hosts require no setup changes.

### Quote composition on experimental tax evaluations

The experimental `./tax` wrapper accepts the projected composition on claim and returns it with the claim. On success, it includes the supplied composition digest in the sealed fiscal or verified adapter evidence. The wrapper checks the exact projected pricing variants before an initial claim.

A legacy seal whose kind differs from the pinned kind now returns `tax_invalid_input` at `/seal`. Submit the kind from the original claim.

### Experimental tax evaluation validation order

A legacy claim pin with both an unsupported kind and a wrong destination schema version reports `tax_invalid_input` at `/pin/kind` first. Correct the kind and review the remaining input before retrying.

Add the experimental local rate-table adapter, offline tax adapter conformance, and settings catalogue descriptors for application tax composition.

Tax verifiers report oversized canonical JSON as `tax_invalid_input` with a
size remedy at the document's JSON Pointer. Missing and explicitly undefined
required calculation evidence both point to `/evidenceDigest`.

Native PostgreSQL stock writes report a typed refusal when a replay changes the
stock inputs. Reminder schedule installation reports a typed refusal when open
orders block a schedule change.

Migration: Apply the ordered native migration catalogue through
`20261125150000_checkout_recovery_reminder_install_outcome.sql`. Match
`FulfillmentStockReplayConflictError` or
`CheckoutRecoveryScheduleChangeBlockedError` using `instanceof`. The reminder
error exposes `blockingOrders` as a decimal string, and both errors retain the
driver error in `cause`. Checkout treats raw stock `23505` as an operational
failure.

### Report upgrade conflicts once and name the repair

- `openlup upgrade plan` and `openlup upgrade apply` report one top-level JSON
  `conflicts` array, including on completion, replay and errors after successful
  argument parsing. Schema-range and managed-file refusals include named
  findings with repair and recheck instructions.
- The neutral starter refuses a missing or misbound `StoreConfig` before
  creating a pool. `openlup verify --app` includes the exact public
  `OPENLUP_E_STARTER_STORE_CONFIG_REQUIRED` diagnostic in the assembly failure's
  cause when recognized.

Migration:

- Upgrade tooling should read top-level `conflicts` instead of `plan.conflicts`
  and update strict report and text assertions to expect the named findings.
  The first-party adopter featured in the repository README uses neither upgrade
  command, so its CLI migration cost is zero.
- Starter observers should pass the selected `StoreConfig` third and the optional
  keyring fourth to `composeNativeBindings`. Update exact verify-output assertions
  for the allowlisted case. The first-party adopter has zero cost for package
  adoption. Its use of custom observers or copied starter source is unknown.

- New managed files created by `openlup upgrade apply` are readable by the app user (`0644` subject to the process umask). Replaced files keep their existing mode.

Images built from the working copy where you ran `openlup upgrade apply` may
contain files with mode `0600`. The 1.0.0→1.1.0 upgrade created `shared/policy.ts`
and `test/policy.test.ts`. The 1.1.0→1.2.0 upgrade created `owned/market.config.ts`,
`shared/copy-keys.ts`, `shared/locale-copy.ts`, `shared/locales.ts`,
`test/checkout-recovery-stage.test.ts`, `test/locales.test.ts`, and
`test/subscription-creation.test.ts`. The 1.2.0→1.3.0 upgrade created
`owned/settings-host.ts` when absent. Run `chmod a+r` on those files or rebuild
from a fresh checkout with the default umask `022`. Git applies the process
umask on checkout.

- Verified webhook intake supports an optional delivery effect for an observation with no incoming tracking references. The effect runs after handoff, before accounting and receipt completion. A confirmed delivery readback is reported separately from tracking counts.
- Native intake can record a historical arrival using its retained verified webhook and existing, unambiguous provider-bound parcel reference.

Migration: Apply the selected platform migration chain before enabling the updated native webhook intake.

Export `brandTransientSecret`, `PaymentWebhookControlPort` (and companion verified-ingress webhook types), `PaymentProviderExecutor`, and provider-neutral browser form contracts (`PaymentFormCopy`, `PaymentFormSettlement`, `RecoveryPaymentSetupFormCopy`) from `@openlup/platform/payments` and `@openlup/platform/payments/contracts`, and align `runPaymentAdapterConformance` transport-fault status checks with canonical `PAYMENT_EXECUTION_ATTEMPT_STATUSES` (`sent_to_provider`).

Added Wave 2 Tier 1 contracts and offline conformance kits: `@openlup/platform/accounting` (`/contracts`, `/testing`), `@openlup/platform/observability` (`/contracts`, `/testing`), and `@openlup/platform/channels/testing`.

### Known issues

- Legacy or custom renewal claims that skip the locked snapshot recheck may
  charge the amount from before an accepted subscription edit.
- Native bundle edits refuse SKUs that have only a derived subscription price.
  Install an active stored price and preview again with a new command key.
- The payment attempt recorder can enqueue a request after intent or subscription
  cancellation. Check eligibility before recording and treat confirmed spurious
  requests as ineligible for retry.

[Known issues and mitigations in the upgrade guide](https://github.com/openlup/openlup/blob/openlup-core-v1.4.0/packages/core/docs/guide/upgrade/v1-4-0.md#known-issues)

## [1.3.0]

- Publishable on the npm `latest` dist-tag as `1.3.0`, from tag
  `openlup-platform-v1.3.0`.

- Keep lower-maturity declarations referenced by stable `@openlup/platform` APIs in the stable snapshots so maintainers can detect type narrowing. The snapshot tool also checks that every reachable declaration appears in a report and that entrypoint directories have a single owner.

  Migration: No adopter action is required. Installed exports and runtime behavior are unchanged.

- Scope `@openlup/platform` `.api.md` declaration snapshots by subpath.

  Migration: Snapshot scoping does not alter runtime or type exports. Snapshots omit import-only declarations owned by equally or more mature sibling subpaths unless another retained edge includes them.

- Prepare catalogue candidates through one ordered evaluator with actionable preparation and pricing diagnostics. Product rule builds attach to the existing definition installation. Published product content carries neutral facts and a document reference.
- Migration: Existing candidate-service construction and v1 references and digests remain supported. For definition installation, attach the rules build to the pack and compose the host registry from the same pack types. Run your rule tests and install the updated product type through the existing install flow.

Native installations can preserve product publication and revision history when transferring a store.
Migration: Apply the complete native database update before transferring a store that already has publication history. The managed rail does not supply this feature. Publication read refusals keep their released reasons and now carry an optional `message` that names the fix, which callers can display; an invalid history cursor or publication head returns `candidate_invalid`.
Migration: In 1.3.0, `CATALOG_MIGRATIONS` grows from 14 to 16 entries with `20261123190000_catalog_publication` and `20261123191000_catalog_publication_commands`. Update code that pins the tuple length.

### Explain invalid catalogue attribute definitions

- The `definition_attribute_invalid` remedy directs readers to the reported field, explains the attribute key length, character rules and reserved names with `recycled_cover` as a valid example, and retains guidance on kind, cardinality and bounds.

Apply the reminder episode pin migration before using the updated producers.
A pinned episode retains its starting timing. A changed schedule supplies
timing for episodes whose first wave is created after the change.

Older episodes with preexisting waves and no pin read the live schedule
and can block changes with `checkout_recovery_schedule_change_blocked_open_episodes`.
See **Install reminder stages and hours** for the blocker conditions and
when to retry. Use
`READ COMMITTED` for changes and producers to avoid
`checkout_recovery_schedule_isolation_unsupported`.

If your legacy cart reminder job runs under its own database role, grant that
role EXECUTE on `public.commerce_enqueue_abandoned_cart_reminder_episodes(integer)`
once after applying the migration. If the grant is missing, the job reports
`checkout_recovery_cart_runtime_grant_required` with the exact command to run.
The built-in runtime role already has the grant.

- Create each reminder stage at most once per order. Pinned episodes keep
  their timing and are exempt from the schedule-change guard. An older pending
  checkout order with a wave and no pin blocks a change regardless of age
  with `checkout_recovery_schedule_change_blocked_open_episodes`. The same
  refusal applies to unpinned pending abandoned carts with a wave, a valid
  draft receipt and no settlement intent. Changed installs and producers at
  `REPEATABLE READ` or `SERIALIZABLE` refuse with
  `checkout_recovery_schedule_isolation_unsupported`.
  With an installed schedule, a compacted checkout wave consumes both stages
  and the later stage is skipped. With no schedule installed, the historical
  hour rule applies.

- `resolveCustomerSessionBinding` reuses one PostgreSQL challenge store on the `store`, `pool` and default shared-store paths. `createStore` keeps its per-operation lifecycle. The env-free `createPostgresCustomerSessionBinding` accepts a borrowed `store`, a borrowed `pool` or an owned `connectionString`.
- Downgrade the challenge-table lock in `createPostgresCustomerChallengeStore` (`issue` and `redeem`) from `EXCLUSIVE MODE` to `ROW EXCLUSIVE MODE` so concurrent customer logins do not serialize globally while retaining mutual exclusion with `EXCLUSIVE MODE` privacy erasures.

- Add additive default policy factories (`createDefaultRenewalFailurePolicy`, `createDefaultRenewalPreflightPolicy`, `createDefaultRenewalCyclePolicy`) to `@openlup/platform/subscriptions` with overridable canonical renewal key dialects and refusal defaults.
- Unify internal capability contribution construction across `@openlup/platform/composition` factories without changing any exported contract or runtime behavior.

- Add optional `prepareCandidate` on `FulfillmentStorePort` (wired in `createPostgresFulfillmentDispatchStore` and native fulfillment preparation) so dispatch workers run one advisory-locked prepare+candidate transaction instead of two while retaining `readCandidate` for `contact_stale` remaps.
- Batch candidate hydration in `createPostgresFulfillmentDispatchComposition().listCandidates` using a single `unnest ... WITH ORDINALITY` query with per-row `22023` refusal isolation fallback.
- Add optional `readLocalState` on `reconcileFulfillmentObservations` (wired in native provider intake) to collapse repeated `fulfillment_intake_read_state` reads to one per row while invalidating `latestOccurredAt` after `recordStatusEvidence` and clearing cached state before `applyFulfillmentObservationEffects`.

- Read native stock availability for a batch of SKUs using the installed
  renewal protection horizon through `createPostgresStockAvailability(...).readInstalled(skus)`.
  The read uses one PostgreSQL statement for stock and the installed horizon.

Migration: Apply the complete native catalogue through
`20261123142000_inventory_renewal_protection_validation.sql`. The existing
horizon reader calls the extracted validator with its existing privileges.
The explicit-horizon TypeScript port and the 14-day fallback keep their
established behavior.

- Managed checkout uses the verified account when a submitted e-mail belongs to
  a linked profile. A first guest checkout can still use an unlinked e-mail.
  Apply the managed ownership migration before installing the updated reference
  adapter. The receipt reader uses the current account link on replays.

- Add the opt-in PostgreSQL catalogue commands binding for approving, revoking, publishing and replaying a receipted v3 draft. Enable the approval seal on candidate preparation and apply the complete native migration chain before binding the owner transaction.
- Publication refusals identify the affected field when available and explain how to correct the draft or recover a sealed publication. Adopter rule refusals name the rule, its code and the field. The released refusal contract adds an optional path. `catalog-contracts.api.md`
- In 1.3.0, `CATALOG_MIGRATIONS` grows from 14 to 16 entries with `20261123190000_catalog_publication` and `20261123191000_catalog_publication_commands`.

Added additive PostgreSQL host ports for native checkout (`createPostgresNativeCheckoutHostPort` on `@openlup/platform/commerce/server/native-checkout`, optional `readExpiry` on `PostgresCheckoutRecoveryTokenPort` in `@openlup/platform/commerce/server`, and `createPostgresNativeCheckoutSubscriptionPort` on `@openlup/platform/subscriptions`) and migrated `examples/neutral-store/host/` checkout modules onto those ports without raw internal-table SQL.

Migration: Apply the full selected 1.3.0 PostgreSQL catalogue, including `20261123149000_native_durable_capture_evidence.sql`, with the upgraded payment runtime.

- On successful custom reconciliation readbacks, return provider-collected `amountMinor` and `currency` with `capturedAmountBasis: "provider_capture_v1"`.
- On successful custom native renewal observations, return the collected money in `observedMoney`, the same basis and the actual provider occurrence time when available.
- For custom native webhook adapters, set `capturedAmountBasis: "provider_capture_v1"` outside the event fingerprint on verified success evidence backed by the provider-collected amount.
- For successful invoice readbacks missing captured money with only a configured-amount mismatch against the claim, handle `providerEvidence.unavailableReason` as `provider_configured_amount_mismatch` and `providerStatus` as `unknown`.
- Find recorded native capture reviews via `captureReviewRequired` or `readCaptureReview` and confirm and resolve the transaction with the provider before charging again.

- Fresh cycles and expired claims both get space in a normal Native PostgreSQL
  renewal batch when both have eligible work.

Migration: Apply the ordered Native PostgreSQL catalogue through
`20261123150000_subscription_renewal_due_fairness.sql`.

- Recover `createEnvAdvisoryLock` after transient connect errors or idle client disconnects when zero locks are held while preserving fail-closed session-affinity refusals on active locks, and report lock acquisition/release errors to `onError` in `withAdvisoryLock`.
- Add optional `readbackMaxPages` (default `1`) to the warehouse fulfillment adapter so hosts can opt into bounded multi-page whole-collection readback verification beyond 100 fulfilments.
- Honor `dispatch.maxAttempts` in `createPostgresLifecycleMessages` source queries instead of a hardcoded limit of 6, and add an optional non-throwing `onError` callback for per-notice delivery failures.

- Harden payment adapter webhook normalization, OAuth token handling, detached JWS verification, readback status translation, and verified ingress projection without changing 1.x public exports:
  - Restrict dispute webhook normalization to active dispute events (`charge.dispute.created`, `charge.dispute.funds_withdrawn`) so closed or reinstated dispute events are acknowledged as unsupported rather than recorded as new disputes, and remove the over-broad `status === "requires_action"` fallback on unrecognized event types.
  - Eliminate per-call reconciliation provider allocation in payment adapter `readbackPort.readPayment`.
  - Thread the injected `now()` clock into HTTP client deadline checks, deduplicate concurrent OAuth token requests (single-flight), and invalidate stale bearer tokens on HTTP `401` (retrying idempotent `GET` requests once without silently double-dispatching `POST /transactions`).
  - Enforce strict 3-part detached JWS format (`parts.length === 3 && parts[1] === ""`), canonical `new URL(...)` `x5u` certificate URL validation, and bounded `X509Certificate` parse caching during webhook signature verification.
  - Avoid projecting verified webhook evidence twice in `createVerifiedPaymentIngress` when attaching a host-resolved reusable method owner.

- Export canonical payment failure evidence helpers (`evidenceToken`, `evidenceRecord`, `serializeFailureEvidence`, `failureEvidencePayload`), attempt silence-window and reconciliation evidence helpers, prepared-absence reopen helper, `DEFAULT_STALE_AFTER_SECONDS`, `paymentVerifyRequestSchema`, `hasCommittedCaptureReview`, `sameCanonicalAttempt`, `toClaimedAttemptShape`, payment method lifecycle snapshot helpers, and webhook refusal handoff types from `@openlup/platform/payments`.
- Export payment execution and durable-event conformance contract types (`ExecutionCapability`, `ExecutionSubject`, `ExecutionProviderIdentity`, `ExecutionEvidence`, `DurableEventCounts`, `DurableEventAggregate`, `DurableEventFixtureCardinality`, `DurableEventWriteCardinality`, `DurableEventCardinalityExpectations`, `DurableEventSnapshot`, `EventReceipt`, `DurableEventCapability`, `DurableEventEvidence`) from `@openlup/platform/payments/contracts`.

- Accept all `v1` signatures in a webhook signature header during signing secret rotation instead of retaining only the last `v1` entry, while failing closed on conflicting timestamps or stale payloads.

- Attach a non-throwing `'error'` listener once per lazily created PostgreSQL `Pool` or dedicated advisory-lock `Client` across data, marketing acquisition, migrations and scheduler adapters, preventing idle disconnects from terminating the host process.
- Add optional `onPoolError` and `onClientError` callbacks to `PostgresDataGatewayOptions`, marketing Postgres adapter options, migration runner options and `EnvAdvisoryLockOptions` (`createEnvAdvisoryLock`).

Review successful `@openlup/platform/payments/tpay` readbacks flagged `provider_amount_mismatch` before retrying or issuing an invoice.

Review a verified `@openlup/platform/payments/stripe` success webhook answered with HTTP 409 and reason `provider_amount_mismatch` before settling.

- Add `PaymentProviderRegistry`, `createPaymentProviderRegistry`, `toCoreCaptureHandoff`, `fromCoreCaptureHandoff`, and `toCorePaymentProviderCapability` to `@openlup/platform/payments` and `@openlup/platform/payments/contracts` as a single source of truth over composed payment adapters.
- Add named `FulfillmentProviderAdapter`, `FulfillmentProviderRegistry`, and `createFulfillmentProviderRegistry` to `@openlup/platform/fulfillment` and `@openlup/platform/fulfillment/contracts`, re-export `FULFILLMENT_STATUS_EFFECTS`, and derive `observationStatusPolicy` directly from `FULFILLMENT_STATUS_EFFECTS`.

### Discover application-defined settings

- Declare an application setting in the settings binding with its file, symbol, goal and effect. The experimental settings command can list, show, explain and check those declarations when the app is supplied. Check uses the app's Zod schema when provided and reports the original value.

### Slim capability and invariant descriptors

- Capability gaps and invariants now have one reason and a reference. Read their `runtime.reason` for the explanation.

### Discover starter-owned settings

- The starter's settings binding declares the free-shipping threshold,
  subscription discount, delivery intervals, edit window, checkout reservation
  duration and lifecycle notice retry budget. Use the starter's settings script
  to discover them alongside the packaged platform catalogue.
- The currency and date entries describe starter display fixes. The stock-wait
  entry identifies the fixed 15-minute native hold lifetime during stock-wait
  recovery.

### Check loaded settings after editing owned configuration

- The experimental `openlup settings check --app <module>` command checks reported file values offline. It reports the app's startup assertion separately from the per-key catalogue schema checks. Connected drift remains a startup check.

### Experimental settings command

- The package binary now provides the experimental settings command for discovery and read-only preview. For preview, pass JSON with `--value` or read it from stdin with `--value -`.

### Connected settings require an explicit PostgreSQL target

- For connected `openlup settings show` and `preview`, supply a canonical PostgreSQL URL with one TCP host, a username and one non-empty database path segment. For the exact URL rules, see the reader guide, Configure settings, section “Read the effective behavior”.
- The URL alone sets the host, port, username, password, database and TLS mode. An omitted `sslmode` selects plaintext. `PG`-prefixed environment variables and password files cannot change those settings. Other driver variables still apply. Both commands refuse when the driver loads the native client. Unset `NODE_PG_FORCE_NATIVE` to use the JavaScript client.
- The experimental settings host's `bind` input now carries the admitted connection options in `database`, replacing the raw `databaseUrl` string.

- Discover platform settings, capability gaps and invariants from the installed catalogue
  and refusal vocabulary. The read-only settings API and the domain discovery
  exports are experimental.

Migration: Existing operations and installed-policy APIs keep their current
behavior. To opt into connected settings discovery, inject a reader for each
installed key you want to inspect. The reader reports row presence separately
from its value.

### Settings goal search

- Match goal words at the start of catalogue words, including acronyms in camelCase keys. A nonblank goal with no letters or decimal digits returns an empty list. The command still refuses blank goals with exit code 64. When no setting matches every word, the list shows up to ten partial matches ranked by the number of matching words.

### Settings MCP launch and required inputs

- Pass `mcp` to the starter's settings script to launch the read-only settings
  server from the application root. If the application module cannot load,
  launch stops and reports the reason on stderr.
- Provide `key` to `settings_show`, `keyOrCode` to `settings_explain`, and both
  `key` and the proposed JSON `value` to `settings_preview`. The JSON-RPC
  argument error names a missing field when that omission is the only issue.

### Settings over MCP

- Use the experimental `openlup settings mcp` command to connect a read-only stdio client. The Configure settings guide shows the extracted starter client configuration.
- The server uses the existing settings commands. The unreleased experimental `settingsReadTools`, `listSettings`, `showSetting`, `explainSetting`, `previewSetting`, `invalidSettingsCommand` and `refuseSettingsPreview` exports have been removed from `@openlup/platform/operations/server`.

### Read-only preview for renewal stock protection

- The experimental settings preview command and `settings_preview` tool report one validation outcome, the
  current installed policy, current availability by SKU, and an estimate of
  proposed availability at the same instant and in the same snapshot. Existing
  reservations keep their quantities and expiry times. Apply
  `20261123152000_inventory_new_purchase_stock_preview.sql` for the proposed
  estimate in CLI JSON, MCP, and library results.
- The explicit-horizon reader still requires a horizon that matches the
  installed value.

- Add optional batch persistence methods (`recordStockSnapshotBatch`, `recordProviderStockCurrentBatch`, `recordLowStockEvidenceBatch`, `resolveLowStockEvidenceBatch`) to `FulfillmentStockSyncPort` and `createPostgresFulfillmentStockSyncPort`, and use them in `runFulfillmentStockSyncWorker` with PostgreSQL collation-aligned lock ordering and per-item fallback on stock batch errors.
- Skip the `SAVEPOINT` and `subscription_command_preview` no-op probe in `createPostgresSubscriptionCommandStore` for lifecycle actions whose preview path never returns `noop` (`pause`, `resume`, `cancel`, `skip_next_cycle`, `order_now`, `reactivate`).

- Add optional `snapshot?: RenewalFrozenSnapshot` forwarding on `AutomaticRenewalRunDeps["inventory"]["reserve"]` so `runOneAutomaticSubscriptionRenewal` passes the claimed snapshot directly to inventory reservation without re-reading renewal state.
- Reduce database round-trips on the subscription renewal and retry hot paths: lightweight SQL for `readMandateEvidence` and `admitDeliveryAlignment`, single snapshot read in `buildCycleSnapshots`, batched stock-wait candidate loading, direct stock-wait recovery snapshot reuse, and `failure_propagation_pending` guarding in `createNativeRetryDriver`.
- Reduce redundant serialization and parsing in `createNativeRenewalCodec` and replace the indirect `requires_action` replay wrapper in `createPostgresProviderRenewalBinding` with a direct helper preserving exact retry-rung and idempotency semantics.

- Return redacted `persistence` facts from `createTpayPaymentAdapter().attemptPort.execute` and synthesize safe, redacted fallback persistence in `createPostgresProviderPaymentRail` when an adapter omits optional `execution.persistence`, preventing post-dispatch throws that stranded live provider attempts.

- Unify direct-PostgreSQL executor and pool-sharing contracts across `@openlup/platform`:
  - Re-export `SqlExecutor` and add `PostgresTransactionRunner` / `createPostgresTransactionRunner(pool)` in `@openlup/platform/data`.
  - Accept a non-owning borrowed `{ pool }` option across `PostgresDataGatewayOptions`, direct-PostgreSQL identity/communications/account-support/marketing stores, and `createPostgresMigrationRunner` (rejecting `{ pool, poolFactory }` fail-closed and never calling `pool.end()` on borrowed pools).
  - Parameterize `PostgresRoleFreeTransactionLane<G = unknown>` covariantly and add a typed overload on `createPostgresRoleFreeTransactionLane<G>(...)` (retaining `PostgresRoleFreeTransactionLane<unknown>` when unparameterized for 1.x compatibility, while accepting supertypes such as `PgGatewayClient`, `SqlExecutor`, or `PgQueryExecutor` for typed callbacks without unchecked casts) plus a runtime `isPgQueryExecutor` check in checkout recovery token storage.
  - Make `DataBindingDependencies.createSupabaseClient` optional so direct-PostgreSQL hosts can call `createDataBindings()` without a hosted-client stub while still failing closed (`OPENLUP_E_DATA_BINDING_SUPABASE_CLIENT_REQUIRED`) when the hosted capability is bound without a client factory.
  - Convert `@openlup/platform/marketing/server/postgres` from eager `pg` imports to lazy peer loading with `OPENLUP_E_PEER_MISSING` preservation.

Migration:

Code that reads `DataBindingDependencies.createSupabaseClient` must handle
`undefined`. Existing `PgGatewayClient.query` implementations keep their 1.2.0
signature. For typed rows or readonly query values, wrap the client with
`asPostgresSqlExecutor` from `@openlup/platform/data`.

`createStore` keeps its per-operation lifecycle; pass `pool` or `store` to reuse one store per binding.

Before (separate pools per store and stubbed hosted client factory):
```ts
import { createDataBindings, type SupabaseCreateClient } from "@openlup/platform/data";
import { createPostgresAccountLinkStore } from "@openlup/platform/identity";

declare const stubClient: SupabaseCreateClient;
declare const connectionString: string;

const bindings = createDataBindings({ createSupabaseClient: stubClient });
const store = createPostgresAccountLinkStore({ connectionString });
```

After (the transaction runner and account-link store borrow the application's pool):
```ts
import type { Pool } from "pg";
import { createDataBindings, createPostgresTransactionRunner } from "@openlup/platform/data";
import { createPostgresAccountLinkStore } from "@openlup/platform/identity";

declare const sharedPool: Pool;

const bindings = createDataBindings();
const runner = createPostgresTransactionRunner(sharedPool);
const store = createPostgresAccountLinkStore({ connectionString: "" }, { pool: sharedPool });
```

- Distinguish the three `openlup verify --app` CLI stages (module load, `createVerificationInput` export check and observation factory execution) with constant diagnostic messages while withholding application error details.

## [1.2.0]

- Publishable on the npm `latest` dist-tag as `1.2.0`, from tag
  `openlup-platform-v1.2.0`.

Unreleased; next minor. API classification: additive stable commerce/server
install/read helpers and commerce/contracts schedule type; additive optional
stage and widened reminder-hour inputs on existing communications contracts.
Native reminder producers read an installed `checkout_recovery_reminders`
schedule. Stage selects tone independently of hours. Absence preserves the
historical waves; old payloads render identically. Unknown stages follow each
handler's existing payload refusal. No new subpath or reminder planner is added.

Migration:

Apply `20261123140000_checkout_recovery_reminder_schedule.sql` through the native
migration runner before using the new helpers. Both producers retain their
signatures, security, search paths, owners and ACLs. The integer-only checkout
wrapper is unchanged. The new restricted SECURITY DEFINER validator pins
`search_path = pg_catalog, pg_temp`, qualifies its settings read, revokes PUBLIC
and conditionally revokes anon/authenticated and grants service_role EXECUTE.
Malformed JSON, extra/missing keys, blank revision, empty arrays, duplicate or
unknown stages, nonincreasing/nonpositive/noninteger hours or a missing final
`last` refuse with `checkout_recovery_reminder_schedule_invalid` before writes.
The maximum hour is 2147483647. The managed chain is unchanged.

Before (host-owned timing and legacy content):
```ts
const recovery = createPostgresCheckoutRecoveryWaves(runtimeDb, { profile: 'capture' });
const vars = { ...emailVars, reminderHours: 20 };
```

After (explicit install, then runtime read and stage-aware content):
```ts
import { installCheckoutRecoveryReminderSchedule, readCheckoutRecoveryReminderSchedule }
  from '@openlup/platform/commerce/server';
await installCheckoutRecoveryReminderSchedule(installationDb, { revision: 'store-1',
  abandonedCart: [{ stage: 'first', afterHours: 1 }, { stage: 'gentle', afterHours: 24 }, { stage: 'last', afterHours: 48 }],
  checkoutRecovery: [{ stage: 'first', afterHours: 1 }, { stage: 'last', afterHours: 48 }] });
const installed = await readCheckoutRecoveryReminderSchedule(runtimeDb);
const recovery = createPostgresCheckoutRecoveryWaves(runtimeDb,
  { profile: 'capture', checkoutSeconds: 72 * 3600 });
const vars = { ...emailVars, reminderHours: 48, stage: 'last' as const };
```

Reads never install. The TypeScript reader needs settings SELECT; enqueue uses
the restricted SQL validator without requiring settings SELECT. Custom runtime
roles must retain their existing producer and relation privileges.

Before (separate runtime producer grants):
```sql
GRANT EXECUTE ON FUNCTION public.commerce_enqueue_abandoned_cart_reminders(integer),
  public.commerce_enqueue_checkout_recovery_reminders(integer,jsonb,timestamptz) TO runtime_role;
```

After applying the migration, add exactly one grant:
```sql
GRANT EXECUTE ON FUNCTION public.commerce_checkout_recovery_reminder_schedule() TO runtime_role;
```

Qualified service-role bindings already receive it. Missing EXECUTE fails with
SQLSTATE `42501`, even with an absent setting; it never silently defaults.

Before (fixed SQL waves):
```sql
FOREACH wave IN ARRAY ARRAY[1,20] LOOP
```

After (strictly validated installed waves):
```sql
FOR entry IN SELECT value FROM jsonb_array_elements(
  public.commerce_checkout_recovery_reminder_schedule()->'checkoutRecovery') LOOP
```

Default dedup keys remain byte-identical. Custom waves derive keys by the same
hour spelling: `abandoned_<hours>h:<order-id>` and
`checkout_recovery:<hours>h:<order-id>`. Abandoned event types retain stage routes
1h/24h/72h. Legacy counter names count their corresponding stages. Final waves
retain the preceding-stage processed gate for abandoned carts and first-wave
confirmed-acceptance gate for checkout recovery; a lone `last` has no predecessor.
With an installed key, hours override legacy request offsets; absence retains
those offsets. Existing request-policy validation of legacy offsets (including
defaults) still applies. Checkout expiry, consent, payment activity and token deadlines
remain independent. Changing hours changes dedup identity and never rewrites
pending events or tokens; coordinate installation with in-flight reminders.

The source starter owns the schedule and installs only in its explicit install
step. Startup compares revision, stages and hours and refuses
`starter_installed_policy_drift` without writing. Existing starter applications
must add the owned input and install it deliberately.

Next minor release: add optional `CheckoutReservationLifetimePolicy` to
`reservationPolicyFor` and `normalizedTtlMinutes` in the stable inventory subpath.
Positive integer bounds up to 5270400 minutes (ten years) must satisfy `minMinutes <= defaultMinutes <= maxMinutes`;
each call refuses invalid policy with `reservation_policy_invalid`. Omission
preserves the 1440–2160-minute clamp and 1440-minute fallback exactly.

Calculated expiry is persisted when a purchase reservation is created. Policy
changes do not rewrite stored expiry; matching replay retains the original
command expiry, reservation identity and current status. Native SQL still
requires finite future expiry for fresh holds, with its existing 30-minute
fallback for null. No SQL, starter composition or existing reservation changes.

Migration: no change is required. Before:
`reservationPolicyFor(input)` and `normalizedTtlMinutes(value)`. After:
`reservationPolicyFor(input, policy?)` and `normalizedTtlMinutes(value, policy?)`
with optional `CheckoutReservationLifetimePolicy`; existing calls keep the same
results. To configure, pass `{ minMinutes, maxMinutes, defaultMinutes }`, for
example `{ minMinutes: 1440, maxMinutes: 2160, defaultMinutes: 1440 }` for the
current behaviour.

Unreleased; next minor. Add `RenewalStockProtectionPolicy` and typed install/read
helpers to the stable inventory subpath, with the type also in inventory/contracts.
Native ATP reads the installed `inventory_renewal_protection` commerce setting.
Absence preserves 14 days with revision `default`; malformed JSON, extra/missing
keys, blank revision or noninteger/out-of-range days refuse with
`inventory_renewal_protection_policy_invalid`. Request horizons must match installed
days; `native_stock_read_options_unsupported` remains the mismatch refusal.

Migration:

Apply the native forward `20261123130000_inventory_renewal_protection_policy.sql`
through the migration runner before composing the new helpers. The forward retains
ATP's signature, language, volatility, invoker security, search path, owner and ACL.
It adds a restricted SECURITY DEFINER validator with the exact pinned
`search_path = pg_catalog, pg_temp`, a schema-qualified settings read, PUBLIC
revocation and conditional role revokes/service-role EXECUTE. ATP callers no
longer need SELECT on `commerce_settings`. The TypeScript policy reader still
needs that SELECT to return revision and days. No settings seed or subscription
lifecycle rewrite is performed. The managed adapter and SQL chain retain their
fixed 14-day contract.

Before (custom runtime role, alongside its relation privileges):

```sql
GRANT EXECUTE ON FUNCTION public.inventory_available_to_promise(text,text,timestamptz,boolean),
  public.inventory_channel_exposure_quantity(text,text) TO runtime_role;
```

Keep these and any existing new-purchase-reader EXECUTE grant. They alone now
fail with SQLSTATE `42501` on ATP, even with an absent policy.

After applying the policy migration and before resuming ATP calls, add exactly
one grant, substituting the host's role for `runtime_role`:

```sql
GRANT EXECUTE ON FUNCTION public.inventory_renewal_protection_days() TO runtime_role;
```

Qualified service-role bindings already receive this EXECUTE grant. Missing
permission never silently falls back to 14 days; every admitted role uses the
same installed stock policy.

Before (host):
```ts
const input = { skus: ['ITEM'], horizonDays: 14, excludeOrderId: null };
await stock.readPort.read(input);
```

After (explicit installation, then runtime composition):
```ts
import { installRenewalStockProtectionPolicy, readRenewalStockProtectionPolicy }
  from '@openlup/platform/inventory';
// Install step only, on the host's write-capable connection:
await installRenewalStockProtectionPolicy(installationDb,
  { revision: 'store-1', renewalProtectionDays: 21 });
// Runtime only reads:
const policy = await readRenewalStockProtectionPolicy(runtimeDb);
await stock.readPort.read({ skus: ['ITEM'],
  horizonDays: policy.renewalProtectionDays, excludeOrderId: null });
```

Before (SQL horizon):
```sql
s.next_cycle_at <= p_as_of + interval '14 days'
```

After (installed horizon, validated once per ATP statement):
```sql
s.next_cycle_at <= p_as_of + make_interval(days => (SELECT days FROM policy))
-- policy materializes public.inventory_renewal_protection_days().
```

The source starter owns `inventory.renewalProtection` and installs it only through
its explicit installation step. Startup checks revision and days, refusing
`starter_installed_policy_drift` rather than writing. Existing applications must
add this owned input and install it deliberately. Unrelated raw editor settings
remain unchanged; the private package helper is not an adopter API.

- Add optional `CustomerSavedAddressValidationPolicy.local` callbacks through
  the existing stable `@openlup/platform/shipping` subpath. This additive stable
  API change requires the next minor release. No new subpath is introduced.
- Hosts may normalize and validate their local postal format and normalize or
  refuse their local phone format. Callbacks apply only to the selected local
  country (including aliases), must be effect-free and cannot perform I/O or
  authorization. A throw refuses the affected field with its existing policy
  message. Schema creation rejects missing or nonfunction local callbacks with
  `saved_address_policy_invalid`.
- Omitting `local` preserves the compatible five-digit postal and nine-digit /
  configured-prefix phone behavior. Platform length bounds, normalization order,
  aliases, foreign-country handling and message keys remain in force. Removing
  the compatible defaults is separate future work; no migration is required.

Migration: no change is required. Before: `CustomerSavedAddressValidationPolicy`
had `country`, `countryAliases`, `phonePrefix`, tax callbacks and `messages`.
After: it also accepts optional `local: { normalizePostalCode(value),
isValidPostalCode(value), normalizePhone(value) }`; omitting it keeps the
current behaviour.

### Added

- Let hosts pass authoritative, exact one-time offer allocations to the strict quote engine. Price component lines before promotions, shipping and tax while retaining independently read retail reference prices. Server quote snapshots carry versioned private offer-price provenance.
- Add opt-in explicit offer review to existing signed quote acceptance, including quotes without code, shipping or acquisition adjustments. A bound checkout offer can require that review.

Migration: no database migration. Existing callers keep their price, provenance and token behavior. Opt-in hosts must authorize the offer, resolve the full allocation on the server, sign and verify the same offer revision and checkout context, and re-resolve terms at acceptance. The server-only `catalog_facts_v3` variant is emitted for offers that opt in. Exhaustive TypeScript switches over `CatalogFactsProvenance` should handle the new variant even when the host leaves offer pricing disabled. Older authoritative quote snapshots continue to parse.

Unreleased; next minor. Add stable `SubscriptionCommandAdmission` in the existing
subscriptions/contracts subpath and optional `admitSubscriptionCommand` on the
native command binding. Omitting it preserves existing behavior. Fresh preview
and apply evaluate effect-free owned policy after ownership, key locking and
receipt/fingerprint replay, before translation, pricing or writes. Thrown named
errors propagate with no durable refusal receipt. Native lifecycle, payment and
delivery fences remain unconditional. Completed matching commands replay after
policy narrows; payload conflicts still refuse before admission.

Admission reads payment facts in a fresh statement after acquiring the
subscription lock. Use READ COMMITTED (READ UNCOMMITTED has the same PostgreSQL
behavior); fresh admission refuses REPEATABLE READ and SERIALIZABLE with
`subscription_command_admission_isolation_unsupported` before the callback or
writes. Completed receipts still replay before this check.

The source starter owns account action lists and pause choices in
`owned/renewal.config.ts`. The account pause form preselects the preset default
(`2_weeks` in the demo) and the cancellation save offer keeps its own
`retention.pausePreset` (`1_month`), so starter defaults are unchanged.

Migration: no SQL, schema or installed-policy changes. This additive stable API
requires the next minor set, not a 1.0.x patch; no release is prepared here.
Opt in through host composition; never place the callback in a browser payload
or perform I/O from it. When upgrading starter application files, add
`subscriptionCare.actions` and `pausePresets` to the owned input. Invalid lists
or defaults refuse startup. A removed choice affects fresh work only.

- Unreleased, for the next release after 1.1.0: native purchase activation accepts
  optional `editWindowHours` (integer 1–720), validated with
  `subscription_activation_edit_window_invalid` before database access. Omission
  retains the installed 72-hour default. The value freezes on the created
  subscription; configuration changes and completed replay preserve existing rows.
- Existing native activation/repair signatures and ACLs remain unchanged. New
  separately named invoker SQL functions contain their predecessor bodies with
  the new input and pinned `public, pg_catalog` search paths. The forward never
  redefines or changes privileges on the predecessors. New functions revoke
  PUBLIC/anon/authenticated and grant EXECUTE to service_role where present.
  Managed checkout activation remains a separate unchanged boundary.

Migration: Apply the complete packaged native chain including
`20261123120000_subscription_edit_window_activation.sql` before supplying the new
input. Opting in requires EXECUTE on both new functions (granted to service_role
where present; owner-run self-host installations have it as owner). Old callers
that omit it call the unchanged predecessor with its existing privileges.
The starter owns
`subscriptionCreation.editWindowHours` (default 72) and validates it at startup
with `starter_subscription_creation_invalid`; all initial activation routes pass
it, including 72, and therefore opt in.

## [1.1.0]

- Publishable on the npm `latest` dist-tag as `1.1.0`, from tag
  `openlup-platform-v1.1.0`.

Widen native subscription edit-quote CHECK, actor preview and command preview
cadence admission to 1..3660 whole days, matching `MAX_CADENCE_DAYS` in Core.
The two current function definitions change only their upper cadence bound;
headers, security, search paths, ownership, ACLs and replay behavior stay intact.
The validated CHECK uses the reviewed integer-range superset capability.

Migration: apply the complete selected native catalogue through
`20261122190000_subscription_cadence_bound.sql` before using longer cadences.
The forward replaces the validated CHECK and takes the usual table DDL lock;
plan installation around concurrent edits. No stored rows change. The managed
chain has no corresponding cap and receives no migration. Do not downgrade
history; unbind longer offers if rolling back application composition.
Checkout-command and saga-fallback replay above 3660 remains a follow-up for
unreleased development data. No release or activation is included.

## [1.0.0]

- Publishable on the npm `latest` dist-tag as `1.0.0`, from tag
  `openlup-platform-v1.0.0`.

- Add optional effect-free `admitSubscriptionTerms` to classic, exact and sized
  subscription editor ports. It checks the full normalized base/add-on set with
  nominal plan and effective cadence before pricing or durable writes, including
  edits retaining frozen prices. Completed receipts replay before current limits
  and admission; mismatched payloads still conflict. Omitting the callback keeps
  existing behavior.
- Replace the checkout/quote/recovery/account DTO cadence caps of 90/120 days
  with positive PostgreSQL integer bounds. Historical generic SQL bundle and
  lifecycle quoting still cap cadence at 90; longer periods on those paths
  require a separate forward migration. Package/exact writers are separate.

Migration: no database migration in this change. Hosts may compose the optional
callback with adopter-owned rules; no default offer list or starter derivation
is supplied. Check date representation for the selected operation.

Add native live-SKU quantities and an explicit owner-only bounded backfill driver.

Migration: apply the complete native catalogue through `20261122110000_catalog_quantities.sql`, then call `backfillCatalogNetContent` with the install executor and batch size. Old grams and readers stay unchanged; the managed rail does not supply this feature.

Add optional effect-free full-result admission to the existing classic, exact
and sized editor ports. Supply nominal and effective cadence separately; run
before pricing and writes, including frozen-price edits. Completed receipt
replay precedes mutable limits and admission while fingerprint conflicts refuse.
Absent callback preserves behavior.

Cadence admission is superseded by [subscription-cadence-bound.md](#100):
fresh quotes, drafts and editor results accept 1..3660 whole days. Transport,
stored data and completed receipts retain PostgreSQL integer representation
bounds. Historical generic SQL bundle/lifecycle paths retain their 90-day guards
pending a separate forward.

Migration: no SQL or core changes. Compose the optional callback in the host and
validate resulting dates; starter offer derivation and activation remain separate.

- Clarify the offline fulfillment conformance failure for missing provider
  selection: `prepare(providerRef:null)` must return `selection_required` before
  I/O. The expected refusal and zero-I/O requirement are unchanged.

Add readonly catalogue pack descriptors, typed v1 draft authoring, declarative metadata, shared definition issues and server-computed definition/manifest digests. Catalogue quantity types now re-export Core's identical shape.

Migration: additive catalog and catalog/contracts exports. Existing definitions remain valid; v1 command bytes and quantity/option helpers are unchanged. Invalid definitions retain invalid_catalog_type_definition and now carry their first structured issue. Pack results are recursively readonly. Typed SKU options follow each product's selected dimensions, including a closed empty shape, while preserving all inline v1 SKU fields. Explicit CatalogPackDraft annotations use the second type parameter for the selected keys; list quantity unit references are checked recursively. Inherited draft fields accept readonly identifiers and asset references as well as mutable arrays. Descriptor objects are closed at authoring boundaries; retain literal reference keys when declaring arrays separately. Quantity dimensions follow their declared units. The Node catalogPackIssues helper reports closed pack shape and reference issues through the shared definition validator. Pass readonly authored drafts through catalogDraftPayloadSchema.parse before assigning them to mutable v1 draft/command DTOs. Import the runtime CATALOG_CONFORMANCE_RULES record from @openlup/platform/catalog; catalog/contracts exports the conformance codes and rule shapes as types only, keeping checker prose out of the browser bundle. Attribute values remain outside v1 drafts. No installation, publication, SQL or activation; target package set 0.44.0.

- Mark unbound catalogue extension symbols `@experimental`; retain the
  starter's consumed product-type input without the tag.

Migration: no runtime, signature, export or database change. The added TSDoc tags
identify experimental symbols for compatibility guidance; existing readers keep
their contracts.

### Added

Versioned catalogue draft payload v2, resume and stateless candidate previews.

Migration: apply the complete native catalogue through position 147 before
using v2 commands. `CatalogDraftPayload`, `CatalogDraftCommand` and their existing
schemas retain v1 behavior. New `CatalogDraftPayloadV2` and command schemas carry
typed attribute data and complete immediate positive gross one-time base-price
commands at minimum quantity one, including the wholly-null or wholly-set
expected entry ID and amount. A zero new amount refuses. Unknown payload and
command versions refuse; later versions cannot reinterpret or rewrite v2 bytes.
There are no price writes in this change.

Opt in with `createPostgresCatalogDraftStoreV2` and `createCatalogDraftHandlerV2`;
the original factories retain v1 admission and result types. These new factories return
`CatalogDraftStoredRecord` / `CatalogDraftStoredApplyResult`, whose payload is the
explicit v1-or-v2 union. Version-specific schemas remain available. `draftsFor`
adds definition-typed v2 attributes and required-key checking; the wire schema
and handler still save incomplete drafts, reporting publication readiness issues.
The async `validateCatalogDraftV2` reuses the attribute owner and optional reference
resolver. Old v1 consumers keep their exact canonical command and receipt bytes.
Stop v2 authoring before rolling back readers; old latest-record readers refuse
v2 records. Retain schema and history, and keep a compatible reader to access v2.

The v2-only `resume` command copies an abandoned draft's payload into an open
revision under the same retained reservations. Original abandonment receipts
still replay exactly, and legacy revise on an abandoned head still refuses.
No backfill or history rewrite occurs. All four draft relations remain
authoritative retained transfer data in their existing order and privacy class;
the round-trip matrix now covers v2 price plans and resume history. No new
relation, client foreign key or absorption class is needed.

`createCatalogCandidateService` prepares read-only previews through explicitly
supplied authorized readers. Its reference encodes the immutable draft revision
and expected publication identity, or known unpublished state. Reconstructing
resolves and compares the whole head including documentDigest, compares installed
and composed definition digests, and hashes the parsed canonical payload,
definition evidence and expected head. The caller's head and candidate digest
are checked by `compareCandidate`; missing price validation leaves a blocking
issue for price-bearing drafts. Publication must run reconstruction and refusal
of all issues inside its own transaction. No candidate table/cache, publisher
constructor, publication binding or capability activation is added.

Managed divergence design: the managed rail does not supply this feature.
A future twin replaces the existing managed draft apply routine with the same
version discrimination, retained receipts and resume semantics on its four
existing draft relations. It derives the actor from verified session membership,
retains their RLS/default-deny browser access and operator-session checks for
drafts. Publication retains its separate human-admin boundary and excludes
service credentials. Native
owner/runtime invoker authorization maps to managed routine grants plus RLS;
no native-only authorization role semantics are introduced. No live product/SKU
column, including industry-specific nullable fields, is changed or relaxed here.

- Add draft payload v3 for ordered publication operations, explicit eligibility,
  immutable provenance/media claims and explicit document-derived SKU cache
  effects. Freeze the shared-content extraction envelope and include every new
  field and operation order in candidate reconstruction/digests. Saving a draft
  executes no operation; publication and runtime capabilities remain unbound.

Migration: upgrade to the explicit `createPostgresCatalogDraftStoreV3` and
`createCatalogDraftHandlerV3` readers before authoring payload/commands v3.
`CatalogDraftPublicationStored*` is the additive v1/v2/v3 union; existing v1 and
v2 DTOs, parsers, handlers and adapters retain their version boundaries and exact
canonical bytes, fingerprints and original receipt replay. Unknown versions
refuse. The self-contained candidate-reference format remains v1 and resolves
immutable v3 data without an additional candidate table. V3 prices use the
unchanged positive gross one-time/minimum-one command; no scheduling, tier,
context-version or zero-price extensions are added.

The native forward expands only draft apply admission on the four existing
retained draft relations. Abandon/resume retains reservations and payloads;
there is no backfill, new relation or change to transfer order, privacy or
absorption classes. Stop v3 authoring before rolling readers back; retain a
compatible reader for v3 history. No live catalogue, price, subscription, order
or delivery fact is changed.

`sharedContent` has a closed versioned envelope for action, document,
presentation, memberships, requested modes and complete authored SKU facts;
installed validators own the opaque data within it. Provenance for the current
draft resolves from its persisted receipt rather than recursively embedding its
own fingerprint. Retained provenance uses an explicit immutable tuple and a
matching evidence claim. The publisher still verifies every claim and operation;
these input contracts provide no authorization or external readiness guarantee.

Managed divergence design: the managed rail does not supply this feature.
A future twin expands the managed draft apply routine on its existing heads,
revisions, receipts and reservations, deriving the actor from verified session
membership and preserving RLS, operator access and default-deny browser writes.
The native invoker's owner/runtime grants have an equivalent managed routine
and RLS expression; no native-only authorization semantics are introduced.
No product/SKU column is changed; industry-specific food-column relaxation
remains with the later reader/adoption boundary.

Adds an unbound native immediate base-price writer, validated preview/apply/readback
use case, PostgreSQL store and portable receipt/command contracts under pricing.
The command retains the draft-v2/v3 price-operation grammar and exact canonical
bytes. Later context, scheduling and list-lifecycle command extensions remain
reserved for a new payload version.

Migration: install the complete native catalogue through position 150,
`20261122180000_catalog_base_price_writer`, after the native readiness-input unit.
Old price readers continue reading ordinary price entries. New callers explicitly
bind a verified human administrator's session to the store and handler; the SQL
derives the actor, serializes receipt before price context, compares the expected
base and atomically closes/inserts at one database statement instant. No capability
is activated. Readiness reads native financial, agreement and audited cohort
evidence; missing proof hard-refuses independently of ordinary readiness reasons.
The existing global reason-membership aggregation defect remains unchanged: a
second invalid SKU can remain hidden by an already present aggregate price-shape
reason. This writer changes no agreed subscription money or schedule.

The catalogue-local receipt relation is authoritative transfer data. Retain its
exact fingerprints, actor metadata and responses with price history; no customer
foreign key or client-absorption rule is added. Rollback means unbinding callers;
retain committed history and receipts, and use a later expected-base command to
correct a price. Do not delete evidence or downgrade a live database.

Managed divergence design: a managed twin would use the existing managed
`price_lists`, `price_entries`, subscription, promotion and operational evidence
tables, plus a separately admitted catalogue receipt relation. Managed RLS must
deny direct receipt/price writes and expose bounded execution only to verified
active human administrators, excluding machine and revoked principals. Reconcile
the managed role/administrator authority with its incumbent policies; authorization
does not depend on a native-only role. The native readiness-input mapping and its
audited never-populated baseline delta require their managed equivalents. Existing
industry-specific catalogue columns are untouched; this price-only change needs
no relaxation. The managed rail does not supply this feature.

Stable 1.0 coordination (CD-S1-1): all new catalogue base-price writer symbols,
including contracts, schemas, handler/store ports and factories, canonical command
serialization and refusal helpers, are marked `@experimental` from their introduction.
They are outside the 1.0.0 SemVer promise. Existing catalogue readers retain their
current status. New result/kind unions and the hard-refusal reason tuple grow by
addition only (D3); no existing union member is removed or renamed.

Add unbound native offer-policy readiness inputs for the catalogue price writer.
Existing subscriptions receive the legacy policy pair and a default-false fixture
marker; future ordinary inserts default to pending acquisition. Installation
records immutable marking-time count, membership fingerprint and database time.
The separately audited, parameterless service capture inserts its baseline once.
The audited-zero admission is a deliberate platform-forced delta: “a fresh install
has nothing to protect.” It requires genuine empty marking provenance; a populated
marking becoming empty retains the empty-baseline refusal.

Migration: Apply the complete native migration catalogue. Old readers ignore the
additive evidence columns. New price-writer integration must call the read-only
input checks on its transaction before and after provisional prices, propagate
hard domain/provenance refusals, and retain ordinary acquisition reasons.
Graduation and edits that can preserve old quotes retain the governing purchase
order provenance; an event name never turns those copies into independent quotes.
Audit
the complete legacy non-fixture cohort, including paused and cancelled rows,
before explicitly invoking `commerce_capture_offer_policy_v2_legacy_baseline()`
through the existing service SQL boundary. Installation and transfer never
capture a baseline. Capture replay returns the original audit. Transfer carries
marking and baseline bytes, reconciling only the actual pristine target marking
row. Code rollback leaves the additive evidence and immutable audit in place;
never reset a baseline to make a failed comparison pass. No capability is enabled,
no application is composed, and no agreement is repriced or rescheduled.

Managed divergence design: A managed twin would reuse its existing
`public.subscriptions` policy/fixture columns and
`public.commerce_offer_policy_rollout_baselines`, add marking provenance and
implement the input checks over its managed promotions, prices, orders and
agreements. Its incumbent service grants and RLS need separate reviewed
reconciliation: marking must remain owner-written and immutable to ordinary
service DML; baselines need service SELECT/INSERT with browser and UPDATE/DELETE
denial, while capture retains the service authorization boundary. The same
semantics are expressible through managed ACLs and RLS, including explicit
handling of bypass roles. No food-column relaxation applies: this change authors
no product or SKU shape.
The managed rail does not supply this feature.

### Fixed

Preserve policy digests across a revision close.

Migration: additive native catalogue position 146 adds `closed_from_open` to
`subscription_price_policy_revisions`. The existing one-time NULL-to-finite
close sets it atomically without changing any original digest input or digest.
This single bit is sufficient because the guard admits no other close shape.
The byte-identical package asset is part of the complete migration catalogue.

Updated native readers verify the original tuple and serve the shortened
half-open window. `SubscriptionPricePolicyRevision.closedFromOpen` is optional;
legacy inputs keep their exact canonical bytes. Already-shortened legacy rows
whose stored tuple cannot verify refuse with
`subscription_price_policy_original_tuple_unverified`. No backfill guesses the
original tuple or replaces a historical digest. Apply schema first, upgrade
readers next, and verify retained history before enabling any later writer.
Old readers retain unchanged-tuple behavior but refuse newly closed revisions;
after a close, rollback must retain the new verifier. Keep schema and rows.

The marker follows the existing AUTHORITATIVE policy capture/restore class and
ordering, including byte-exact restore and replay. No new table, client foreign
key, absorption or privacy-erasure duty is added. Subscription agreements,
renewal terms and operations, orders, quantities and cycle dates are unchanged.
This repair ships unbound: no scheduler, closing command, capability or activation.

Managed divergence design: the managed rail does not supply this feature.
Its future twin adds the same marker and validated CHECK to managed
`subscription_price_policy_revisions`, preserving RLS and existing grants.
Administrative write grants and RLS express the native owner-only mutation
boundary; browser roles cannot close revisions or write the marker. The twin
must update its reader and guard together and prove original-digest verification,
shortened-window serving and legacy refusal. No native-only authorization role
is required and no food-column relaxation applies to this policy-only forward.

Add opt-in catalogue definition/quantity/v1-draft checks, explicit refusal
fixtures and installed recipes with a copied stationery skeleton. Attribute/projection and combination fixtures reuse their owners; taxonomy, tax,
profile and promotion semantics remain explicitly pending.

Migration: Additive tooling for the next package set. Old imports and v1 canonical
bytes remain unchanged. The new Node-only `@openlup/platform/catalog/testing`
subpath and `openlup catalogue check --packs ./owned/catalogue.json --json` require
explicit JSON fixture text; the supplied file is never imported. No database migration, installation,
host wiring, publication or capability activation occurs. Upgrade all packages as
one exact set; an offline PASS is scoped evidence only.

Quantity fixture type references now use the shared `catalogProductTypeRefIssues`
owner before resolution; malformed keys/versions report existing definition codes.
Refusal capability keys must be own string keys, and pack versions share the
installer's existing positive bounded integer rule. Valid inputs are unchanged;
malformed fixtures and pack versions that could pass offline now refuse.

Integrate attribute validation/projection and V2 combination owners into the
offline catalogue checker. Replace executable subjects with JSON text and the
copied executable skeleton with one static JSON fixture. Reference and refusal
observations are checked without invoking caller code; retained identities are
derived from fixture options and prove no persisted bytes or history.

Migration: For the unreleased 0.44.0 set, migrate module-based callers to
`await runCatalogExtensionConformance(JSON.stringify(subjectData))` and CLI files
to `openlup catalogue check --packs ./owned/catalogue.json --json`. Omit
`validateContent`; requested application content validation is unavailable (2).
Replace refusal callbacks with `observedCode` and `zeroEffects` records, reference
ports with resolution rows, and retained identity bytes with options. The single
entry retains report fields, deterministic ordering and the five CLI exits.
No SQL, publication, subscription changes or capability activation occurs.

Primitive quantity fields are admitted before owner handoff. Only deliberate
owner input errors in the checker's explicit code allowlist become input refusals
(exit 1 at the input path). All other owner exceptions propagate unchanged;
the direct promise rejects and the CLI returns 74 with raw errors withheld.
Default failure is 74; only the tagged `JSON.parse` site gives 64. Integrity codes
are never input-denial codes and propagate to CLI 74. API signatures, SQL and
release caps are unchanged by this checker repair.

Add native-only immutable catalogue definitions, install receipts, tax-class keys
and nullable product type bindings. Export the explicit install-role installer,
read-only registry probe and opt-in catalogue-write guard. Target set 0.44.0;
no runtime capability is activated.

Migration: apply the complete selected native catalogue including
`20261122100000_catalog_definition_binding.sql`, then explicitly call
`installCatalogDefinitions(installExecutor, pack)` with the native migration-owner
executor. Existing rows stay NULL-bound legacy, with no backfill or inferred
mapping. Old readers ignore the new nullable product columns; new readers treat
NULL as not mapped and follow the composite FK for installed versions. Managed-to-native
retained transfer supplies NULL only when a source binding column is absent;
provided values and all other missing-column refusals are preserved. SKUs
inherit the product type. `model_binding_state` is omitted because it would
repeat NULL-ness before publication is introduced. Keep installed old versions
in code while any product references them. Rolling code back leaves additive
storage and immutable install history intact; do not delete versions or undo SQL.

Applications can supply the probe result as `ReadinessInput.catalogRegistry` in
`createVerificationInput()` for `openlup verify --app`, and wrap catalogue writes
with `createCatalogDefinitionWriteGuard`. No existing store is automatically
rebound. The probe needs SELECT on both catalogue tables through table ownership
or a BYPASSRLS read role with row security inactive on both tables. Active row
security makes the observation incomplete, including empty visible results; a
missing definition remains a binding with a NULL installed digest. Either yields
existing `unknown` readiness and makes the guard refuse before the write.
Host calls after migrations, the net-content backfill driver and boot
readiness are deferred to the later V2 reader/composition stage. Explicit
type-upgrade mappings remain part of publication; this slice adds no reader V2
or publication transaction.

Managed divergence design: the managed rail does not supply this feature.
A managed twin needs the three definition/install/tax-key tables, nullable product
references and their complete-reference check, composite FK and index. Restrict
installation to an administrative migration principal and expose only the read
access the composed observer needs through grants and RLS. Runtime has no
installer EXECUTE, direct definition writes or migration-owner membership.
A same-table immutability trigger and invoker routine have managed equivalents;
no native-only authorization semantics are required. This slice changes no constraints
on `net_weight_g`, `pet_type`, `kcal_per_unit`, `requires_pet_profile` or
`feeding_grams_per_unit`. Alternative quantity readers and managed nullability
changes stay with the V2 reader stage. Definitions and receipts contain no customer foreign
keys or personal data, and transfer carries all three relations as AUTHORITATIVE metadata.

Add native-only nullable physical quantities on live SKUs and the explicit
install-role `backfillCatalogNetContent(installExecutor, {batchSize})` driver.
Target set 0.44.0; no capability or runtime composition is activated.

Migration: apply the complete selected native catalogue through
`20261122110000_catalog_quantities.sql`, then explicitly drain the backfill with
the migration-owner executor and a positive integer `batchSize`. The migration
itself does not backfill data. The driver converts positive legacy grams exactly
to mass / scale 0 / `openlup:g`, preserves native zero as unknown and never
replaces existing net content or infers gross mass. Interrupted runs resume;
replay is a no-op. Gross dimension is explicit to reject non-mass values at the
storage boundary. SQL checks complete groups, positive stored coefficients and
scale 0–12, leaving unit admission to the later publisher and installed unit
metadata. PostgreSQL `numeric(40,0)` coerces inputs before CHECK evaluation;
trusted writers enforce decimal-string integrality before sending values.

Old readers continue reading the unchanged non-null `net_weight_g`. V2 readers,
the checked compatibility projection, nullability change and host migration
wiring arrive in the later reader/composition stage. The new export is additive
and requires explicit invocation; it is not a runtime writer. Rollback leaves
nullable columns and converted content intact; do not reverse migration data.
No subscription agreement, quantity, price or schedule is changed.

Transfer carries all new columns in existing AUTHORITATIVE `catalog_skus` rows
with unchanged restore order. No new customer reference, absorption policy or
personal-data contributor is needed. Managed-to-native retained mapping fills
only absent fields with NULL and preserves supplied values and existing
refusals, including the exact-number guard.

Managed divergence design: the managed rail does not supply this feature.
The managed `catalog_skus` twin adds the same nullable groups and CHECKs, retaining
table grants and RLS. Its administrative migration principal runs an equivalent
owner-restricted invoker batch; runtime principals (including service, operator
and browser roles) receive no backfill EXECUTE or migration-principal membership.
The native design uses no authorization construct that managed grants and RLS
cannot express. Existing `pet_type`, `net_weight_g` and `kcal_per_unit` are mandatory
without defaults, `requires_pet_profile` has a default and
`feeding_grams_per_unit` is already nullable. Their non-food relaxation belongs
to the later reader stage; this forward changes none of them.

Add native-only attribute storage and the single rebuildable SKU-keyed
projection. Target set 0.44.0; everything remains unbound.

Migration: apply the complete selected native catalogue through
`20261122120000_catalog_attributes.sql` (position 144). Products and SKUs gain
nullable `attribute_values` JSONB, checked as objects with an independent
1,048,576-byte PostgreSQL rendered-text ceiling. Existing canonical JSON depth
and byte safety checks remain at the owner boundary; the later V2 draft retains
its separate aggregate canonical-byte ceiling. These byte measures differ.
Existing rows keep NULL, opaque documents remain unchanged, and no default or
backfill infers values. Old readers ignore the nullable columns; future V2
readers consume typed values with publication evidence. V1 DTOs and canonical
bytes are unchanged. Rollback leaves the expansion and data intact; do not drop
populated columns or reverse the migration.

The projection key distinguishes SKU, publication revision, attribute key,
definition version and ordinal. There is no premature publication FK, synthetic
revision, second attribute store or generation seed. The table is RLS-enabled
with owner-only access and no runtime grants. Decimal/quantity exactness must be
checked before future SQL writes because PostgreSQL numeric can coerce inputs.
Value validation and pure preparation, publication/digests/atomicity, generation
switching, serving and restore rebuilding remain pending. No capability flips,
writer bindings or subscription agreement changes are supplied.

Transfer retains product/SKU values as AUTHORITATIVE and classifies the
projection REBUILDABLE: count-only capture, no carried rows, empty-target restore
and no stale rows on replay. Managed retained mapping fills only absent new
columns with NULL before supplied rows, retaining exact-number and other
refusals. Free text/reference values may contain personal data and follow the
sensitive retained stream. No direct clients FK means no new absorption census
row; no new subject-erasure claim is made.

Managed divergence design: the managed rail does not supply this feature.
The managed twin adds nullable `attribute_values` JSONB on `catalog_products` and
`catalog_skus`, equivalent object/rendered-byte CHECKs, and one projection table
with the same key/index layout. Existing authoritative table grants and RLS
remain. The administrative migration principal maintains the projection;
runtime projection access remains denied pending a later explicit grant/RLS
policy, and browser roles have no direct projection writes. Native ownership
adds no authorization policy that managed grants and RLS cannot express.
Relaxation of existing food-mandatory columns remains the later reader stage.

Add the unbound catalogue attribute owner validator, injected allowlisted batch
reference resolution and pure preparation for the single SKU-keyed projection.
Supplied malformed values refuse; required values/locales are publication
readiness issues. Each product/SKU attribute object independently fits the 1 MiB
PostgreSQL-rendered text storage ceiling, including separator spaces and UTF-8
string bytes. Numeric exponent expansion is conservatively bounded; admitted
attribute shapes are counted exactly. Oversized objects refuse with
`attribute_storage_too_large` and the product/SKU owner path. The aggregate
canonical JSON safety bound remains separate. Each projected text slot also fits
2,048 UTF-8 bytes, including whole localized maps and list scalars, independently
of facet/filter flags. This conservative composite-index budget on the qualified
8 KiB-page PostgreSQL profile refuses with `attribute_projection_text_too_large`
before insertion; it does not depend on compressibility. Signed decimals remain strings, and Core quantity conversion
refuses inexact or overflowing canonical numeric values before SQL.

Migration: additive server exports and shared conformance codes only. Existing
V1 drafts, DTOs, canonical bytes and readers are unchanged. Compose the new owner
with installed definitions explicitly; do not pass attribute values to V1 drafts.
Old readers ignore the nullable storage introduced separately. Future V2 readers
must consume publication evidence. Shared conformance guidance and installed
recipe links include all new attribute codes beside the offline checker's codes.
The checker still checks definitions, exact quantities and v1 drafts only;
attribute-value/projection checker integration remains pending. No SQL, data backfill, runtime writer or
serving switch is included; rolling back this helper cannot rebuild or publish
stored values. LC1/LC2 still own validation/digest/atomic publication integration,
and later serving/restore work owns shadow generations and rebuilding.

The L1 required-locale witness proves readiness and the admission predicate;
it does not prove an actual publish has zero effects. Managed storage enablement
remains absent: the managed rail does not supply this feature. All capabilities
remain unbound; subscription agreements are unaffected.

Add unbound native variant axes and V2 combination identity preparation for target
package set 0.44.0. No catalogue consumer or capability is activated.

Migration: apply the complete selected native catalogue through
`20261122130000_catalog_variant_axes.sql` (position 145). Products gain nullable
`variant_axes text[]` in declared display order. SKUs gain nullable object-checked
`option_values`, `canonical_option_bytes` and a 32-byte-checked
`combination_digest`. Existing rows keep NULL: no default, inferred mapping,
empty combination or legacy digest is manufactured. Old readers ignore these
nullable fields; future V2 readers require publication evidence. The additive
code rollback leaves these columns, identities and data intact; do not drop
populated columns or reverse the migration. Existing UUIDs, codes, ownership,
history and legacy constraints remain.

The active-SKU partial unique index uses only `(product_id, combination_digest)`
with `status='active' AND combination_digest IS NOT NULL`, independently of
product state or type. SQL enforces storage and uniqueness; it does not certify
that caller-supplied bytes are canonical. `canonicalizeCatalogCombinationV2`
computes versioned canonical bytes and SHA-256 server-side from installed
definitions and complete selected options, using Core exact arithmetic and
explicit unit factors. Labels and display order do not enter combination
identity. Existing `canonicalCatalogOption`, v1 draft bytes and replay are
unchanged. `classifyCatalogCombinationConflictV2` distinguishes duplicate bytes
from a digest collision; neither case merges identities.
V2 quantity options use Core's exact decimal grammar and canonical bounds after
conversion/normalization, allowing equivalent padded coefficients up to 52 input
digits. The v1 wire schema retains its 40-digit coefficient ceiling. Canonical
integer overflow and precision loss still refuse; strict option-field closure
is preserved.
The shared conformance rule record includes the combination owner's codes and
links them to the installed axis/unit recipes. The offline checker keeps its
definitions, quantity fixtures and v1-draft scope; V2 combination fixtures and
publication are not activated by these links.

`validateCatalogCombinationChangesV2` is pure LC2 preparation over authoritative
retained facts and incoming options, with no client digest input. It preserves
omitted SKUs and withdrawal facts, requires a new SKU for an existing mapped
identity change, and refuses occupied active combinations. The 10,000-SKU
payload bound is separate from configured product capacity (default 50,000),
counting retained and incoming identities without enumerating combinations.
The publisher must bind definitions, enforce human authority, lock and validate
within its transaction, enforce persisted incremental capacity and record
immutable history. Explicit legacy conversion and the 15,768-SKU incremental
publication witnesses remain LC2 integration obligations. Direct owner SQL
uniqueness/concurrency witnesses are preparatory substrate, not a publish API.
See the canonical catalogue extension agreements and lock order; this change
adds no locking runtime, commerce caller, trigger or independently committing
publisher. Referenced identity keys must never be changed in place.

The new fields ride existing AUTHORITATIVE product/SKU capture entries and
restore order. Managed retained mapping initializes only absent fields to NULL,
preserves supplied fields and keeps existing refusals. The round-trip matrix
compares every field, bytes, legacy NULLs and axis order after restore/replay.
Text/options follow the sensitive retained stream. No new relation, client FK,
absorption entry or privacy-erasure claim is introduced.

Managed divergence design: the managed rail does not supply this feature.
Its twin adds the same nullable columns to `catalog_products` and `catalog_skus`,
with equivalent object and 32-byte CHECKs,
and active-SKU partial uniqueness while preserving existing managed grants and
RLS. Restrictive administrative writer grants and RLS can express the same
authorization as native ownership; browser roles receive no direct identity
writes. Existing format/content uniqueness remains until generic publication
parity is proven. Food-column relaxation remains a later migration. The public
release retains this divergence and supplies no managed activation.

Distinguish combination identity integrity failures from incoming SKU identity
changes in the unbound V2 combination owner for target package set 0.44.0.

Migration: handle the additive `combination_identity_integrity_failed` code for
inconsistent authoritative option identity evidence and colliding derived
digests. An incoming mapped identity change still reports
`sku_identity_change_requires_new_sku`. The earlier `combination_digest_collision`
code remains in the exported union and guidance record for compatibility;
`validateCatalogCombinationChangesV2` now reports the new integrity code for
that condition. Refusal conditions, validation order and all other behavior stay
unchanged. No SQL migration, writer activation or capability change is required.

Declare per-subpath stable, experimental and test-support policies for the coherent 1.0.0 package set. Stable APIs follow SemVer with open unions and literal sets; symbols tagged `@experimental` remain outside the stable promise. Consumer evidence is explicitly first-party.

Migration: keep a default branch for unknown union and literal-set values. Check the generated maturity table for experimental and test-support subpaths before upgrading. No runtime behavior or package export changes.

Bound fresh subscription quotes, order drafts and editor results to 1..3660
whole days (ten years), using the shared browser-shareable `MAX_CADENCE_DAYS`
export from `@openlup/core/subscription`. Adopters choose offered cadences in
owned configuration.

Checkout command/intent transport, resume, recovery and account reads, editor
contexts, retained renewal terms and frozen renewal snapshots keep PostgreSQL
integer representation bounds (1..2147483647). Editor and native draft
completed receipts replay before current limits; SQL ownership and fingerprint
checks still refuse changed payloads. Fresh edits also check the resulting
cadence when inherited from stored data. Classic historical price comparisons
use retained billing facts rather than submitting old cadences for a fresh quote.

Fresh native renewal snapshots and starter graduation above 3660 refuse with
`NativeRenewalCadenceError`, reason `cadence_limit_exceeded`, the observed value
and `maximumCadenceDays`; choose an executable cadence before starting a new
renewal. Historical frozen operations remain readable and replayable. Quantity,
revision and money bounds are unchanged.

Identity persistence admits fresh cadence before its writing RPC. Historical
completed retries authenticate a single read snapshot of the stored response and
the writer's canonical JSONB fingerprint, including the route-verified identity,
and refuse changed payloads without reopening the key. Fresh quote execution and unfinished resume writes
also admit cadence before dependencies; expired recreation checks both stored
cadences before provider I/O and returns `cadence_limit_exceeded`.

Fresh work is bounded at 1..3660 whole days. Replay of completed commands above
3660 is preserved on editor, native draft and renewal paths, but is not guaranteed
on the checkout-command and saga-fallback paths: checkout command execution
quotes before identity and draft replay, and `commercePaidOrderOrchestration`
re-quotes before draft replay when no quote is supplied. Those two paths remain
a follow-up. No published version admitted cadence above 120 days; PR4a's
widening is unreleased, so no released data can contain values above 3660.

Fresh subscription future-terms commands admit supplied cadence/plan days after
receipt replay and before host translation or native preview/apply dispatch,
so an out-of-range preview cannot persist a refusal receipt.

Migration: no SQL changes. Existing 90-day SQL guards and the starter's
`starter_database_cadence_limit` refusal above 90 remain pending a separate slice.

## [0.43.0]

- Publishable on the npm `latest` dist-tag as `0.43.0`, from tag
  `openlup-platform-v0.43.0`.

- Fix concurrent ecommerce-event projection and personal-data erasure by taking the receipts relation lock before subject row locks through a restricted preparation function. Recipient erasure, export, retained source facts and replay fences keep their existing behavior.

Migration: install the complete selected native chain through `20261119200000_communication_event_prepare_erasure.sql` before using the updated privacy contributor.

- Add optional neutral fulfillment capability declarations, readiness refusals and native execution probes. Existing adapter operation flags and outputs remain unchanged; no unsupported native lifecycle operation becomes implemented.
- Add selected-intake dispatch ACK composition, snapshot-only stock synchronization and compatible receipt/observation aliases.

Migration: install the complete selected SQL catalogue through `20261120100000_fulfillment_intake_channel.sql` before using the updated native dispatch store. Polling hosts pass the selected intake declaration to native ACK composition; omitted intake remains push and existing accepted receipts retain their channel.

Migration: omitted descriptor fields preserve existing behavior. Provider-owned reservations and provider-managed consumption now have explicit readiness refusals. Explicit `stockMovements: false` selects snapshots with a separate movement refusal and preserves the movement watermark; absent retains movement reads. Pass the declaration to the stock worker.

Migration: `transportSelection: "provider"` admits nullable native parcel carrier/service; saved customer preferences still require strings. PDF remains the sole supported label document format. Independent split, standalone pickup/locker, native label create/void and remote cancel requests remain named limits.

Migration: optional `receiptKey` must equal required legacy `labelKey` byte-for-byte. Neutral observation status aliases `code`/`detailCode` coexist with required legacy `primary`/`subStatus`; neutral shipment event kinds coexist with legacy order event kinds. Preserve event keys, occurrence identity and historical acceptance JSON; no backfill or receipt rewrite is supplied.

- Add native order delivery-contact resolution, latest-shipment contact comparison and fenced operator correction with exact retained replay, creation capture, privacy export/erasure and finite native transfer. Operator creation validates the resolved contact, with pre-parcel correction taking precedence over the original destination.
- Add source-specific delivery selection with injected normalized options and canonical point evidence. Provider-selected checkout/preferences remain constrained by their existing contracts.

Migration: install the complete selected catalogue through `20261121100000_order_delivery_contact_correction.sql`. Native response schemas accept older inputs without `deliveryContact` and normalize its absence to null. Select the native response schemas and authorize the OMS correction handler. Submit both the PostgreSQL digest and revision; register the updated parcel-contact privacy contributor for private order contacts and retained correction responses. Historical baselines stay null; no backfill or provider activation is performed.

- Compose replacement preparation and dispatch under the new parcel identity, retaining optional frozen line lot/expiry fields and adapter-owned sequence numbering.
- Bind retained and in-flight dispatch replay to parcel sequence and optional line lot/expiry, preserving omitted versus explicit-null metadata selection.
- Add the explicit native customer alignment row reader for the existing current-schedule mapper. Reduced list/detail retain their existing projection; overview requires host data.
- Process changed non-null arrival timestamps while preserving subscription-first locking, all-unsuperseded-arrivals admission and the monotonic once-only schedule clamp. No automatic replacement confirmation is added.

Migration: install the complete selected SQL catalogue through `20261120130000_fulfillment_alignment_arrival_chronology.sql`. Bind `createPostgresCustomerAlignmentRowsReader` from `@openlup/platform/fulfillment/native` to `readFulfillmentDelay`; authorize IDs and supply current schedules. Optional `parcelSequenceNo` is additive; adapters own any provider-facing format and existing callers default to the original parcel. Bind the selected adapter's order-identity codec to intake. Historical status alone supplies no arrival, reservation generation or inferred customer case. There is no backfill or hosted qualification.

- Add explicit native commerce creation and operator-attempt recording with cancellation composition. Local creation checks settled money, recorded order mode, contact, holds, cycle and reservations before committing a parcel; it makes no provider call.
- Fence selected native submission on succeeded same-provider operator attempts and full per-line held/committed reservation coverage. Admit initial `subscription` orders; retain the paid-cycle check only for recorded `subscription_cycle`. Replacement submission is supplied by the later native alignment composition; accepted-proof recovery remains available.
- Add selected native dispatch candidates and final admission, actual-command shadow fingerprint forwarding, draft promotion/refresh and durable neutral failed/uncertain diagnostics. Operator audit attempts remain separate from command proof attempts.

Migration: install the complete selected catalogue through `20261120110000_fulfillment_dispatch_outcomes.sql` before using these factories or the updated native dispatch store. Select `nativeDispatch: { portKey, providerRef }` or retain the existing host reader/list composition. Supply the adapter's pure `shadowCommandFingerprint` to preserve actual command identity across shadow and stage.

Migration: same-parcel/provider mapped-attempt replay returns the first attempt across draft refresh and promotion. Submitted references retain their mode and command identity. Existing dispatch outcomes stay NULL; no historical contacts, reservations, modes or acceptance proofs are reconstructed. Connected native transfers include the new private operator-attempt table.

Migration: the reference adapter preserves unreadable rejection bodies as network uncertainty, including HTTP 400. Readable definite rejections remain failed. Neither failed nor uncertain outcomes authorize automatic resubmission. No hosted provider qualification is implied.

Compose native provider ingress and leased reconciliation over the existing workers, recorded dispatch commitments, exact parcel reservations, shipment commands and job ledger. Retain first webhook envelopes, current polling tracking snapshots, closed occurrence/recovery facts and scoped holds without rewriting parcel status. Provider identity resolves first; all recorded fallback associations must agree on one order before ACK, and every match checks the adapter's outbound order identity. Delivered observations with no references retain the documented manual arrival path.

Migration: install the complete catalogue through `20261120120000_fulfillment_provider_intake.sql` before binding `createPostgresFulfillmentProviderIntake`. Adapters selecting native intake must add closed `intake` facts and retain original occurrence bytes in optional `intake.occurredAt`; missing original chronology uses receipt time. Supply the adapter-owned optional `orderIdentity` mapping when outbound merchant identity differs from the recorded order number; existing generic callers and unbound operator fallbacks remain compatible. The optional durable observation readback is additive. Historical rows are not inferred or backfilled.

Migration: typed consumers can now handle three native dispatch refusals that were already returned.

- Remove provider trace columns from the source status facade and generated JSON; adapter-owned dictionaries retain provider status translation.

Migration: shared status-map JSON carries only the neutral core map. Use adapter-owned dictionaries for provider trace requirements. Prefer canonical `packed`; historical display aliases remain accepted without changed customer-step results.

- Add the experimental `./fulfillment/testing` offline certification entry and scripted transport. Full qualification validates copied data with closed schemas and credits only independently compared invocations in one ledger. Evidence includes mode, derived profile, capability digest and port-less declarations. Host locking, durable deduplication, cancellation races, replacement and alignment remain real-PostgreSQL evidence.

- Keep executed refusal probes for non-PDF formats, label create/void, provider-side cancel, independent split, provider-owned reservations, snapshot-only movements and pickup-point/locker execution. The closed port-less list contains only courier pickup: unsupported records `probe: "no_port"`; supported fails with `capability_not_certifiable`. Callable unsupported operations need refusal witnesses. No provider behavior or SQL changes.

- Bind captured-adapter qualification to the deeply frozen original dispatch port and methods. Freeze scripted transport method slots. Derive refusal fixtures and the unchanged refusal type from the internal shared `FULFILLMENT_REFUSAL_REASONS` tuple.

- Apply readback capability and observation checks to paged rows; bind scenario aliases to their operation's existing capability guard. Snapshot and validate closed scripted outcomes once at enqueue. Refuse shared-memory buffers and views with `validation:shared_memory`.

- Check unmapped poll evidence, observation replays, provider references and diagnostics through the shared projections before qualification credit. Snapshot asynchronous outcomes once; copy synchronous throws separately.

Migration: the unreleased testing subject's label-void expectations require an exclusive `canProceed` branch; successful cleanup cannot carry a refusal. Production label-port types and baseline callers remain unchanged.

Migration: scripted fake outcomes now contain snapshot-compatible data; construct `Response` objects from copied body/status data at the injected fetch boundary. Unknown outcome fields refuse before invocation; descriptor and buffer checks mitigate accidental accessor/proxy and shared-memory misuse. Paging evidence is recorded under `readback`.

Migration: captured adapters and their nested capabilities/ports are immutable; compose a separate adapter for custom behavior. The unreleased testing subject requires an expected dispatch after prepared results and forbids dispatch/replay keys after refused preparation. Existing baseline subject types remain accepted. Baseline host-storage label reads remain available when adapter label reading is unsupported; full mode still requires an explicit refusal. The internal shared `FULFILLMENT_REFUSAL_REASONS` tuple preserves every existing reason.

Migration: existing imports and one-argument calls retain baseline mode with shared data validation. Full mode requires independent expectations for every slot and mutually exclusive sync `{ input, expected }` / `{ input, throws }` roles. Refused preparations omit dispatch/replay keys; scenario indices are distinct integers in range. Supply read-only `fake.calls` handles backed by the private log, not caller arrays. Replace snapshot worker callbacks with `snapshotOnly: true`; the runner executes the real worker with its own isolated provider/store. Profile is derived: only the captured adapter factory brand permits dispatch-only qualification, which earns no other capability certification. Supported operations need contract-positive success and typed failure; unsupported cannot stand in for the failure of a supported operation. Missing expectations and malformed branches fail validation; descriptor-based snapshots mitigate accidental proxy, accessor and hidden-property misuse. Executable methods are captured once and invoked through a captured intrinsic. Return native promises without constructor/species overrides; native-promise checks and captured `then` handling mitigate accidental redirection. Policy callbacks and optional host-store methods use the same capture boundary; their returned and thrown data is copied before use. Inputs and outcomes are copied before use and compared by kind and deep strict equality. The kit certifies adapter behaviour against honestly built data fixtures and rejects missing, malformed or contradictory fixtures and contract-violating adapter results. Deliberate accessor, proxy or overridden-intrinsic manipulation to defeat the caller's own certification is outside the threat model. These mitigations reduce accidental misuse; they are not an attestation.

Migration: existing `./fulfillment` and `./fulfillment/testing` imports, signatures and behavior stay unchanged. Shared conformance support now belongs to fulfillment internals; the testing entry re-exports the same scenario types and scripted transport.

- Replace native provider identity predicates with immutable declarative profiles, retaining existing evidence, refusal codes, validation order and replay behavior. Reference adapters carry typed profile declarations; SQL/TypeScript parity and a declaration-only third-provider witness exercise both policy variants.
- Add optional host-selected execution flow labels to the portable payment rail; omission preserves the existing composition. The second reference provider's portable composition remains unsupported.

Migration: apply the complete selected catalogue through `20261121090000_payment_provider_profiles.sql`. It replaces exactly ten functions and retains their existing privileges, including the sealed interactive body. Historical slots, witnesses, stored identities and receipts are unchanged. Arbitrary admitted providers retain their generic fallback; claims and reopening remain opt-in by profile. No mutable registry, provider activation or live qualification is introduced.

Known limits for the complete set: Provider and carrier proof is limited to fake clients, scripted adapters and offline fixtures; no live provider or carrier qualification is claimed. The starter still selects sandbox payments. The native payment rail supports the two reference providers through declarative profiles; a third provider needs a declaration plus its adapter. The supplied portable payment composition covers the reference card provider only; the second reference provider has no supplied portable composition. The included warehouse adapter is a reference example. Imports, declarations, package installation and offline certification activate no integration.

Fulfillment retains local reservations and local finished-picking consumption; provider-held reservations, provider-managed consumption, independent splits, standalone pickup-point/locker execution, native label create/void and provider-side cancellation remain unsupported. Labels are PDF only; reference-adapter label reads remain host-owned. Courier pickup has no provider-reaching port and declared support cannot earn full certification. Snapshot-only stock has no movements. Saved preferences require carrier/service strings even when native provider-selected parcels allow nulls. Native overview data requires a host reader.

Historical contacts, reservations, modes, acceptance proofs and arrival facts are not backfilled. Failed or uncertain dispatch and a lost replacement acknowledgement never authorize blind resubmission. Fulfilled parents need an authorized host workflow for replacement dispatch. Replacement creation/dispatch never confirm arrival: record actual delivery; an undelivered replacement remains outstanding. Delivered observations without admitted tracking references retain status evidence but cannot record arrival or alignment. The monotonic clamp never moves a cycle earlier or stacks deliveries.

Intake uses sequential page numbers, not opaque cursors; polling-only providers refuse webhook intake. Empty collections prove no absence. Human holds, terminal provider exceptions and evidence without usable chronology require manual handling. Native reads refuse missing destination/line snapshots. Replaying incomplete webhook transport metadata may replace polling-enriched nullable reference fields. Resolve missing or conflicting historical associations and evidence through authorized recovery; no inferred parcel, chronology or stock is supplied.

Offline certification checks honestly built fixtures and contract results; deliberate accessor, proxy or overridden-intrinsic manipulation to defeat the caller's own certification is outside its threat model. It is not an attestation of durable host behavior. Absence auto-reopen stays off by default and later dispatch requires explicit due-reopen consumption. Refund creation remains separate; refund evidence does not pause or cancel subscription service. Experimental services remain inert until explicitly composed.
## [0.42.0]

- Publishable on the npm `latest` dist-tag as `0.42.0`, from tag
  `openlup-platform-v0.42.0`.

- Add explicit native payment-method collection, reusable-reference storage, lifecycle delivery and recorded health, with scoped repair and recovery authority that freezes at dispatch. Historical mirrors are never promoted to charging evidence automatically. Retry admission and dispatch freeze bind the exact provider-method row and lock its recovery token through commit. Retry selection and preparation respect quarantine; real renewal/provider history cannot fall back to sandbox compatibility. Completed sandbox attachments with current sandbox terms preserve their lane when only the initial paid checkout used another channel; recorded references, including inactive rows, still select strict authority. Reminder production reads bounded method facts under runtime privileges; spent repair authority does not block later automatic rungs, and active expiring methods remain eligible for renewal reminders.

Migration: install the complete selected native chain through `20261114110000_payment_method_refs.sql` before composing collection or recorded-method readers. For host-composed native subscriptions without recorded refs and with real-provider history, retry, recovery, reactivation, auto-resume and upcoming reminders refuse or remain ineligible until the host records refs with `payment_method_ref_upsert` from verified evidence. Original renewal charging retains its previous method and mandate evidence behavior when no recorded reference exists, even with real-provider history. Once any reference row exists, every reader uses strict recorded authority, regardless of its status or active state. Account-support health follows the lifecycle classification even without a reference. Explicit sandbox subscriptions retain their behavior. Existing labels and token rows are not backfilled; obtain a new authorized token when recovery context is absent, select a host-authenticated setup lane and preserve outstanding retry authority. Setup callers must retain one trimmed 8–180 character idempotency key; formerly accepted short or oversized keys now refuse before ownership lookup or provider I/O.

- Correlate initial-order provider history before selecting sandbox compatibility; account health and lifecycle admission select strict authority for that history even without a reference. Original renewal evidence reads preserve their previous behavior until a reference is recorded; recorded rows in any state prevent fallback in every reader. Setup requests trim the key and enforce its 8–180 character contract before ownership lookup or provider I/O.

- Add native durable provider attempts, immutable verified ingress, replay receipts and separate payment identities. Preparation commits before provider execution; acknowledgement finalizes the same row, and unresolved or superseded attribution refuses before settlement effects.
- Add PostgreSQL persistence, webhook and recovery evidence factories. Enable only the prepared durable store capability; method setup, absence reopening and cumulative refund retain their existing limits. Historical rows are never reconstructed automatically.
- Record correlated provider renewal failures as immutable attempt-bound retry receipts before financial truth ingestion. Reuse one settlement transition and retain native obligation scheduling; provider dunning case, notice, token handoff and real renewal binding await later composition.
- Record an expiry after a decline on the same renewal attempt as a replay-safe escalation, retaining the existing failure receipt, retry stage and schedule.

Migration: install the complete selected native chain through `20261114100000_payment_provider_attempt_store.sql` before composing the ports. Hosts provide recorded provider authority and verified adapters. A refund does not pause or cancel a subscription; offline evidence does not activate a provider or a hosted journey.

Unpaid-order cancellation terminalizes provider payment authority. Recoverable
one-time and initial-subscription declines include a live checkout recovery
token in the delayed payment-failed notice. Inline response-loss replay reads
the durable transition without fresh method or purchase context.

Add the native PostgreSQL reconciliation port, atomic exact-attempt application,
attributed failure handoff, proof-backed absence reopen receipts and cumulative
refund evidence. Install the complete migration chain; absence auto-reopen stays
off, and immutable prepared dispatch receipts still require explicit due-reopen
consumption before later host execution.

Refunds preserve original settlement money, subscription service and paid-cycle
history. The native `commerce.order.refunded` event remains status-only;
financial customer messaging uses `commerce.order.refund_processed`, gated by
accepted same-currency evidence. Historical unattributed attempts and dunning
cases retain named refusal paths. Refund creation and provider activation are
outside this change.

A correlated failed webhook hands off dunning independently of its financial
result kind. If the direct result committed first, the handoff uses its original
attempt-bound failure receipt; duplicate delivery does not repeat money, retry
stages, recovery authority or notices.

- Add explicit card provider composition over native PostgreSQL payment, method-reference, reconciliation and retry owners. Prepared requests commit before dispatch; uncertain/replayed requests never dispatch again. Customer, client, order and save-card inputs and redacted finalization facts pass through the neutral factory additively.
- Bind timestamped verified ingress, immutable failure rungs, attributed dunning, recorded method replacement and evidence-gated cumulative refunds. Preserve provider time separately from first receipt; untimestamped card provider readback remains ambiguous.
- Validate addressed recorded-method authority before renewal dispatch, keep untimestamped native source/return carriers absent, replay finalized SCA refusals through the durable refusal owner, and acknowledge exact-attempt refusals for superseded or unresolved success events using their durable attribution, including unresolved redelivery after finalization.
- Keep default sandbox bindings and existing managed exports. The native rail supports the two reference payment providers; a third provider needs the provider-profile refactor. The supplied portable composition selects card provider only; live activation and the second reference provider's portable composition remain separate.

Migration: Install the complete native catalogue through `20261114120000_payment_reconciliation_refund_evidence.sql`, then explicitly compose the payment rail and renewal webhook/lifecycle/retry ports together. Historical method refs require owner-authorized registration; no automatic backfill is supplied. No SQL migration is added.

Known limits for the complete set: The native rail supports the two reference payment providers; a third provider needs the provider-profile refactor. The second reference provider's portable composition and the provider-profile refactor are deferred to a later set. Provider qualification is limited to fake-client proof; no live provider qualification is claimed. The starter still selects sandbox payments by default.
## [0.41.0]

- Publishable on the npm `latest` dist-tag as `0.41.0`, from tag
  `openlup-platform-v0.41.0`.

- Add the experimental `payments/testing` subpath with the existing conformance runner and a provider-neutral scripted transport fake. Optional safety fixtures exercise capability/refusal parity, network ambiguity, signed webhook replay, invalid money, partial amounts and chargebacks without live access. Existing adapter behavior and imports remain unchanged.
- Reserve the measured platform artifact budget for the next payments implementation part; individual feature rows share these caps.
Migration: `runPaymentAdapterConformance` now takes `readonly PaymentAdapterTestSubject[]`. That named type is the previous subject with its `verification` fixtures plus an optional `safety` member, so existing callers compile and run unchanged and need no action.
## [0.40.0]

- Publishable on the npm `latest` dist-tag as `0.40.0`, from tag
  `openlup-platform-v0.40.0`.

- Add experimental neutral ecommerce-event contracts, retained paid-time source snapshots and explicit PostgreSQL projection through the existing outbox. Paid orders, nonfinancial refund status, checkout qualification and subscription lifecycle facts keep source identities separate from delivery attempts.
- Extend `@openlup/platform/communications/klaviyo` with separately qualified events using the account's existing pacing and cooldown. Provider acceptance remains distinct from ingestion; pending scope, historical import and stale authority refuse before HTTP.
- Ship offline wiring recipes for transactional delivery, marketing refusals and frozen event replay. Local fixtures do not qualify provider accounts or activate any route, job or flow.

Migration: apply the complete packaged migration chain before composing the new projection. Select the fixed live cutoff, account/environment and mapping explicitly; register actual privacy/retention policy and preserve pending duties during recovery. Existing installations do not export events automatically.

Require the complete declared scope set for the opt-in marketing adapter's consent-push capability, including profile write permission. Missing evidence remains verification-pending before provider HTTP. Preserve the existing transport outcome contract and clarify host retry, delivery and adapter-selection responsibilities.

- Stop shipping `AGENT_CONTEXT.md`. Use core's `openlup-context` and the reader guide shipped in `@openlup/core`.
## [0.39.0]

- Publishable on the npm `latest` dist-tag as `0.39.0`, from tag
  `openlup-platform-v0.39.0`.

- Add service-only checkout recovery snapshots, nullable order lineage, capability-gated expired inspection and an adopter-owned content validation fence. Inspection grants no payment authority and creates no replacement; renewal orders refuse.

Migration: Apply the additive native-store forward before composing the new readers. Existing lineage remains null. The self-FKs restrict deletion, and each immediate predecessor can have one replacement.

- @openlup/platform size growth: Inspection, lineage readers and the validation policy fit the inherited package limits; no cap adjustment is required.

- Add safety-first expired initial checkout recreation with frozen commercial validation, one permanent linked replacement, source-payment checks at first runtime admission, native purchase compensation and a shared adopter content fence. A replacement initial subscription gets a new provisional declaration; renewal cycles refuse. Native payment evidence qualification is limited to the sandbox owner; real-provider paths retain their named refusal.

Migration: Apply the complete catalogue through `20261110280000_checkout_recovery_buyer_snapshot.sql`, which preserves snapshot absence during preparation. No history is backfilled and no predecessor or live subscription is reopened. Hosts bind authority, quote extensions and a transaction-scoped sandbox runtime.

- @openlup/platform size growth: The packed cap is 3,023,741 B, adding 2% to the hosted 2,964,451 B measure; the approved unpacked, code/documentation and file-count limits are retained.

- Add configured checkout reminder waves with distinct live links, atomic event/token capture, recent-payment suppression and confirmed first-send evidence before the final wave.
- Add reservation-backed one-time checkout expiry, provisional initial-checkout abandonment and idempotent expired-notice reconciliation. Live subscriptions and renewal-cycle checkout recovery remain excluded.
- Add lazy scheduled-job and authenticated HTTP composition plus a recovery-specific confirmed-send receipt adapter; other mail paths retain their behavior. Host schedules, pages, browser journeys and expired-order recreation require separate composition.

- Fix a defect: an expired-checkout notice must not carry a link that is already expired; emit the same notice without a token when its recovery deadline has elapsed.

- Package size: code measures 2,338,375 gzip bytes against its prior 2,336,415-byte cap (+1,960 B), retaining the reviewed cap of 2,385,143 B (measured × 1.02, rounded up). Documentation measures 80,526 gzip bytes and fits the retained 0.38.0 cap of 81,230 B. Tarball, unpacked and file caps are unchanged.

Migration: Apply the complete platform chain through `20261110100000_checkout_recovery_waves.sql`. The widened order-status CHECK retains `NOT VALID` and does not revalidate historical rows. New service entry points use closed execution grants; existing entry-point headers and ACLs remain unchanged. Supply a distinct delivery profile and explicit host timing, lease, batch and copy configuration before enabling a job.

- Add owned account history, customer profile edits and acknowledged invoice correction requests. Profile replay uses recorded event keys and returns current state; its write and event append remain separate commits. Correction request keys are stored without deduplication.
- Add an explicit account-event privacy contributor and exact-row finite transfer classification. Event payloads may contain personal data; identity field clearing does not erase them. Export reports unavailable coverage. Erasure requires a configured reader and an explicit retain assessment; the retention receipt preserves payloads even when that reader reports unavailable export coverage. Missing reader or unresolved disposition refuses erasure.

- Package inventory includes the account-event source, SQL and guidance; the larger merged package caps are retained.

Migration:

Install the complete selected native prefix through `20261110120000_customer_account_events.sql`, bind the authenticated principal/client scope and validation policy, and register the privacy contributor. Saved addresses, billing profiles and starter editors remain separate work.

- Add signed-in checkout recovery start and continuation-cookie buyer payment links. Customer issuance preserves earlier links; buyer mail atomically queues one token and event per configured order bucket. Renewal-cycle orders retain separate recovery.
- Elapsed deadlines return the existing refusal or account/checkout fallback without a dead link. Apply the complete native migration chain before selecting these ports.
- Account navigation, HTTP registration, transactional transport and the embedded-browser control remain host bindings.
- Package inventory grows by nine files for the customer entry points and SQL projection; inherited package caps are retained.

- Add a private customer address book with owned read/save/canonical-reuse/default/delete ports, existing account events and explicit privacy/finite-transfer coverage. Subscription usage pointers support active/paused deletion refusal; saved-address selection and preference consumption remain separate.

Migration:

Install the full selected native catalogue through `20261110190000_customer_saved_addresses.sql`. Select `shipping` and host validation/copy/readers explicitly. Clear, write and event append remain separate commits; replay reads current state. Foreign/missing entity deletion remains a zero-row acknowledgement. The saved-address privacy owner erases saved rows; account-event retention and immutable destination ownership remain separate.

The documentation cap adds 2% headroom for the new guide footprint; packed, unpacked, code and file caps and the released baseline are retained.

- Fence provider-command initiation against both native and operator parcel cancellation with a shared/exclusive transactional advisory gate. Exclude cancelled parcels before the claim limit and recheck after locking, preserving queued records and live-parcel ordering, replay and submission during address changes.

Migration:

Install the complete selected native prefix through `20261110155000_fulfillment_parcel_status_fence.sql`, including its operator-transaction predecessor. Both cancellations take the dedicated parcel gate exclusively; enqueue, claim and submission share it. Enqueue retains its original parcel lock; claim and submission add none. Cancelled parcels refuse enqueue/submission with the existing command-fence conflict, and claim skips them. Function headers, owner and ACL remain unchanged. The locks cover ledger transitions, not the provider call; cancellation keeps its existing in-flight-effect guards. Outcome recording and provider behavior are unchanged.

The two cancellation routines and provider-command enqueue, claim and submission require READ COMMITTED isolation.

- Allow a preprovisioned Commerce operator with active human admin membership and no control row to resolve for OMS commands. Preserve the existing active machine-control route, SQL STABLE invoker header and ACL.

Migration:

Install the complete selected native prefix through `20261110160000_oms_human_operator_admission.sql`. The owner must provision one Commerce row per human admin and never delete it; withdraw authority by revoking membership. The existing creator ON DELETE SET NULL hazard remains. Hosts enforce human-admin admission and resolve before every command and replay. Starter route binding is separate.

- The documentation cap includes 2% headroom over the merged measurement. Other caps and the released baseline are retained.

- Unpaid operator cancellation now serializes with payment attempts and truth,
  refuses unresolved or moved money, records one audit and releases exactly the
  order's held purchase reservations. Late captures retain operator review.
- Manual external-refund marking records paid-to-refunded status without a
  provider call or refund notification/accounting reversal event. Genuine refund
  sources retain their duties; active subscriptions remain unchanged.

Migration: Apply the complete native catalogue through
`20261110200000_operator_order_commands.sql` before using these command semantics.
Existing function headers and privileges remain unchanged; private attempt reads
use a bounded owned command rather than additional table grants.

- Package size: documentation measured 83,296 B against an 83,177 B cap
  (+119 B); the documentation cap is now 84,962 B, including 2% headroom.
  The whole-tarball packed cap is unchanged.

Manual refund marks retain non-object order metadata under `previousMetadata`
and always record the manual source explicitly.

- Add the active-human operator order-payment-link handler and closed PostgreSQL store. Operator issuance records admission, revokes previous same-order checkout links, mints and optionally queues recovery mail, then records its outcome. Customer/service issuance and payment-case recovery keep their existing behavior.
- Configure operator lifetime and recovery window explicitly. Copy returns the token; email reports queued only after per-token durable handoff. Elapsed deadlines and renewal-cycle orders refuse without minting.
- The shared expiry-policy factory accepts an optional recovery window; existing callers keep its current default. Apply the complete native migration chain before selecting the new store. Operator UI, host registration and expired-order recreation remain separate.

Add explicit native operator replacement and complete parcel cancellation with exact per-parcel reservation generations, frozen preparation contact and destination, durable provider-cancel evidence, cancellation-event suppression and latest-parcel OMS reads. Legacy parcels without recorded reservations cancel with an explicit zero-release disposition; provider-confirmed paid cancellation refuses when recorded order mode is absent. Replacement preparation retains the original selection references and pickup-point provider. Ordinary cancellation refuses existing permanent dispatch evidence and accepted, submitting or uncertain provider commands under the parcel lock; this does not fence a later command enqueue. Neither journey settles a refund or confirms replacement arrival.

Migration: Apply the complete appended native catalogue before selecting these callbacks. To opt in, compose `{ ...createNativeUnsupportedFulfillmentPorts(), ...createPostgresFulfillmentOperatorPort(executor, { providerRef, stockSourceKey }) }` in place of the unsupported replacement/cancellation callbacks; keep host authentication and authorization. Supply `createPostgresParcelReservationConsumption(executor)` to the existing `markProviderStockConsumed` effect composition for exact parcel reservation consumption. Existing transaction lanes remain structurally compatible. Handle the cancellation response's added reservation count/disposition, and keep legacy manual stock correction and unknown-mode cancellation outside this path. Hosts retaining the unsupported factory need no callback change.

- @openlup/platform size growth: Native operator transactions add exact parcel associations, reservation generations, durable receipts and provider observations to the package. The transactions and dispatch guards fit the existing unpacked, packed, code, documentation and file-count limits.

- Native parcel preparation captures a private, minimal recipient and delivery-selection snapshot alongside the immutable destination. Dispatch evidence and public commerce projections do not expose that snapshot.
- The fulfillment privacy contributor exports those contacts and retained erasure markers through the existing personal-data workflow. It erases the contact payload while retaining a payload-free marker, with an explicit pseudonymous retention disposition, that prevents legacy inference from recreating it. Native retained-store transfer carries the snapshot and erasure marker with its parcel.
- Legacy contact resolution preserves canonical-override fences, validates the destination and freezes the inferred contact atomically. Replacement creation remains a separate capability.
- Preserve the selection's provider reference and the pickup point's provider in both native capture and bounded legacy inference. Ordinary preparation reuses the first contact and selection after profile defaults change, including while a dispatch reference remains draft; equal repeats preserve the capture time. Erasure cannot recreate the payload. Existing explicit dispatch-context edits remain available, while private contact correction is outside this capability.

Migration: Apply the complete appended native catalogue before using native parcel preparation. Hosts composing personal-data operations must register `createFulfillmentParcelContactPrivacyContributor` from `@openlup/platform/identity` and require contributor ID `fulfillment-parcel-contacts`; retain the existing identity contributor and subscription erasure veto. The reference Node composition does this explicitly.

- @openlup/platform size growth: Private parcel contact capture, privacy and finite transfer fit the inherited package limits after integration; no cap adjustment is required.

Add an opt-in sized future-plan editor with complete unchanged-line price
agreements, changed-only quoting, host-owned need/exclusion/catalogue ports,
transactional fact equality and current SKU admission. Explicit accepted consent
binds classic subscriptions atomically; preview and abandonment keep classic.
Direct/reverse binding writes refuse. Renewal uses the stored merged agreements.
Public declarations are additive and require a minor package-set release.
This source preview supplies no sized acquisition, account UI or catalogue
publication-head fence and activates no deployment or release.

Selected catalogue evidence (including document revision/digest, physical size,
exclusions and stock) is retained in the preview ledger and compared by existing
SQL equality. The host rereads and compares it in the apply transaction; catalogue
rows are not locked, so concurrent catalogue publication remains the
publication-fence limit.

Migration: extend `assertCurrentFacts` to reread and compare its selected catalogue
facts argument on the supplied transaction connection. Recreate outstanding
sized previews after upgrading; older previews lack the catalogue evidence.

- Fixed timed auto-resume after a paid first order whose native shipment has been delivered. Historical paid cycles and completed activations no longer keep a finite pause open; next-cycle orders and unfinished renewal or activation work still block safely.

Migration: `20261109150000_subscription_auto_resume_paid_history.sql` replaces only `subscription_auto_resume_due(integer,timestamptz)`, preserving its remaining guards, event, monotonic cadence roll-forward, header, owner and execution privileges.

- A timed pause shifts the next cycle by the pause length and never brings it earlier. Auto-resume and the pause reminder use the stored window duration, with reminders clamped to the pause end and auto-resume clamped to execution time; manual customer resume is unchanged.

Migration: `20261110105000_subscription_pause_duration.sql` replaces only the timed auto-resume function and the pause-reminder producer, preserving their skip guards, headers, owners and execution privileges.

- Add one atomic, service-only checkout payment guidance read with exact token/attempt binding, captured-observation suppression, bounded correlated evidence and validation-only status composition. Generic sandbox refusals use Core derivation; method, operation and advice remain unknown. Real-provider paths retain their named refusal and existing payment-owner closure. Legacy status responses retain capability opt-in and fallback.

Migration: Apply the additive guidance forward after checkout recreation. No token writes, table, backfill, lifecycle change or existing-function replacement is included.

- @openlup/platform size growth: Guidance fits the inherited approved package limits, including the 4,211 code-file limit; no cap adjustment is required.

- Accept the native activation owner's `active` state and cover native-to-HTTP status projection on legacy and both qualified runtimes, including capability opt-in, strict legacy output, read fallback, revocation and activated checkout.

- Add the experimental native operator shipment command factory for atomic label evidence, exact reservation consumption at handoff and tracking chronology with server actor and durable replay evidence.
- Preserve earlier-only delivered replay through the arrival recorder, operator-authorized latest-operation reads and fail-soft accounting composition after handoff. Historical missing reservation sets return a named zero-consumption result; unattributed cross-order tracking references refuse with the conflicting order reference. The documented limits describe manual resolution.

Migration: Apply the complete native catalogue through
`20261110230000_operator_shipment_commands.sql` before selecting these stores.
Tracking-reference writes through `fulfillment_record_evidence` (including spine
`recordTracking` with an evidence channel) require explicit
`metadata.providerKind` and READ COMMITTED. Missing provider identity or another
isolation level refuses before writing; non-tracking evidence is unchanged.

Install the complete selected native catalogue through `20261110230000_operator_shipment_commands.sql`. Hosts retain administrator authorization, provider selection, duty policy and connection ownership. No operator UI or live carrier call is added.

- The approved packed-byte cap of 3,023,741 B is retained. The higher approved code-file cap of 4,211 is retained; its prior measurement was 4,128 files plus 2% headroom. The released baseline is unchanged.
- Tracking-reference writers require READ COMMITTED and an explicit provider namespace, including shared shipment evidence. Exact handoff receipts replay before any new status transition.

Label URLs are durable operator-only operation evidence, and the full label and
tracking requests retain raw provider payloads/events in private operator
receipts. Hosts authorize these reads and govern retention of records and
backup/transfer copies; there is no automatic expiry or purge. Do not forward
operation payloads to customer routes. Replay preserves original evidence.

- Return requests bind the authenticated customer to an owned order before
  command-key lookup. Fresh requests accept paid/fulfilled orders, with one line
  per item and quantity capped at the ordered quantity.
- New receipts normalize key/note whitespace, UUIDs, line order, SKU and
  disposition defaults. Historical receipts retain their stored fingerprint;
  historical NULL SKU means not recorded. Hosts declare a subset of stored reasons.
- Partial approval requires an amount. Approved/rejected decisions produce
  deduplicated intent events; request creation produces none. Receive, restock,
  provider refund and subscription lifecycle actions remain separate.

Migration: apply the complete native catalogue through
`20261110210000_return_request_decisions.sql`. Existing primitive headers and
privileges remain unchanged. Historical replay uses a bounded owned command;
there is no additional runtime SELECT grant on return lines.

Historical and canonical key aliases are resolved by operation type and stored
fingerprint version before creation. Unique matches replay their own request ID;
ambiguous matches refuse uniformly. A historical request cannot act as a decision
receipt through a suffixed key. Existing receipts are retained unchanged.

- Select an owned saved shipping or both-kind address for future subscription deliveries. Preserve nullable saved recipients, replay precedence and immutable claimed destinations. Newly typed addresses still require a recipient; a successful typed change clears the saved selection. Keep the existing typed destination reader and use the additive saved-aware reader for nullable saved snapshots. First parcel-contact capture preserves null saved recipients without substituting customer names or address labels; typed/legacy fallback is unchanged.
- Add scoped delivery/payment preferences, explicit server handlers and redacted checkout hints that remain unapplied. Fresh renewal metadata selects complete delivery preferences before an anchor fallback; payment instruments and cycle alignment remain unchanged.

Migration: install the complete native catalogue through `20261110240000_subscription_saved_address_selection.sql`. New closed routines grant EXECUTE only to service_role; raw table access is limited to client-ID absorption census. Register the explicit preference privacy contributor for export and subject erasure. Native finite transfer carries exact rows to qualified targets; managed-source nonempty preferences refuse without a typed path. Saved snapshots keep existing privacy boundaries; destination-row erasure and starter binding are not added.

- Package size: saved selection, private preference routines and server contracts add SQL and portable source. Crossed packed, unpacked and documentation budgets use measured contents with 2% headroom; code and file limits are retained, and the released baseline is unchanged.

- Add sandbox token payment and exact cookie-only inline retry on the existing intent and durable attempt owner. Token admission rechecks bearer ownership; inline admission requires the exact failed predecessor, failed intent and permitted method action. Transition/nonce/rail replay rotates the replacement cookie without redispatch, with safe polling when action readback lags. Both fresh paths reuse the injected first-purchase hold wrapper. Renewal cycles refuse; initial declarations remain eligible. Verified ingress retains settlement ownership and other rails keep their named native refusal.

Migration: Apply the additive checkout-attempt admission forward after atomic guidance. The single forward creates two service-only entry points without replacing existing functions or adding storage. Bind an explicit synthetic-method registry and purchase-context policy for inline retry; no method taxonomy is inferred from opaque references. Host routing and browser journeys remain separate.

- Add owned customer billing profile CRUD and strict request/handler binding, preserving separate default-clear/write/event failures and stored request identifiers without deduplication.
- Freeze buyer inputs on first native duty capture, including payment truth and retained sources collected by the sweep. The selected billing invoice store reads the component for later fiscal composition and validates installation. Existing owed duties are never backfilled on replay. Preserve line2 and source/profile/address references in additive public fields and provider projection. Profile edits leave existing invoice facts and issued bytes unchanged; later requests use the new profile.

Migration: install the complete native catalogue through `20261110270000_invoicing_duty_buyer_capture.sql`. Bind the selected billing invoice store and its frozen reader before fiscal composition. Register the explicit billing privacy contributor: editable profiles erase, invoice components retain under the invoicing owner. Finite native transfer carries exact rows to qualified targets. New routines grant EXECUTE only to service_role; raw access is limited to profile client-ID absorption census. Generic native duty capture now freezes buyer inputs by default; pre-existing duties and historical facts remain unchanged. Follow the first-duty buyer-capture migration guidance for recorded destinations, order-owned handoff shipments and capture-fault limits. No automatic checkout application, registry workflow, starter UI or fiscal provider qualification is added.

Package caps: code 2,513,518 B, documentation 92,404 B and 4,435 files retain the reviewed headroom for the crossed classes. Other limits and the released baseline remain unchanged.

Native invoicing freezes the lossless buyer component atomically when an original owed duty is first captured, including the payment-truth path. Selection keeps order facts, owned default/latest billing profile and address, then the marked shipping fallback, including the second address line and provenance. No opt-in or payment-side account-data binding is required.

Existing duties and documents never acquire a buyer component later. The selected billing invoice store reads the component for fiscal composition and validates installation; profile edits leave captured facts and issued bytes unchanged. Private access, invoice retention and exact native transfer remain under their existing owners.

Migration: install the complete native catalogue through `20261110270000_invoicing_duty_buyer_capture.sql`. Record the owned order destination before capture: missing data refuses with `commerce_destination_unavailable`. A handoff source must name a shipment owned by that order, or capture refuses with `customer_billing_shipment_mismatch`. Payment truth absorbs these as bounded retryable capture faults without rolling back money; the retained-source sweep marks the source `faulted` when its eight-attempt ceiling is reached. Correct the source while it remains retryable. After it is faulted, the sweep excludes it and there is no supported operator reset/requeue command; recording a destination alone does not resume it. Escalate for an invoicing-owned recovery procedure rather than changing or deleting ledger rows.

Compose `createCustomerBillingPrivacyContributor` with required ID `customer-billing` even without selecting the billing invoice store, as described in the identity privacy guidance. The Node reference host composes it alongside its identity, subscription and parcel-contact contributors. Editable profiles erase; frozen invoice buyers retain under the existing invoicing owner.

- Fix expired checkout recreation creating an empty invoice buyer snapshot when the source has none. Preparation now preserves absence so first-duty capture selects the owned billing profile/address, then the marked shipping fallback. Recorded snapshots, including explicit empty objects, remain unchanged; capture replay and later profile edits preserve frozen buyer facts.

Migration: Apply the complete native catalogue through `20261110280000_checkout_recovery_buyer_snapshot.sql`. The forward replaces only the preparation function; it adds no backfill and changes no buyer selector, lineage, payment authority or grants.

### Fixed

- The migration runner refused its own ledger on PostgreSQL 16.16, 17.12 and later minors, which set attribute options on new columns. It now accepts only the numeric `pg_attver` version marker and still refuses any other attribute option.

### Known issue in 0.31.0 through 0.38.0

- In 0.31.0 through 0.38.0, fresh installations and restored databases on those PostgreSQL minors are refused by the migration runner. Upgrade to this release before installing or restoring.
## [0.38.0]

- Publishable on the npm `latest` dist-tag as `0.38.0`, from tag
  `openlup-platform-v0.38.0`.

Checkout recovery links for one admitted purchase now coexist until expiry or
payment. Identical-hash replay and cross-order refusal remain unchanged. Pending
renewal-cycle orders refuse checkout issuance. Payment-case links still rotate,
with issuance serialized on the pending order; the separate actor issuer also
retains rotation. Install the complete native migration chain before using the
updated checkout issuer.

Add the opt-in classic package repricer and PostgreSQL preview/apply binding. Content-keyed one-use previews accept a separate apply key; future renewal terms retain accepted line pricing. Both quote and apply read the configured minimum base units. Apply the package-editor forward through the selected migration plan before composing native account reads or the editor. Hosts supply authenticated ownership, composition mapping and a promotion-free server-authoritative quote engine.

- Declare npm `keywords`, a `homepage` pointing at the package README in the
  source repository, and the issue tracker as `bugs`, so registry search and
  package pages lead to the documentation and to issue reports.

Replay a completed classic package-edit key before repricing or configuration reads, preserving its originally recorded result after a price change. Fresh commands still require a matching current quote.

- Export `./package.json`, so tooling and agents can read the installed
  version and metadata with `import.meta.resolve("@openlup/platform/package.json")` or
  a JSON import. It adds no code entry point.

Fence late retry case observations after lifecycle closure, including after a
later resume. Timed auto-resume now skips ineligible windows without failure,
rolls forward by whole cadences and records one system event; the lifecycle
messenger maps that event to the resumed confirmation.

Expose `createPostgresSubscriptionAutoResume` through `subscriptions` and trusted
`CycleRetryCadence.backoffHours` configuration through native retry stores and
bindings. Defaults and terminating failure-class behavior remain unchanged.
Install the complete native migration catalogue before selecting these entries.

Migration: Existing retry-store callers keep their one-argument construction and
24/72/168-hour defaults. To override timing, pass `{ backoffHours }` as the
store's second argument or `retryCadence` in the native binding's retry options.
Install the complete catalogue including the new timing overload first. Hosts
may then bind `createPostgresSubscriptionAutoResume(executor).run` to their
scheduler; construction schedules no work. No browser policy field is added.

- Add an explicitly selected native winback worker with subscription-wide send
  deduplication, configurable cancellation age and retention consent, failed-send
  retry and durable receipt recovery, including retained episode-key acceptances.

Migration: apply `20261106140000_subscriber_winback_policy.sql` through the
complete selected catalogue before composing `createPostgresSubscriptionWinback`.
Provide the existing delivery rail and localized account-link binding. Configure
`subscriber_winback_policy` explicitly; omitted fields retain consent required
and the inclusive 14-day / exclusive 120-day window. Account consent capture and
charge-confirmed reactivation remain host composition.

- Close recovery and unpaid obligations on explicit pause/cancellation. Add
  confirmed order-now/reactivation commands, trusted lifecycle timing terms and
  structured retention evidence through the existing subscription entries.

Migration: apply the lifecycle-closure forward before selecting these command
bindings. Hosts may provide `lifecycleTerms` and `retentionReasonCodes`; existing
SQL signatures retain their prior timing defaults. Send literal charge-timing
confirmation for order now/reactivation. Stored receipt replays keep their
accepted results; legacy survey strings remain supported.

Native subscription reminder production now applies configured eligibility before
consuming the renewal-day identity and retains the exact queued charge instant.
Pause notices use window identity and recheck resolution before delivery. At-risk
notices retain cause/day history for accepted deliveries and disabled templates.
Operator notices use distinct recipients, fresh-only eligibility and fenced claims.

The existing subscriptions entry gains optional notice timing/cap configuration
and an explicit operator binder. Hosts continue to own calendar labels, copy,
delivery-window estimation and recipient-bound rendering through the trusted binder.
Imported or uncorrelated starter history uses standard freshness and may miss an
early reminder. Real provider acceptance/idempotency remains a host prerequisite.

- Fix timed auto-resume remaining paused after its first paid order has been
  delivered. Historical fulfilled orders no longer block; in-flight orders and
  orders in the existing paid/fulfilling/fulfilled allowlist on the next date
  still prevent stacked deliveries. Cancelled pause-closure orders do not block.

Migration: apply `20261109113000_subscription_auto_resume_delivered_history.sql`
through the complete selected catalogue. The function header, privileges, other
eligibility guards, event identity and whole-cadence roll-forward are unchanged.

Add seven exact subscription edit levers through the existing preview/apply
binding, preserving individual line IDs, fixed-total mix, configured plan/portion
sizing, accepted recurring pricing and replay-first receipts. Reduced mode must
strictly reduce units; full restoration is permitted. Install the additive
exact-lever migration after the shared package editor. Host routes and portal
controls remain application composition.

These levers are opt-in and API-only; hosts supply routes and portal controls.
## [0.37.0]

- Publishable on the npm `latest` dist-tag as `0.37.0`, from tag
  `openlup-platform-v0.37.0`.

- @openlup/platform size growth: 987 shipped declaration maps contribute 227,397 packed bytes in an archive comparison, alongside the native commerce, account and fulfillment surfaces and their complete migration histories.

- Ship declaration maps that navigate to the packaged TypeScript sources,
  consumer-first installation guidance and release-tagged agent source citations.
- Allow Node `>=24` while
  retaining Node 24 for contributor verification. Pin exact package versions and
  upgrade the OpenLup set together.
- Add the installed package agent guide, checked subpath maturity table and
  compiled public-export wiring example. Raise artifact limits only for the
  measured declaration-map cost; no runtime, exports or SQL changes.

- Add the Node-only `openlup` application command-line tool and `verifyApp`
  for application-owned upgrade planning, diagnosis and verification. These
  tools preserve explicit host authority and do not activate an application.
- Include two later-phase preparation changes: derive native forward shapes
  from issued registry slots, and omit recognized inventory-admission busy
  rows from renewal batch results without masking other failures.
- Calculate the second-delivery renewal discount with exact integer arithmetic,
  preserving the promised product amount without floating-point rounding drift.
- Use the package quote engine for the starter's first-subscription offer and
  recheck its second-delivery promise against current terms, refusing a stale
  promise before checkout rather than accepting an outdated amount.

- Apply retry recovery effects only after payment truth confirms an applied
  captured settlement. Captures retained for review keep their evidence without
  advancing the renewal counter, restoring stock or recording paid recovery.
- Return `payment_failed` for non-paid recovery readback; the retry driver reports
  a row error for reconciliation. Exact evidence redelivery remains idempotent;
  genuinely paid recovery and its stored receipts retain their behavior.

Migration: install `20261106060000_subscription_retry_recovery_truth.sql` before selecting the updated retry
adapter. Treat a non-paid recovery result as unresolved payment evidence and
inspect its payment-truth review record; do not synthesize settlement or retry a
charge from that result. Existing paid recovery receipts continue to replay.

Historical recovery receipts are checked against payment truth before replay.
Previously misapplied counter or stock changes require reconciliation; this
forward preserves those historical rows instead of reversing them automatically.

- Package the complete canonical PostgreSQL migration histories, including
  qualified-v2 and restricted qualified-admin, with a generated drift-checked
  manifest. Add `createPlatformPostgresMigrationRunner` to `/migrations` for
  explicit installation/status through the existing executor without a checkout.
  The package factory requires an explicit installation selection; the repository
  legacy default and low-level runner API remain unchanged. Existing units
  keep their SQL bytes, ledger paths, hashes and order; no new forward is added.

Migration: fresh consumers select a qualified generation and provision its
existing PostgreSQL 16 role profile before calling apply. Install the optional
`pg` peer. Existing histories cannot change generation. Managed history and
application activation are unaffected.

- Add `runCommunicationsAdapterConformance` and its subject/evidence types to the
  existing communications entry for offline email and marketing-sync fixtures.
  Findings give a bounded fix/recheck; passing fixtures do not qualify a provider.

Add the opt-in PostgreSQL checkout recovery token port for trusted admitted-order
hosts. It supports principal-less contacts, creation-plus-24-hour expiry,
replay-safe issuance and initial subscription facts. Issuing a new link ends the
previous link of the same order.

- Isolate authenticated subscription pause and bundle command keys from system event keys using the existing principal-scoped command hash. New actor events and quotes carry principal-bound derivation provenance; unmarked rows at a derived key refuse as ambiguous rather than replaying.
- Reject supplied keys starting with `command:` at pause, bundle preview and bundle apply, including historical raw keys with that prefix. Non-reserved, unmarked legacy history replays only for the same owner and action, with matching accepted quote proof for bundles. Another customer action refuses; a raw system event is bypassed.
- Graduation, cadence normalization and dunning exhaustion preserve a legacy foreign event at their predictable key and select a prefixed system identity, so old customer keys cannot block or suppress system evidence.

Migration: apply the complete selected catalogue through `20261106050000_customer_command_key_isolation.sql` before serving customer commands. The forward adds nullable quote provenance and replaces function bodies while retaining existing privileges and history. It neither re-keys history nor backfills markers. Keep the matching package runtime for graduation collision handling; rolling back to earlier writers restores the old collision behavior.

- Add actor-owned account choices, grants and withdrawals for the independent
  newsletter and gifts-and-discounts marketing purposes, with durable provenance,
  suppression precedence and idempotent replay. Retain consent history and trusted
  sync target configuration through connected native-store capture and restore.
- Record withdrawals locally even when the email or sync target is unusable;
  successful withdrawals can return a null `workId`. Provider sync requires a
  usable recipient and enabled target. Replay never backfills deferred work.

Migration: apply `20261101232000_customer_account_consents.sql` through the
selected native migration sequence before using these actor routines. Use the
owner-documented unsynced-denial query to inspect withdrawals without work;
reconcile current choices before provider action. Existing actor setters retain
their served behavior. This introduces no provider retry worker or erasure path.

- Add the host-only `createPostgresContactClientRegistrar` identity factory for
  guest checkout contact resolution. Exact email matching converges concurrent
  calls on one client; optional profile defaults and journey facts refresh only
  unlinked contacts. Linked rows remain untouched, and erased shells refuse
  while a freed address starts a fresh contact. Hosts own requester quotas,
  guest response shaping and contact retention.

- Add the experimental `fulfillment/native` `createNativeFulfillmentBinding` locked dispatch-preparation binding
  with host-owned contribution composition and an explicit, default-off captured fulfillment dispatch adapter. Captures
  are offline synthetic evidence, with exact preparation matching and replay;
  they do not qualify a provider or record physical delivery. Native commerce
  list/detail reads retain their existing refusal.

### Native account reads

- Extend account-support with explicit native reads for owned order persistence,
  subscription evidence, existing actor snapshots and newsletter withdrawal.
  Missing saved profile/events sources refuse by section. Historical summaries
  retain recorded amounts while detail without captured money refuses. Paid
  activation gaps appear on owned orders, without invented subscriptions.
  Consent choices/grants use the separate consent lifecycle; saved flags
  never establish evaluator consent.

### Native OMS, returns and support store bindings

Expose the existing PostgreSQL OMS control, reduced control-plane, delivered
system-hold recovery, returns and customer-support journey stores through explicit
platform subpaths. Reference imports delegate to the same factories and error
constructors. Portable support read schemas have a separate browser-safe entry;
the existing contracts entry remains type-only. Existing SQL, replay and named
refusal boundaries are preserved. No rich OMS projection or diagnostic store is
added.

Migration: Existing source imports remain thin facades. Installed consumers select
`commerce/server/postgres`, `account-support/postgres` and, for browser validation,
`account-support/read-contracts`. Supply the existing restricted runtime executor
or connection and trusted operator context; select the optional `pg` peer for
connection-owning stores. No SQL or data migration is added. Rich OMS projections
and the existing unsupported commands retain their refusals.

Expose the existing PostgreSQL bundle admin write store, shared marshalling and error constructors through the catalog entry. Reference facades preserve constructor identity and existing SQLSTATE mapping. The native binding now encodes all three bundle JSON parameters for pg, restoring composition writes while preserving JSON values and SQL null defaults. Shared managed marshalling, SQL, roles and authorization remain unchanged.

- Add `commerce/server/native-checkout` for restricted-runtime native draft
  persistence. It preserves quote and draft money snapshots, replays one durable
  receipt and refuses changed input without superseding or paying the order.
  Existing native money-shape limits remain; no SQL or managed behavior changes.

Add experimental `invoicing/postgres`: explicitly selected captured sandbox
provider, append-only non-fiscal PDFs, and principal-owned native invoice
history and download tickets. Preserve correction lineage, stored currency,
replay and missing-evidence refusals; managed behaviour remains unchanged.

Native order drafts accept
configured threshold delivery after product discounts
and serialize acquisition capacity through a narrow runtime lock helper. The
shipping entry adds a quote presentation helper for paid, free and stale terms;
the local invoice constructor includes effective delivery as a separate line.
Apply the complete native migration chain before selecting the new checkout
behavior. Managed hosts and provider activation are unchanged.

Add native order, subscription and shipment destination authority through
`commerce/server/destinations` and the bounded operator address branch. Exact
replay retains applicability; changed input and stale template versions refuse.
Dispatch-owned parcels keep their frozen address with `applied_from_next_parcel`.
The subscription event and deduplicated confirmation outbox commit atomically;
mail dispatch stays host-bound. Private address and binding rows join bounded
store transfer. No saved address book, destination privacy export/erasure, money
or delivery-alignment change. Hosts must display next-parcel applicability and
install the complete catalogue before composing this experimental entry.

Migration: Install the complete native catalogue before binding
`createPostgresDestinationPort`. Native operator address calls previously
returned the authority-unavailable refusal; they now use the bounded address
routine. Handle `applied_from_next_parcel` explicitly and show that the frozen
parcel retains its old destination. Do not treat it as fully applied current
delivery. The managed result type is unchanged. Hosts must bind checkout and
authoritative shipment reads themselves; no saved-address or mail route is added.

- Native lifecycle delivery now routes operator payment-repair notices through
  their latest customer failure template, requeues transient delivery failures
  and bounds recovered history by current case truth and configurable recency.
- Optional dispatch policy configures claim leases, attempts and retry backoff.
  Recovered policy configures the inclusive window. The run result includes
  requeued notices. Accepted receipts retain acknowledgement recovery.

Migration: Hosts may supply a failed delivery receipt with `retryable: false`
for a final rejection. An omitted disposition means transient. Exceptions retain
the sending lease. Read the lifecycle binding policy before selecting a host.

Native event and reminder policy refusals now terminally complete the original
source. Missing recipients, disabled controls and refused consent remain terminal
after policy changes, restart and connected store transfer. These records do not
assert delivery or change the dunning flow or transactional delivery receipts.

Add native purchase holds through `createPostgresPurchaseReservationPort`: atomic
item batches, keyed release and bounded expiry on the existing reservation tables.
`createPostgresAbandonedCheckoutCompensationPort` cancels an abandoned checkout
and releases its purchase holds atomically without a runtime ledger grant.
Changed keyed input and elapsed initial expiry refuse. Existing ATP, renewal,
stock wait and retry count these hard holds. Lots, locations, balance counters
and movement history remain outside this slice. Hosts bind the checkout seam
and schedule expiry; dedicated promotion cancellation remains unbound. References
may identify people; hosts should use opaque values. No erasure path is provided.
Managed behavior is unchanged. No npm release or automatic host wiring is included.

Fresh stock writes retain shared admission, READ COMMITTED isolation and a
transaction-local 50 ms lock bound. Busy admission remains a named persistence
refusal; committed replay needs no fresh admission. No automatic retry is added.

- Expose native subscription composition, retry, delivery admission and typed
  settlement adapters through the subscriptions entry. Hosts retain readiness,
  the population lease, payment-owner readback and transaction selection.
- Replay matching terminal renewal history before current due eligibility,
  including after cancellation, while refusing changed frozen input and new
  cancelled work. Native retry, recovery-token and stock-wait history join the
  bounded connected-store transfer profile.
- Include durable activation and paid-cycle correlation when selecting normal-due
  stock-wait work for the renewal codec.
- Freeze the immutable destination inside the claim transaction. The original
  zero-shipping registration retains its typed marker; the opt-in retained-terms
  path described below adds cycle shipping quotes.
- Enter shared stock admission inline inside the six existing invoker renewal
  and stock-wait routines, with the helper's busy and isolation codes. Grants
  stay unchanged; custom invoker runtimes need nothing new. Reservation SQL and
  raw errors stay unchanged. The shipment destination view is nonmutating and
  does not acquire dispatch locks.

Expose request-scoped PostgreSQL price authority history reads through the existing commerce server entry. Characterize the unchanged native promotion reader and document its device-evidence and mirror-family limits.

- Add opt-in `createPostgresCommerceQuoteCatalogReadPort` in the existing catalog
  entry. It reuses strict envelopes, guards current payload revision facts and
  requires host schema, semantic identity and digest verification. Bounded
  scans refuse incomplete authority without partial success; current-direct
  consistency does not qualify a publication head or publication-wide snapshot.

Retain renewal delivery and acquisition terms through the purchase attachment.
Second delivery honours the promised price; an unedited subscription graduates
before delivery three, while add-ons and customer-selected normal cadences remain.
Shipping is paid below and free at or above the retained threshold after product
discounts. Frozen retry/terminal history takes precedence over current terms.

Readers of `shippingQuoteRef` can now receive the `retained_shipping` marker because its output union gained a member, and purchase-facts `shippingAmountMinor` widened from `0` to `number`.

Migration: install the selected account-choice forward and its prior SQL approval
before selecting the new reader/writer. Supply a single-connection transaction
runner to both the renewal store and settlement port for retained snapshots.
The original zero-shipping registration and existing native-v1 wires remain valid.
These are explicit preview seams; no host switch, real mandate or npm release is
performed. Existing account-choice history and suppression retain their semantics.

- Add the sandbox-only PostgreSQL payment simulator with durable active-attempt
  fencing and server-observation verification. Browser returns cannot pay an
  order. Captures after cancellation remain terminal operator-review truth;
  no order reopen, refund, real provider store or schedule-rule change is added.
  Requires the complete native chain through the sandbox-attempt forward.
- Preserve microseconds and canonical UTC timestamp identity across database
  sessions for simulator replay, its payment truth and native renewal snapshots.
  Invalid purchase timestamp facts continue to reject asynchronously.

- Preserve renewal authorization for existing terms without a method-state row.
  Purchased subscriptions still receive method state atomically with their
  terms, and explicit unhealthy method states refuse before payment execution.
## [0.36.0]

- Publishable on the npm `latest` dist-tag as `0.36.0`, from tag
  `openlup-platform-v0.36.0`.

Add the existing neutral partner-acquisition schemas, type-only port and unchanged
three-operation PostgreSQL factory through the existing marketing entries.
Partners retains domain/data ownership; host routing, authorization and runtime
selection stay separate. Pipeline `closed_won` does not create a customer or
marketing consent. Partner privacy export/erasure remains unavailable.

Migration: before, partner submit/list/transition required reference-source
contracts and store imports; after, consumers can use the existing marketing,
marketing/contracts and marketing/server/postgres exports against a complete
compatible source catalogue. No SQL, grants, npm export subpaths or automatic
route activation change. Sparse npm SQL assets alone are not a complete install.

- The public reference partner schemas, neutral ports and PostgreSQL factory
  delegate to the existing marketing package exports. Rich managed contracts and
  host authorization, drain, environment selection and connection ownership are
  unchanged. Frozen R1 expectations remain unchanged.
- The shared isolated consumer adds the actual public default-binding journey
  against its existing native catalogue fixture, covering original persisted
  replay and cache/close/reopen without an injected factory.

Migration: before, reference neutral schemas, ports and the PostgreSQL store had
local copies; after, the same reference import paths delegate to the existing
`@openlup/platform/marketing` schemas, `marketing/contracts` types and
`marketing/server/postgres` factory with unchanged observable contracts. Install
no new SQL or grants for this delegation. Existing compatible adopter SQL remains
owned by that adopter; this source refactor grants no publication or activation.
## [0.35.0]

- Publishable on the npm `latest` dist-tag as `0.35.0`, from tag
  `openlup-platform-v0.35.0`.

- Add experimental normalized channel contracts/helpers and Node ingest, retained paid-source, webhook/operator, pull and recovery bindings at existing Platform subpaths. Existing commerce owners retain order, payment, inventory and fulfillment effects.
- Preserve original capture/approval/BOM/money/payment identities and page/CAS receipts. Managed retained conversion uses the existing ATP hook and unchanged allocator; portable physical conversion refuses by name. Privacy lifecycle export/erasure is unavailable.

### Account newsletter withdrawal

- Portable PostgreSQL account newsletter opt-out now atomically denies newsletter
  permission, including repeated opt-outs, while preserving suppression and other
  purposes. Opting back in changes the account preference but leaves the evaluator
  refusing until an explicit grant is recorded separately.
- An opt-out recorded before this version does not change an existing `granted`
  row until an operator runs the idempotent upgrade statement in the data and
  migrations guide. The account setter schedules no external provider sync, and
  a denial stays tied to the old email fingerprint after an email change.
- Newsletter withdrawal uses database-specific lowercase rules; addresses containing
  Turkish `İ` or context-dependent Greek `Σ` can still differ from JavaScript, and
  C-locale databases also differ for `Ä`; this withdrawal path assumes a UTF8 database.
- Account withdrawal records newsletter denial without duplicating the evaluator's
  address-acceptance rule. An evaluator-refused address remains refused even if a
  denial is recorded under its fingerprint.

Migration: Before selecting the channel surface, an existing same-rail catalogue lacks the two M17 units. After selecting it, install the complete catalogue through `20261030121000_channel_retained_basis.sql` and `20261030122000_channel_purchased_source.sql`; the sparse package assets are not an installation chain. The Risk API snapshot only reorders unchanged enum members, so Risk callers need no code or SQL migration.

Install the complete selected catalogue including the newsletter withdrawal forward and the two new channel forwards; sparse `CHANNEL_INGEST_MIGRATIONS` package assets are byte-identical projections, not an install chain. Hosts explicitly supply provider decoding, owner ports, currency policy and enablement. Importing the package enables no route, job, simulator or provider. No hosted or provider qualification is implied.

For account opt-outs recorded before this set, an operator must run the idempotent [newsletter withdrawal upgrade statement](https://github.com/openlup/openlup/blob/openlup-platform-v0.35.0/docs/platform/DATA_AND_MIGRATIONS.md#account-newsletter-withdrawal-upgrade). Installing or replaying the forward alone does not change an existing granted recipient-consent row.

With the complete 0.35.0 catalogue, `outbox_events` also needs the owner path, so the generic utility refuses it; that owner path is reference-source only.

With the complete 0.35.0 catalogue, `outbox_events` also needs the owner path, so the generic utility refuses it; that owner path is reference-source only.
## [0.34.0]

- Publishable on the npm `latest` dist-tag as `0.34.0`, from tag
  `openlup-platform-v0.34.0`.

### Measurement consent

- Add optional `consentPolicy` modes to the data-layer factory. The default
  `analytics-only` mode preserves legacy behavior. `independent` admits optional
  events under either stored purpose grant; `host-authorized` also admits events
  before choice and after refusal for explicitly authorized consent-aware host
  tags. Both opt-in modes emit independent stored purpose signals. Hosts must
  fence private routes, authorize denied-state transmission and gate every tag
  by purpose. Explicit all-denial updates remain available; no replay is added.
- Migration: Upgrade the complete package set together. Existing callers keep
  `analytics-only` behavior unless the host opts in. In either opt-in mode,
  update(true) publishes stored purpose flags and update(false) denies all
  signals; neither changes admission policy or fences routes. The host must
  authorize every admitted event and its data. Queue admission does not grant
  storage consent or establish delivery or attribution. No SQL migration is
  introduced by this set.

## [0.33.0]

- Publishable on the npm `latest` dist-tag as `0.33.0`, from tag
  `openlup-platform-v0.33.0`.

### Runtime and portability

- Fix Node scheduler shutdown so each timer's stop method retains its original
  receiver. Existing stop/drain behavior and public signatures are preserved.
- In the reference source, add typed connected-transfer projections and bounded
  object/access reconciliation with restricted connected restore. Local catch-up
  and older-snapshot recovery witnesses retain database rows, private objects,
  privacy obligations and effect reconciliation before target activation.
- Add a local self-host recipe receipt covering the declared PostgreSQL,
  identity, object-storage and Node/OCI fixtures, including owned cleanup.
  Snapshot age and recovery timings are finite fixture measurements, not SLOs.
  Hosted recipe receipts remain pending.
- Migration: Upgrade the complete package set together. Reference-source
  installation and transfer bindings remain separate from the sparse npm SQL
  projections; those projections are not a complete installation or transfer
  catalogue. No new SQL migration is introduced by this set. The local witnesses
  establish only their declared profiles, with unresolved effects visibly fenced;
  they do not qualify hosted providers or a general adopter recovery service.

### Company identity and market packs

- Add experimental `company-identity`, `company-identity/contracts`,
  `company-identity/server` and `market-packs` subpaths. Company lookup preserves
  provider order, registry extensions and shared cache; handlers accept the
  host's existing BFF responder and optional identity rules.
- Expose pure settlement, fiscal and formatting helpers and a market descriptor.
  Reference facades delegate through the platform seams with application-owned
  currency/browser policy and explicit host composition. Core contracts retain
  their existing owners.
- Migration: Existing callers retain their signatures and defaults. The market
  descriptor requires explicit language and settlement facts. Country, currency,
  pricing region, fiscal jurisdiction and display facts remain independent caller
  inputs; importing a package installs no market defaults, routes or ambient
  initialization. No environment key, persisted key or SQL change is required.
  These experimental entries make no all-market qualification claim.
## [0.32.0]

- Publishable on the npm `latest` dist-tag as `0.32.0`, from tag
  `openlup-platform-v0.32.0`.

### Installed agent context

- Package a root `AGENT_CONTEXT.md` with excerpts of canonical platform
  guidance, source paths, line ranges and excerpt digests. Core's installed
  offline `openlup-context` command can find it; check the cited source before
  relying on an excerpt. It adds no dependency or runtime activation.

### Generic risk controls

- Add experimental `@openlup/platform/risk`, type-only `risk/contracts` and
  Node-only `risk/server` entries for risk scoring, blocklist checks and the
  operator review queue. Core risk keeps its existing coordinates and algorithms.
- Expose paid-order assessment, structural native/managed persistence adapters,
  admin list/detail/decision factories and explicit host composition. Reference
  bindings delegate to these entries. Risk remains default-off; importing a
  package installs no route, worker, schedule or second paid-event executor.
- Native and managed behavior remains distinct. Shadow-mode review/block
  decisions can prevent fulfillment without a SQL hold; managed assessment
  fingerprints include the occurrence timestamp, and managed admin readback
  returns `replayed: false`. Review the selected rail and mode before enabling it.
- Migration: Upgrade the complete package set together. `RISK_MIGRATIONS`
  projects the unchanged native post-order control catalogue unit; it is not a
  standalone installation chain. Install the complete same-rail canonical
  catalogue and verify its prefix and inventory before selecting risk. Hosts
  supply authorization, trusted actor mapping, clients, hash secret, schema
  readiness and explicit mode; no SQL forward is introduced by this set.

### Privacy composition

- Add a bounded experimental risk privacy contributor for the existing identity
  registry. Hosts inject read-only resource access and explicit retention policy;
  unavailable resources or unresolved ownership remain explicit. Retention
  preserves audit, hash, replay and hold-link facts without a default period.
- Export refuses credential payloads. Identity retains authorization, transaction
  rollback and receipt replay. No deletion adapter or managed erasure support is
  added. The inert privacy binding leaves portability deferred unless the host
  supplies its own opaque binding; it provides no transfer or restore capability.

### Documentation

- Clarify that bundle availability batches nonempty SKU requests once per
  response, skips the port for empty requests, and leaves query strategy to the
  injected host port.
- Clarify pricing batch port responsibilities, caller-keyed offer-cache TTLs
  without a distinct-key count cap, policy-readiness retry conditions,
  reference display-only offer use, and the host-owned monitoring check for
  caller-side policy reasons.
## [0.31.0]

- Publishable on the npm `latest` dist-tag as `0.31.0`, from tag
  `openlup-platform-v0.31.0`.

### Runtime and scheduler

- Keep the Node host's local HTTP listener available until admitted scheduler
  callbacks finish, including callbacks waiting for advisory-lock acquisition
  before calling their HTTP compatibility endpoint. Shutdown still attempts
  listener and lock-session cleanup when draining fails.
- Migration: Supply `createPgAdvisoryLock` with a dedicated direct connection or
  session-mode pooler, never `Pool.query` or transaction pooling. If request work
  uses a transaction pooler, inject a separate session connection for scheduler
  locks and a direct connection for migration/admin work. On uncertain lock
  acquisition or session-affinity refusal, drain the host, close its dedicated
  connection and retire any stranded lock backend before restarting. Follow the
  source repository's PostgreSQL connection recipe; finite observations do not
  certify a pooler's future routing.

### Migration admission and qualified reference source

- Hardened migration ledger admission for status, dry-run and apply. Existing
  canonical migration histories retain their exact-prefix and replay boundaries.
- Migration: Migration-runner qualification covers PostgreSQL 16 and 17. Check
  status on the existing installation before applying pending units; other majors
  need separate qualification.
- Pinned name resolution in qualified install owner paths used by acquisition
  and restore operations.
- Migration: The qualified-v2 reference-source PostgreSQL 16 catalogue now has
  92 units, adding runtime completion and the qualified owner-path forward after
  the previously issued 90-unit prefix. Preserve issued migration bytes and
  apply the ordered forwards through the reference binding. Legacy selection
  remains the unchanged 88-unit plan. The qualified migration login still needs
  the declared database-owner SUPERUSER role; runtime and restore remain distinct
  restricted nonowners. Restricted-bootstrap reader preparation does not activate
  a non-superuser installation generation.
- Qualified installation SQL, reference bindings, connected-store adapters and
  portable operations defaults remain source-tree composition. The npm SQL
  projections are not a complete installation or store-transfer catalogue.
  Application upgrade and local handover witnesses establish only their bounded
  profiles. No stable-framework, supported-upgrade, hosted-provider, full-store
  transfer, M14 completion or production-readiness claim follows from this set.

## [0.30.0]

- Publishable on the npm `latest` dist-tag as `0.30.0`, from tag
  `openlup-platform-v0.30.0`.

### Qualified reference-source installation and retained imports

Migration: The reference-source PostgreSQL binding still selects the unchanged
88-unit legacy plan by default. Fresh PostgreSQL 16 installations may explicitly
select `qualified-v2` and either `installer-managed` or `operator-provisioned`
roles. The actual migration session must use the declared SUPERUSER login that
owns the database; it may be the cluster bootstrap login or a separate declared
migration login. Runtime and optional restore logins must be distinct restricted
non-owner principals. Admission checks the actual role graph and capabilities;
selection alone establishes no installation or managed-host readiness.

Migration: Qualified bootstrap/runtime SQL and the reference selection binding
are source-tree inputs, not a complete installation catalogue shipped in the npm
package. The E-only 89-unit shape remains a separate historical expectation.
Selecting the retained-import tail requires the explicit restore binding and its
90-unit catalogue. This fresh-generation route does not convert a legacy database.

Migration: The qualified retained-import tail gives the restore login EXECUTE
only on `client_import_retained_row` and
`subscription_cycle_import_retained_row`. These fixed routines insert an absent
row, replay an identical retained row and refuse a differing row with `23505`;
non-`origin` replication mode refuses with `55000`. Ordinary runtime writes keep
their existing lifecycle and delivery-alignment behavior. Restore parents,
history, frozen terms and identity mappings through their existing owners; the
two routines do not provide a full-store restore or stable upgrade service.

### Added

Add the experimental Node-only `@openlup/platform/lifecycle` entry with explicit
application-file snapshot planning and apply. It preserves unmanaged files and
customized upstream-unchanged files, refuses divergent changed paths before
writes, and recognizes exact completed states for interruption/resume. It needs
no optional SDK and activates no route, timer, provider or installer.

The same entry exports `inspectLegacyPostgresInstallRoles` for one fixed,
read-only PostgreSQL role observation through an injected query handle. Its
`legacy-fresh-bootstrap-role-prerequisites` / `rolePrerequisitesMet` result
retains the immutable legacy bootstrap's superuser, shared-login, mode and
pre-existing-role refusals. It adds no DDL, role support or install-readiness claim.

The owner-authorized byte reserve after the direct directory-prefix and catalog
binding repair sets code-gzip 1,743,872 B, tarball 2,029,568 B and unpacked
9,447,424 B caps. The supervisor computed each as 5% above the actual measured
1,660,249 / 1,932,801 / 8,996,893 B, rounded up to KiB. These fixed limits
supersede the historical exact-minimum C+D allocation and grant no automatic
future increases or additional programme scope. Code/total file caps remain
2574/2628; docs/browser caps, released baseline, versions and locks stay exact.
Actual approved-input remeasurement remains required because metadata edits can
change packed bytes; this budget decision establishes no final review or proof.

### Migration

Select this entry explicitly from a Node application. Supply immutable UTF-8
predecessor/candidate snapshots, an absolute canonical root and separately
observed schema-range evidence. Hold an exclusive maintenance window. Apply
rechecks the current tree; a changed managed file with divergent local bytes
requires adopter reconciliation. Existing managed path components must match
their actual directory-entry spelling exactly; a filesystem case or normalization
alias does not authorize changing an unlisted entry. Per-file rename is not an
all-files transaction or a hostile-concurrency/power-loss guarantee. No SQL, dependency install,
version marker or deployment runs, and file completion does not establish their
compatibility or completion. Keep database expand/contract and dependency
provenance work at their existing owners.

- Add an optional trusted-source session admission observation to the experimental PostgreSQL migration runner. It runs once under the existing migration lock after exact-prefix validation and before status, dry-run or pending SQL; existing sources retain their current queries and execution.

### Added

- Experimental operations contracts/browser/server subpaths expose existing
  settings, pipeline-read, alert overview, watchdog delivery and control-plane
  behavior through injected host ports. The public reference binds these owners.

### Migration

- Existing reference imports remain compatible. Select the new operations entries
  explicitly; imports register no route, job or provider. Identity membership and
  tracking effects retain their existing owners.
- Native control-plane storage requires the complete canonical native prefix,
  including the job ledger and `20260814010000_platform_control_plane.sql`.
  The packaged SQL is a sparse unchanged projection. Supply current capability-local
  operator authority, routine EXECUTE and underlying relation grants; no managed
  parity or hosted-provider certification is established.

### Packaging

- Code/total file limits are 2,574/2,628. After the 0.29.0 main integration, the
  operations candidate measures 2,553 code files and 2,607 total files. The remaining 21
  files are allocated to the seven already-authored B/C/D production TypeScript
  files (4/2/1), each packaged as source, JavaScript and declarations. This is a
  finite source-derived forecast, not an executed B–D package result or capacity
  for later modules. Each stacked candidate must pass its actual pack checks;
  additional files or byte-limit crossings need another bounded review.
- Integrated main's byte, documentation-file and browser limits are unchanged.
  Combining or deleting contracts solely to reduce the count would add ownership and proof churn without
  changing the required capability.

### Added

Add the experimental Node-only `@openlup/platform/portability` entry for verified,
bounded object copy/resume and compatible PostgreSQL row capture/restore through
injected transaction handles. Object reads distinguish absent, denied and
unavailable; private filesystem publication preserves bytes, metadata and source
lineage with an explicit process-owner access policy. Row replay is exact and
conflicts refuse atomically; every enabled user INSERT trigger refuses.

Filesystem publication and readback share one encoded-descriptor byte ceiling
covering admitted Unicode metadata; oversize encodings refuse before publication.
Filesystem locators hash JSON-encoded logical keys, preserving distinct admitted
strings including lone UTF-16 surrogates. This first unpublished layout has no
legacy-format migration or fallback.

The bounded M14 B budget reads approved the initial code-gzip minimum of
1,650,493 bytes, exactly 128 bytes for that necessary Unicode repair and 10 bytes
for exact string-key identity. The current measured minimum is 1,650,631 bytes,
cumulatively 2,631 above 1,648,000.
This allocates no additional forecast headroom. Other byte, file, docs and
browser limits and the released baseline are unchanged by this decision; later
candidates still need their own actual package measurement.

### Migration

Select the entry explicitly. Install the canonical target catalogue
and qualify the source/target privileges separately; this API does not install
schema, copy migration ledgers, map managed identities or activate executors.
Changed-row catch-up, guarded-domain import and hosted effect-time fencing remain
M14 dependencies. Local synthetic proof does not certify complete-store transfer,
provider revocation or a stable migration service.

Node host shutdown now fences its stopped scheduler registrations and waits for
admitted callbacks, including pending lock acquisition and asynchronous unlock,
before closing the dedicated advisory-lock session. Other hosts remain excluded
until the running job releases ownership. Shutdown still attempts the listener
and lock cleanup, caches its promise and aggregates failures in the existing order.
PostgreSQL advisory locks now refuse locally pending or held numeric keys,
including colliding job IDs, so a dedicated session cannot reenter a job lock.
Failed acquisition permits a later attempt; failed unlock remains reserved until
the session closes.

Migration: `NodeSchedulerAdapter.stopAll()` explicitly returns `Promise<void>`
instead of `void`. Await it before disposing resources used by admitted callbacks.
It fences/stops current timers synchronously and supports later registrations.
The only in-tree production caller, `createNodeHost`, awaits that drain before
closing the lock; its public `stop(): Promise<void>` signature remains unchanged.
Custom implementations of `NodeSchedulerAdapter` must return the drain promise.

## [0.29.0]

- Publishable on the npm `latest` dist-tag as `0.29.0`, from tag
  `openlup-platform-v0.29.0`.

Adds experimental browser-safe marketing runtime contracts and a type-only
contracts entry through unchanged schema movement and reference import rebinding.
Core research remains the compatibility owner. Parsing, defaults, issue details
and order, and existing inferred input/output types retain their behavior.

Migration: No observable divergence is introduced for existing reference consumers; shims retain their exported names and schema object identities.
Migration: New public subpath `@openlup/platform/marketing` exposes browser-safe runtime contracts without a server entry.
Migration: New public subpath `@openlup/platform/marketing/contracts` exposes types only, with no Zod or runtime-module imports.
Migration: New public export `ACQUISITION_CASE_CONTRACT_VERSION` is available from `@openlup/platform/marketing`.
Migration: New public export `ACQUISITION_CASE_VIEW` is available from `@openlup/platform/marketing`.
Migration: New public export `ACQUISITION_CASE_SOURCE` is available from `@openlup/platform/marketing`.
Migration: New public export `acquisitionOpaqueReferenceSchema` is available from `@openlup/platform/marketing`.
Migration: New public export `acquisitionAddressReferenceSchema` is available from `@openlup/platform/marketing`.
Migration: New public export `acquisitionCaseStateSchema` is available from `@openlup/platform/marketing`.
Migration: New public export `acquisitionCaseProjectionSchema` is available from `@openlup/platform/marketing`.
Migration: New public export `acquisitionCaseListRequestSchema` is available from `@openlup/platform/marketing`.
Migration: New public export `acquisitionCaseListResponseSchema` is available from `@openlup/platform/marketing`.
Migration: New public export `acquisitionCaseActiveCountResponseSchema` is available from `@openlup/platform/marketing`.
Migration: New public export `acquisitionIdempotencyKeySchema` is available from `@openlup/platform/marketing`.
Migration: New public export `ACQUISITION_SURVEY_VERSION` is available from `@openlup/platform/marketing`.
Migration: New public export `ACQUISITION_NEWSLETTER_VERSION` is available from `@openlup/platform/marketing`.
Migration: New public export `acquisitionSurveySubmitSchema` is available from `@openlup/platform/marketing`.
Migration: New public export `acquisitionSurveyEvidenceSchema` is available from `@openlup/platform/marketing`.
Migration: New public export `acquisitionSurveySubmitResponseSchema` is available from `@openlup/platform/marketing`.
Migration: New public export `acquisitionSurveyListQuerySchema` is available from `@openlup/platform/marketing`.
Migration: New public export `acquisitionSurveyListResponseSchema` is available from `@openlup/platform/marketing`.
Migration: New public export `acquisitionNewsletterConsentEventSchema` is available from `@openlup/platform/marketing`.
Migration: New public export `acquisitionNewsletterConsentResponseSchema` is available from `@openlup/platform/marketing`.
Migration: New public export `marketingResearchJsonSchema` is available from `@openlup/platform/marketing` with its core object identity.
Migration: New public export `researchSurveyTypeSchema` is available from `@openlup/platform/marketing` with its core object identity.
Migration: New public export `adminSurveyResponsesRequestSchema` is available from `@openlup/platform/marketing` with its core object identity.
Migration: New public export `adminSurveyResponseRowSchema` is available from `@openlup/platform/marketing` with its core object identity.
Migration: New public export `adminSurveyResponsesResponseSchema` is available from `@openlup/platform/marketing` with its core object identity.
Migration: New public export `researchSurveySubmitRequestSchema` is available from `@openlup/platform/marketing` with its core object identity.
Migration: New public export `researchSurveySubmitResponseSchema` is available from `@openlup/platform/marketing` with its core object identity.
Migration: New public type `AcquisitionOpaqueReference` is available from `@openlup/platform/marketing` and `@openlup/platform/marketing/contracts`.
Migration: New public type `AcquisitionAddressReference` is available from `@openlup/platform/marketing` and `@openlup/platform/marketing/contracts`.
Migration: New public type `AcquisitionCaseState` is available from `@openlup/platform/marketing` and `@openlup/platform/marketing/contracts`.
Migration: New public type `AcquisitionCaseProjection` is available from `@openlup/platform/marketing` and `@openlup/platform/marketing/contracts`.
Migration: New public type `AcquisitionCaseListRequest` is available from `@openlup/platform/marketing` and `@openlup/platform/marketing/contracts`.
Migration: New public type `AcquisitionCaseListResponse` is available from `@openlup/platform/marketing` and `@openlup/platform/marketing/contracts`.
Migration: New public type `AcquisitionCaseActiveCountResponse` is available from `@openlup/platform/marketing` and `@openlup/platform/marketing/contracts`.
Migration: New public type `AcquisitionIdempotencyKey` is available from `@openlup/platform/marketing` and `@openlup/platform/marketing/contracts`.
Migration: New public type `AcquisitionSurveySubmit` is available from `@openlup/platform/marketing` and `@openlup/platform/marketing/contracts`.
Migration: New public type `AcquisitionSurveyEvidence` is available from `@openlup/platform/marketing` and `@openlup/platform/marketing/contracts`.
Migration: New public type `AcquisitionSurveySubmitResponse` is available from `@openlup/platform/marketing` and `@openlup/platform/marketing/contracts`.
Migration: New public type `AcquisitionSurveyListQuery` is available from `@openlup/platform/marketing` and `@openlup/platform/marketing/contracts`.
Migration: New public type `AcquisitionSurveyListResponse` is available from `@openlup/platform/marketing` and `@openlup/platform/marketing/contracts`.
Migration: New public type `AcquisitionNewsletterConsentEvent` is available from `@openlup/platform/marketing` and `@openlup/platform/marketing/contracts`.
Migration: New public type `AcquisitionNewsletterConsentResponse` is available from `@openlup/platform/marketing` and `@openlup/platform/marketing/contracts`.
Migration: New public type `MarketingResearchJson` is available from `@openlup/platform/marketing` and `@openlup/platform/marketing/contracts`.
Migration: New public type `ResearchSurveyType` is available from `@openlup/platform/marketing` and `@openlup/platform/marketing/contracts`.
Migration: New public type `AdminSurveyResponsesRequest` is available from `@openlup/platform/marketing` and `@openlup/platform/marketing/contracts`.
Migration: New public type `AdminSurveyResponseRow` is available from `@openlup/platform/marketing` and `@openlup/platform/marketing/contracts`.
Migration: New public type `AdminSurveyResponsesResponse` is available from `@openlup/platform/marketing` and `@openlup/platform/marketing/contracts`.
Migration: New public type `ResearchSurveySubmitRequest` is available from `@openlup/platform/marketing` and `@openlup/platform/marketing/contracts`.
Migration: New public type `ResearchSurveySubmitResponse` is available from `@openlup/platform/marketing` and `@openlup/platform/marketing/contracts`.
Migration: New public type `MarketingResearchSurveyResponsesReadPort` is available from `@openlup/platform/marketing` and `@openlup/platform/marketing/contracts`.
Migration: New public type `MarketingResearchSurveyRequestHeaders` is available from `@openlup/platform/marketing` and `@openlup/platform/marketing/contracts`.
Migration: New public type `MarketingResearchSurveySubmitPort` is available from `@openlup/platform/marketing` and `@openlup/platform/marketing/contracts`.
Migration: `en|pl` locale restriction is known debt tied to the persisted CHECK; locale widening needs a future migration and is outside M13 scope.
Migration: Retired acquisition case submit/transition request and response contracts and the app-owned client-version binding are intentionally not published.
Migration: New public export `PRELAUNCH_ACQUISITION_VIEW` is available from `@openlup/platform/marketing`.
Migration: New public export `PRELAUNCH_ACQUISITION_CONTRACT_VERSION` is available from `@openlup/platform/marketing`.
Migration: New public export `prelaunchAcquisitionListRequestSchema` is available from `@openlup/platform/marketing`.
Migration: New public export `prelaunchAcquisitionDetailRequestSchema` is available from `@openlup/platform/marketing`.
Migration: New public export `prelaunchAcquisitionLeadSchema` is available from `@openlup/platform/marketing`.
Migration: New public export `prelaunchAcquisitionListResponseSchema` is available from `@openlup/platform/marketing`.
Migration: New public export `prelaunchAcquisitionDetailResponseSchema` is available from `@openlup/platform/marketing`.
Migration: New public type `AcquisitionCaseFailureKind` is available from `@openlup/platform/marketing` and `@openlup/platform/marketing/contracts`.
Migration: New public type `AcquisitionCaseResult` is available from `@openlup/platform/marketing` and `@openlup/platform/marketing/contracts`.
Migration: New public type `AcquisitionCaseListQuery` is available from `@openlup/platform/marketing` and `@openlup/platform/marketing/contracts`.
Migration: New public type `AcquisitionCaseGetQuery` is available from `@openlup/platform/marketing` and `@openlup/platform/marketing/contracts`.
Migration: New public type `AcquisitionCasePort` is available from `@openlup/platform/marketing` and `@openlup/platform/marketing/contracts`.
Migration: New public type `AcquisitionEvidenceFailure` is available from `@openlup/platform/marketing` and `@openlup/platform/marketing/contracts`.
Migration: New public type `AcquisitionEvidenceResult` is available from `@openlup/platform/marketing` and `@openlup/platform/marketing/contracts`.
Migration: New public type `AcquisitionEvidencePort` is available from `@openlup/platform/marketing` and `@openlup/platform/marketing/contracts`.
Migration: New public type `PrelaunchAcquisitionListRequest` is available from `@openlup/platform/marketing` and `@openlup/platform/marketing/contracts`.
Migration: New public type `PrelaunchAcquisitionDetailRequest` is available from `@openlup/platform/marketing` and `@openlup/platform/marketing/contracts`.
Migration: New public type `PrelaunchAcquisitionLead` is available from `@openlup/platform/marketing` and `@openlup/platform/marketing/contracts`.
Migration: New public type `PrelaunchAcquisitionListResponse` is available from `@openlup/platform/marketing` and `@openlup/platform/marketing/contracts`.
Migration: New public type `PrelaunchAcquisitionDetailResponse` is available from `@openlup/platform/marketing` and `@openlup/platform/marketing/contracts`.
Migration: The rich prelaunch DTO and retired acquisition case submit/transition port methods and commands are intentionally not published.
Migration: The marketing runtime entry configures the shared Zod instance in jitless mode on load, the same as the pricing, catalog and communications entries; the type-only marketing/contracts entry has no runtime initialization.

Adds experimental Node-only marketing server factories through unchanged
acquisition, research and PostgreSQL algorithm movement. Host composition retains
routing, environment, authorization, observed wrappers and notification copy.
Browser marketing entries retain their isolated schema/type-only boundaries.

Migration: New public subpath `@openlup/platform/marketing/server` contains acquisition case handlers, direct acquisition history and prelaunch reads, survey evidence and consent commands, research handlers and managed survey orchestration.
Migration: PostgreSQL port factories are published separately under `@openlup/platform/marketing/server/postgres` so the server entry does not load the existing optional `pg` peer. Select `/postgres` with that peer installed. Reference bindings load the adapter lazily after their bundle and connection guards. SQL text, signatures, role selection, pool creation and transaction handling retain their behavior.
Migration: `createAdminClientsTestersDirectHandler` maps to the neutral package symbol `createAcquisitionCaseListDirectHandler`; `createTesterProgramActiveCountDirectHandler` maps to `createAcquisitionCaseActiveCountDirectHandler`. The reference retains both original factory names and route registrations.
Migration: `handleAcquisitionSurveySubmit`, `handleAcquisitionSurveyList` and `handleAcquisitionNewsletterConsent` compose `createAcquisitionSurveySubmitDirectHandler`, `createAcquisitionSurveyListDirectHandler` and `createAcquisitionNewsletterConsentDirectHandler`, respectively. Successful evidence values remain forwarded without response-schema validation.
Migration: Direct factories receive the host BFF responder, authorization callback and binding resolver. Acquisition list/count additionally receive the direct-bundle predicate at its original guard position. Prelaunch/evidence bundle and request-view dispatch remain with host callers; no additional guard is introduced.
Migration: Research submit/admin handler dependencies receive the BFF responder and use platform HTTP types. Research schemas and ports retain the `@openlup/core/marketing/research` compatibility owner. Delivery types retain their communications/contracts owner.
Migration: Managed survey submission receives `renderNotificationHtml(type, responseData, id)` and `notificationSubject(type, now)`. HTML renders before the subject clock read, after policy filtering. The host retains subject/HTML copy and escaping; rendered values reach delivery unchanged.
Migration: Server-only structural submit/transition request and command types retain the historical adapter signatures without adding schemas or changing either browser entry. Retired route factories, terminal refusals, admin auth binding, observed wrappers and raw signed consent ingress remain application-owned.
Migration: Reference acquisition handler and PostgreSQL adapter paths retain thin package re-exports; runtime bindings retain lazy adapter imports. Reference research handler files bind the responder, and managed submission binds notification copy while retaining live host configuration reads. Prelaunch rich read models and admin leads remain application-owned.
Migration: Neutral characterization lives under `packages/platform/test/marketing/server/`, including the complete survey/consent direct-handler witness. Six superseded reference test files are removed: acquisition case handlers, both PostgreSQL adapters, prelaunch direct handlers, research submit handler and research admin responses handler. Each asserts only package-owned behavior.
Migration: Reference direct acquisition tests retain retirement and real admin-auth assertions. Reference prelaunch route tests and evidence direct tests retain host composition coverage. Managed submission retains only reference-side copy/escaping coverage; package tests assert the synthetic renderer seam and ordering.
Migration: Real PostgreSQL parity lives at `tests/postgres/acquisitionEvidenceParity.test.ts`, imports package factories from `/marketing/server/postgres`, applies the hash-checked manifest prefix and connects all ports using a login granted only runtime-role membership. Missing Docker throws instead of skipping. The fixture owner is used only for setup, state inspection and the donor's append-only trigger proof; separate runtime-role mutation assertions retain privilege-denial coverage in the same case. The witness retains 11 cases. Test rows use deterministic synthetic identifiers and timestamps, and emails use `example.invalid`.
Migration: The installed consumer exercises a historical count and a conflict refusal with injected bindings without optional peers. The `/postgres` entry receives missing-peer import refusal and selected-peer factory/refusal checks through the existing adapter proof. One package-boundary bundle case prevents the server entry from reaching PostgreSQL adapters or `pg`, bringing the additive seam cases to seven within the eight-case limit. Exact export, API and package-smoke inventories include both server entries; artifact caps, dependencies, migrations and grants are unchanged.

The browser-safe marketing surface provides inert analytics defaults, independently attempted local sinks, injected route policy, paid purchase projection and historical consent-time selection. The reference application binds its existing policy and wire names while preserving its purchase transcript. Local admission booleans establish synchronous acceptance only, never delivery.

Migration: `AnalyticsStepName<StepName = string>` and `AnalyticsEventMap<StepName = string>` accept host step literals instead of a product-specific union. `AnalyticsCheckoutItem`, `AnalyticsPurchaseItem`, `AnalyticsCheckoutMode`, `AnalyticsPaymentWaitOutcome` and `AnalyticsEventName` retain the neutral event vocabulary. Types are also available type-only through `./marketing/contracts`.
Migration: `createNoopAnalytics` reuses the existing core `AnalyticsPort`. `initializeDeploymentAnalytics`, `trackDeploymentEvent`, `syncAdvertisingConsent` and `trackAdvertisingPurchase` are inert defaults.
Migration: The donor-only transport ownership field and provider-specific purchase envelope, transport result and transport types are excluded private transport concerns; hosts extend their own event map outside the package.
Migration: `createAnalyticsDataLayer` replaces module-global mutable state with per-instance state. `AnalyticsDataLayerOptions` injects consent storage/event names, event prefix, container reader, deployment callback and browser access. Defaults are inert. `AnalyticsBrowserWindow`, `AnalyticsCookieConsent`, `AnalyticsSinkAttemptMask` and `AnalyticsSinkAdmission` describe those seams. Host bindings retain historical literals. Consent command arguments, ordering, parse rules, push-time advertising grants and independent synchronous admission are preserved; no pre-consent replay is added.
Migration: Hosts must supply `AnalyticsDataLayerOptions.consentSignalNames` to enable optional event admission and consent commands: one `analytics` wire name and ordered `advertising` wire names. Omission pushes no consent commands and returns false from `pushAnalyticsEvent`, even with browser access, a container and stored consent; deployment sink attempts are unaffected. Supplied settings retain the analytics key first, then advertising keys in host order, with unchanged consent values.
Migration: `createAnalyticsRoutePolicy` takes required `AnalyticsRoutePolicyInput` public paths, redirect sources and sensitive sets; there is no ambient route manifest or default sensitive-path policy. `normalizeAnalyticsPathname` preserves normalization. The returned optional-route eligibility method uses a neutral name; hosts alias their historical name.
Migration: `projectPaidPurchase`, structural `PurchaseOrder` and `PurchaseSuppressionReason` preserve paid allocation, grouping, residual shipping, cap and ordered refusal logic. Currency is a plain string with no ambient currency initialization. The reference guards unsupported kinds before projection through a null input, preserving its renewal refusal and order/payment precedence; the package admits renewal as subscription, matching the donor.
Migration: `selectMarketingHistoricalConsentTime`, `MarketingHistoricalConsentCommand`, `MarketingHistoricalConsentState` and `MarketingHistoricalConsentResult` expose only chronology facts and the exact compared state literals. Command authorization, persistence and workers stay with the host.
Migration: `createAnalyticsContextHandler` is exported only by `./marketing/server`, with server-only `AnalyticsContextHandlerDeps`, `AnalyticsContextPersistencePort`, `AnalyticsContextStoreResolver` and `AnalyticsContextCapabilityCrypto`. Platform `HttpRequest`/`HttpResponse` and a required host `BffResponder` replace application HTTP/envelope imports; the host keeps its route path and observability wrapper.
Migration: The context handler requires an `isEnabled` reader instead of reading an ambient flag. The host retains the flag name and exact enabled-value comparison; the package has no enabling default. Method, flag, origin and strict request-schema refusal order and error codes/messages are preserved. The schema uses the package's jitless validation wrapper.
Migration: `AnalyticsContextHandlerDeps.clientIdField` is a required host binding for the historical client-id wire field name. Each handler builds its strict schema once with that key, retaining the numeric-dot-numeric pattern, 64-character limit, optional field, `explicitGrant` default false and granted-requires-client-id refusal. Internal and persistence fields remain `clientId`; hosts retain their serving wire names.
Migration: The host supplies `capabilityCrypto.mintToken` and `hashToken` instead of built-in cryptography, and `cookieName` as the historical compatibility input. Minting must provide opaque 32-byte lowercase hexadecimal tokens and hashing must preserve the host's cryptographic digest. Cookie parsing still selects the first matching name, accepts only 64 lowercase hexadecimal characters and hashes the token; mint timing, cookie attributes and explicit no-store placement are unchanged.
Migration: `resolveStore` replaces the application gateway lookup; null still refuses with `UPSTREAM_UNAVAILABLE`. `AnalyticsContextPersistencePort.syncContext` receives token hash, granted and client id, and `enrollSubscriptions` receives the verified subject and context hash. These throwing operations replace the application RPC-call wrapper; the host keeps RPC names, argument translation, error-to-throw handling and gateway service authority. Only literal true is active. No default persistence or portable SQL exists, and no reference route is added; a host must supply persistence before mounting the handler.
Migration: Required `readAccessToken` and `resolveTrustedSubject` bindings replace application authentication imports. The host verifies the bearer under its service authority; invalid bearer grants still refuse before writes, withdrawal needs no identity, and enrollment uses only the verified subject. Explicit regrant replacement, revoked predecessor retention and `{ active }` responses are unchanged. An active result is a local context fact, never delivery; telemetry context failure never gates commerce.

Extend the experimental browser-safe `@openlup/platform/marketing` entry with
JSON-LD serialization and graphs, route URLs and hreflang, an ordered head
descriptor and contact/legal plain-data projections. Contact/legal/privacy
content contracts are type-only exports from `@openlup/platform/marketing/contracts`
and the runtime entry. Applications supply all identity, origin, locale, image,
document and processor facts. Responsibility-specific source files re-export
through the existing marketing barrel without adding a subpath, renderer,
dependency, network call or application policy. Fresh synthetic conformance and
browser-bundle tests, API declaration snapshots and the installed consumer
witness both entries.

Donor divergences: entity facts, lifecycle-selected organization type, contact
type/languages, image URLs/dimensions, route registry, default locale and social
metadata become explicit inputs. Product brand prefixing, fixed category,
audience, fallback weight and image-slug lookup are removed; category, images,
SKU, GTIN and net content are caller supplied or omitted. The fixed locale union
becomes strings, and FAQ fields use neutral question/answer names. The private
image variant helper, language detection and unregistered-route alternate escape
hatch remain application concerns. The head's canonical input uses the injected
route contract instead of the donor's loose absolute-URL passthrough.
The head requires application-supplied image width, image height and Twitter
handle, and emits `og:image:width`, `og:image:height` and `twitter:site`
unconditionally in donor order. `og:locale:alternate` remains conditional on
a supplied alternate locale.

Contact shaping uses supplied support email, shared organization facts, address
text and ordered registration label/value pairs in place of private identity
constants and country-specific identifiers. The optional `registrationAuthority`
line is absent only when its input is undefined; supplied blank company lines
are retained. Legal shaping takes supplied title, intro and ordered title/body
sections in place of fixed translation keys and section inventories. The
last-updated text is optional; supplied blank text is retained. Page markup,
translations, navigation and other contact copy remain application-owned.
Privacy processor disclosures are new structural types, with no projection.

The reference `SeoHead` adapter renders the descriptor through the existing
`react-helmet-async` dependency with `defer={false}`, removes unmanaged shell
canonical/alternate links after client commit only in the host-supplied `csr`
render mode (as in the donor), and emits the serialized JSON-LD
unchanged. These donor host behaviours stay outside the package. The adapter
has no serving-route mount; mounting is a later integration. Its tests witness
hidden-document commits, hostile script data and shell canonical replacement.

Migration: none. Both entries are extended additively; no SQL or application route changes.

The experimental `createMarketingContribution` helper in
`@openlup/platform/composition` describes selected marketing callables as an inert
`marketing` capability providing `./marketing`, `./marketing/contracts` and
`./marketing/server`, depending on identity's `./identity/contracts` runtime
obligation schema.
Handlers are projected to descriptors without `handle`; ports, routes and
triggers retain supplied callable identity. Duplicate registration identities
refuse, and null ports remain required without creating callable bindings.

Divergences from the donor: no donor composition exists; this helper supplies
descriptors only; no worker, route or schedule is installed.

Migration: Import `createMarketingContribution` from `@openlup/platform/composition` and supply already-bound operations, handler registrations, routes, schedules and host schema requirements explicitly.
Migration: Bind each required operation under `@openlup/platform/marketing:<name>`; a null operation remains a Core readiness obligation and reports `OPENLUP_E_PORT_MISSING` until bound.
Migration: The helper invokes no operation during construction. Host admission and installation of workers, routes and schedules remain application-owned.

The existing `./marketing/server` entry additionally exports the marketing privacy
contributor and default-off binding. Both complete owner ports and explicit
enablement select one contributor, shared by the callables supplied to composition.
Unbound or partial ownership reports unavailable coverage and unresolved
obligations; identity refuses erasure before owner effects. Identity owns the
subscriptions veto, receipt replay and rollback. The fence runs only during
`eraseOrRetain`, after all assessments; fence failure throws without owner text.
Accepted provider requests retain an accepted-not-observed reason and never
claim deletion or complete remote export coverage.

Donor divergences: worker, operator and store stay app-owned. Only O18 outcomes
and fence semantics are contributed; provider calls, claims, retries, schedules,
SQL and late-import orphan handling remain with their owners. The reference
privacy graph leaves marketing unselected, and marketing privacy coverage there
remains an open gap. Raw managed questionnaires and other processors are outside
this contributor's coverage.

Migration: Import `createMarketingPrivacyBindings` and its owner port types from `@openlup/platform/marketing/server`; bind both complete transactional owners and set `enabled: true` explicitly to select a contributor.
Migration: Register the returned contributor with identity and pass the returned `exportPersonalData`, `assessErasure` and `eraseOrRetain` callables as the marketing record to `createMarketingContribution`; disabled or partial bindings expose null callables.
Migration: Compose identity's `./identity/contracts` module dependency and preserve its assessment-before-mutation, subscriptions veto, receipt replay and unit-of-work rollback contract.
Migration: Keep remote profile coverage unavailable; accepted requests and outstanding imports or targets do not establish observed deletion. The reference requires a separately authorized owner binding before marketing privacy coverage can be claimed.

Declaration repair: Privacy owner ports and `MarketingPrivacyContributor` use
local structural types and identity's `./identity/contracts` types, preserving
compatibility with identity's contributor without referencing its main entry.
`./marketing/server` remains free of the optional `pg` peer in strict installed
declaration compilation; only `./marketing/server/postgres` selects that peer.
The runtime obligation schema still comes from `./identity/contracts`.
Identity's public surface, privacy execution and the 16-case K5 budget are unchanged.

- Packed root-documentation budget: the docs-gzip cap in release-gates.json rises from 57,344 B to 73,728 B, approved by the owner on 2026-10-26, because the assembled 0.29.0 notes measured 63,226 B; no other cap changes.
## [0.28.0]

- Publishable on the npm `latest` dist-tag as `0.28.0`, from tag
  `openlup-platform-v0.28.0`.

Add experimental account-support and type-only account-support/contracts exports
with five owner-derived envelopes, explicit capability types, unchanged account-read
diagnostics and an injected read facade. Hosts retain authorization, projections,
private extensions and driver selection; command envelopes install no executor.
Add owner-equality, browser, delegation, reference and packed-consumer witnesses.

Migration: none for existing callers. The new subpaths are additive and the
reference diagnostic path retains its exports and behavior. The catalog,
commerce-server, commerce, fulfillment, identity, pricing and promotions API
reports (`api/catalog.api.md`, `api/commerce-server.api.md`, `api/commerce.api.md`,
`api/fulfillment.api.md`, `api/identity.api.md`, `api/pricing.api.md`,
`api/promotions.api.md`) reorder existing enum/union members because declaration
emit order changed after adding the module: member order only, no declaration
change; no member is added, removed or changed. No SQL migration or activation.

Add bounded account/support read composition through the existing experimental
account-support and type-only account-support/contracts entries. New runtime
exports: CUSTOMER_ACCOUNT_V2_CONTRACT_VERSION, readAccountSnapshot,
isCustomerVisibleSubscription, recurringPrice, computeEditState, editCutoff,
buildActionRequired, CUSTOMER_ORDERS_CONTRACT_VERSION, readCustomerOrderSummaries,
readCustomerOrderDetail, customerOrderMoney, toOrderMoneyHeader, toOrderMoneyItem,
mapCustomerOrderLines, lineListTotalMinor, SUPPORT_CUSTOMER_360_CONTRACT_VERSION,
projectCustomer360Snapshot, deriveContactHealth, boundedCustomerJourneyAudit,
createCustomer360ReadFacade, createInvoiceAccess, downloadOwnedInvoicePdf and
deriveCustomerDocumentDeliveryStatus. Add neutral account/order/support DTOs and
typed source, projection and invoice-owner ports; preserve R1 exports.

Reference factories and host-fed views are default-off/unmounted. Native support
reads use the existing authorized PostgreSQL scope; unselected capabilities
refuse explicitly. Pricing, captured presentation and private extensions stay
host injected. Invoice access binds the document to a found owned-order history
before ticket resolution or artifact IO, adding one history read; foreign/unknown
documents return denied. Download requires a bound owned-order history; an unbound
history reports unsupported (host_binding_required). Denied, unknown and unsupported
history results retain their distinct M09 outcomes before ticket/artifact IO;
thrown history stays unknown. M09 PDF validation remains unchanged.
Customer 360 facade authorization now runs before every source read and returns
denied with zero source IO on refusal. The reference binding uses that callback
once per call before opening a governed journey or independent diagnostic scope.
Customer 360 subscription pointer enrichment includes optional nullable
paymentMethodKind, preserving selected-empty null and unread omission. Reference
diagnostic search, segment history and v2 overview select their own authorized
scope; reference line presentation picks only its declared display fields.

Migration: the unreleased Customer360Subscription gains optional nullable
paymentMethodKind. Selected Customer360ProjectionInput.subscriptionPointers values
now supply paymentMethodKind alongside shippingAddressId; use null for known-empty
evidence and omit the pointer source when unread. Callers of the unreleased
createCustomer360ReadFacade now supply authorize(): Promise<boolean> alongside
journey, summary and diagnostics, and handle the added { kind: "denied" } result
on every method. No SQL migration is required.

The unchanged generator also regenerates these sibling API reports:
- `packages/platform/api/catalog.api.md`
- `packages/platform/api/commerce-server.api.md`
- `packages/platform/api/commerce.api.md`
- `packages/platform/api/communications.api.md`
- `packages/platform/api/fulfillment.api.md`
- `packages/platform/api/identity.api.md`
- `packages/platform/api/invoicing.api.md`
- `packages/platform/api/pricing.api.md`
- `packages/platform/api/promotions.api.md`

These generated companions are member order only, no declaration change. No
snapshot is hand-edited; no member is added, removed or changed in those reports.

Add experimental self-service composition returning SelfServiceCommandFacade,
with required host capabilities and every guarded output lane. ENV-R3-1 keeps
input lanes optional and adds nativeLegacySubscription plus subscriptionControl.
Unselected methods return AccountSupportLaneUnavailable: paymentMethod uses the
host paymentMethodSetup refusal by identity, commerce uses commerceRecovery,
and every other lane uses a frozen host_binding_required refusal after its guard.
Native routing retains ownership-before-quote behavior and explicit pause; typed,
raw, profile, method, commerce and recovery delegates keep owner results/refusals.
Raw/typed admission requires the supplied clientId before every owner call. The
trailing `ControlSnapshot = unknown` generic preserves snapshot DTOs and existing
twelve-argument consumers.
The generic M07 adapter maps setupMethod to paymentMethod.execute. No owner type
imports or new module-graph edges. Native repair is a registered follow-up, not a
cut; token handlers stay in reference source. The reference binding remains off.

The unchanged API generator leaves two sibling snapshots changed from final R1:
`commerce-server.api.md` and `commerce.api.md` under `packages/platform/api/`.
These are disclosed generated companions: member order only, no
declaration change, proven by AST comparison normalizing union/enum member order.

Migration: development-preview envelope delta ENV-R3-1. Supply verified context,
AccountSupportCapabilities and complete selected owner lanes. Handle the named
unavailable arm in method results. Supported paymentMethodSetup requires paymentMethod; supported
commerceRecovery/configuredPurchase require commerce; supported subscription
genericBundleCommands/commandBoundReceipts require a subscription command lane. No schema, dependency, release cap, activation or browser cutover change.

Add explicit operator recovery composition, current managed email claim/settlement,
managed account link and human recovery fence, and native support delegation to
M10 through injected executors. Preserve donor callback and failure ordering;
expose actual optional owner receipts and truthful link-then-action partial results.
The reference binding remains default-off and unmounted.

Migration:
- Introduce the frozen native support-authority SQL and packed twin plus the
  managed current-authority forward, after complete same-rail predecessors.
- Retire `customer_support_correct_subject_email_v1`: human calls raise 55000
  `customer_support_email_correction_requires_admission`; drain old callers and
  use admission → claim → claim-fenced identity commit → settlement.
- operator_subscription_actions: 3 combined email calls now execute admission → claim → claimed auth move (linked only, deferred fence forced before settlement) → settlement; existing success/replay/collision/stale/audit expectations retained; human roster fixture added.
- operator_contact_correction: 4 combined email calls now execute admission → claim → claimed auth move (linked only, deferred fence forced before settlement) → settlement; existing success/replay/collision/stale/audit expectations retained; human roster fixture added.
- runtime_capability_boundary: missing-subject/null-clock correction uses admission (same subject_not_found result); human admission fixture added; machine retired-entry 42501 unchanged.
- marketing_lead_email_namespace: 1 combined email calls now execute admission → claim → claimed auth move (linked only, deferred fence forced before settlement) → settlement; existing success/replay/collision/stale/audit expectations retained; human roster fixture added.
- absorb_lead: 1 combined email calls now execute admission → claim → claimed auth move (linked only, deferred fence forced before settlement) → settlement; existing success/replay/collision/stale/audit expectations retained; human roster fixture added.
- CD-8: use `status = 'payment_pending'` for native residual-unpaid detection,
  matching the native cycle CHECK; native outcomes and the managed predicate stay
  unchanged. The native witness covers resume with and without that cycle.
- CD-9 standing donor-adopter adoption mapping: link keeps the same body; the donor adopter uses
  INVOKER with table-wide `service_role` access, while OpenLup uses DEFINER under
  column-level capability closure. Preserve the migration owner, fixed search
  path and service-only EXECUTE; widen no table grant. Retired email correction
  and recovery remain INVOKER.
- RD-R4-4 link refusal proof: machine/non-human, missing and inactive operators
  leave clients, support commands and audit rows unchanged. Subject refusals
  leave clients and auth identities unchanged and write exactly one refusal
  receipt plus one matching audit row for the key, with no other row/xmin changes.
  Unknown subjects return `refused` / `subject_not_found`; email expectation,
  foreign-identity and already-linked conflicts return `conflict` with
  `email_expectation_conflict`, `identity_linked_elsewhere` and
  `subject_account_linked`, respectively. Same-key replay returns the stored
  refusal unchanged with zero further writes.
- Native M03 contact/link and unsupported M10 subcases remain named refusals;
  no historical migration, pin, module graph or source-release contract changes.

API generator companions and measured verification are recorded in the module plan.

Add inert account/support graph bindings, guarded owner services and composition
descriptors over the R1–R4 envelopes. The reference recipe is default-off, mounts
nothing and starts no workers. Service/port/route aliases share one callable
guard; readiness is observed before every entrance. Owner authorization, keys,
receipts, refusals and M04 delivery/replay remain with their existing owners.
The reference operator subscription adapter restores donor BFF command metadata
around one R4 dispatch and serializes only the strict donor outcome fields,
including decoded ISO timestamps and explicit nulls. Optional native `ownerReceipt`
evidence stays server-side and is absent from the response. The composition witness
distinguishes that response from SQL storage.

Migration: additive `createAccountSupportBindings`, `createAccountSupportServices`
and `createAccountSupportContribution` exports. Hosts supply one graph, prebound
operations, exact selected schema and complete catalogue identity, map admission
refusals before serving routes, and explicitly compose declared owner contributions.
Null selected operations remain required/unbound. Commerce is a nullable injected
record returning `unsupported/host_binding_required` when unbound. The reference
`commerceOwner` option accepts the host-built M11 selection over bound checkout,
recovery and ATP callables, with the complete account/M11/ATP schema union and
matching enablement/readiness. R5b does not construct M11 or import its adapters;
it uses a local structural selection type. Supply the existing effect registry
as `commerceRegistry` and forward guarded services and contributions once;
unknown stock, unsupported options and commerce outcomes remain unchanged.
While account-support is disabled, a supplied M11 selection stays cold: the
keyed commerce entrance returns the disabled refusal before the selected owner
or the injected record runs, and no M11 contribution, port, route, trigger,
reference handle or schema requirement is forwarded.
Configured recovery/purchase elements use explicit host paths and clients. No SQL, version, serving
activation or source-release snapshot changes. Regenerated account-support and
composition API reports describe these additions; no sibling API report changed.

## [0.27.0]

- Publishable on the npm `latest` dist-tag as `0.27.0`, from tag
  `openlup-platform-v0.27.0`.

- Bind experimental native new-purchase previews to the existing ATP reader through the inventory and reference composition, protecting subscription stock without another stock calculation.
- Migration: PostgreSQL hosts supply the optional `stockSourceKey` binding dependency to enable `newPurchaseStockReadPort`. The preview then binds with no unsupported reason; an absent or blank key reports `inventory_stock_source_key_required`. Admin readiness is unchanged; a required preview leaves reference readiness refused until the key is supplied.
- Migration: Native previews subtract all live holds, remaining active subscription demand inside 14 days and channel exposure. For 20 units with 5 held and 7 still due, both availability fields report 8; a provider-tag-filtered preview counting only 2 of those held units would report 11 for new purchases. Credited own-cycle holds are not subtracted twice. Exposure of 4 reduces a budget of 11 to 7.
- Migration: Native budgets clamp at zero, stale stock contributes zero to ATP, and local-only stock has no native source. The native preview refuses own-order exclusions or a horizon other than 14 days as `native_stock_read_options_unsupported`; it provides no one-time or replacement allocation seam.
- Migration: Managed hosts apply the managed forward `20261025109000_inventory_new_purchase_stock_read.sql` after the managed migration prefix (`public.inventory_new_purchase_stock_read(p_skus jsonb, p_as_of timestamptz) RETURNS jsonb`, service_role-only execution), then supply optional `stockRpc` to the inventory binding (also forwarded through the reference store). An injected `newPurchaseStockReadPort` wins; without either dependency the existing `inventory_new_purchase_stock_reader_required` remains.
- Migration: Managed preview quantities equal ATP with renewal exemption fixed false, preserving M10 provider-tagged holds, safety, 14-day uncredited demand and channel exposure. Both availability fields now include demand and clamp at zero. Other horizons and own-order exclusions refuse `managed_stock_read_options_unsupported`; SQL accepts at most 200 requested array items before deduplication and refuses a NULL as-of timestamp as `inventory_stock_as_of_invalid` (SQLSTATE `22023`). The managed preview treats ANY stale provider-stock evidence for the SKU as stale (fail-safe; exact when one provider kind exists); quantities remain unchanged and the allocator's own stale refusal stays authoritative.
- Migration: Managed `source` is "provider" iff ATP returns a row for the SKU; otherwise it is "missing".

- Add experimental `@openlup/platform/commerce` neutral schema cores, contract helpers and ports, plus type-only browser-safe `@openlup/platform/commerce/contracts`. Reference bindings extend these cores with existing profile, locale, fiscal and provider policy. No version or artifact cap changes.
Migration: Commerce-owned ports and generic records may be imported from `commerce/contracts`. Pricing DTOs remain at `@openlup/platform/pricing/contracts` directly, without convenience re-exports from commerce. Reference exported names remain available.
Migration: `commerceOfferVersionSchema` now validates opaque offer tokens of at most 40 characters, using the lower-case token grammar (D1).
Migration: The commerce quote port's out-of-band `CreateQuoteOptions` now accepts the server-bound `offerVersion`; the M05 options and quote DTOs remain their existing owner (D2).
Migration: Reference quote context types additionally carry optional shipping and acquisition terms using their existing package definitions (D3).
Migration: Checkout expected-quote acceptance and price-change responses now admit acquisition expectations independently of totals; invalid revisions and discount bounds are refused (D4).
Migration: Configurator intents additionally admit acquisition capability, opaque `offerVersion` and bounded `minimumUnits` asks (D5).
Migration: A supplied minimum replaces the injected host default for untrusted intent validation only; it does not authorize server checkout admission (D6).
Migration: `offerAvailabilityRequestItems` projects one unit per variant in input order and the supplied checkout mode (D7).
Migration: The reference configurator-to-quote mapper forwards an admitted acquisition capability, leaving absent capabilities absent (D8). This does not activate an acquisition issuer or offer guard.
Migration: `CheckoutOfferPolicyPort<Intent, Quote>` and its bound/refused result are available as types only (D9). Offer resolution, evidence execution and the starter guard remain outside K1 and are deferred to K2a.
Migration: Reference recovery policy, nominal errors and order-contact helpers delegate to the package with identity preserved. Neutral checkout, resume and defaults schema factories require explicit host bindings; their reference extensions retain existing acceptance, parsed output and error paths.
Migration: `commerce/server` is a reserved empty Node-only entry; browser consumers continue to use `commerce` and `commerce/contracts`. Canonical order-money and commerce outbox payload validation are available from `commerce`; host quote/draft schemas are injected with the existing validation behavior.
Migration: Checkout admission refuses unbound offer/minimum asks while no server offer resolver is composed, retaining the host floor for ordinary requests; untrusted intent parsing still accepts those asks.
Migration: The commerce quote port requires request, response and host-options type parameters; the reference binds the existing pricing definitions and retains its named types. This removes an unnecessary pricing declaration closure without copying its contracts or changing pricing behavior.
- Add browser-safe `@openlup/platform/pricing/browser` with direct re-exports of the existing quote primitive factory and acquisition capability/expectation schemas. Reference imports retain symbol identity and validation behavior; the pricing root and contracts entry are unchanged.
Migration: Regenerated `communications.api.md`, `fulfillment.api.md` and `inventory.api.md` change declaration order only: TypeScript emits union and enum members in literal-creation order across the program. For `defaultCommunicationPurposeRegistry`, before: `"transactional" | "marketing_launch_offer" | "marketing_newsletter" | "tester_program" | "subscription_dunning" | "admin_notification"`; after: `"transactional" | "subscription_dunning" | "marketing_launch_offer" | "marketing_newsletter" | "tester_program" | "admin_notification"`. Communications newsletter, fulfillment and inventory enum members likewise appear in a different order. The member sets and all types are unchanged; type consumers are unaffected and need no code or SQL migration.

- K2 lands no SQL. A dedicated later PR, L1, lands all nine reviewed managed M11 slots (`scripts/fixtures/reviewed-m11/supabase/migrations/20261025100000..110000`) in order; no release ships K2 without them (D-M11-SQL-LAND-1).
- Until L1 lands on the managed rail, a 21-day starter graduation cadence passes admission but fails at provisional-subscription creation: the installed `subscription_create_provisional_for_checkout` and `subscription_apply_starter_graduation` still accept only 14 and 28. Checkout returns the generic failure (HTTP 503).
- Until L1 lands on the managed rail, the finalize acquisition-admission backstop is inert: `commerce_finalize_order_for_checkout` does not invoke `private.commerce_assert_acquisition_admission` to raise `acquisition_terms_changed` (SQLSTATE 55000), so the package mapping and the safe-compensation re-quote it triggers never fire from the database. The TypeScript quote guard still re-quotes a changed acquisition expectation before finalize.
- Until L1 lands on the managed rail, `commerce_configurator_persist_intent` lacks the donor preference write scope: preference/consent writes are not restricted to the authenticated owner, and the legacy country fallback stays as installed.

- Move the unchanged checkout compensation helper and cleanup port into `@openlup/platform/commerce/server`. The reference facade re-exports the identical function; release/cancellation ordering, idempotency keys, reasons and warnings are unchanged.

- Move checkout handlers, the shared paid-order saga, runtime and command execution into the experimental Node-only commerce entry. Host projections, schemas, response routing, starter policy and existing payment execution are injected; reference paths delegate to one package implementation.
Migration: Acquisition expectations independently reject changed terms in the TypeScript quote guard before finalize; a locked finalize refusal re-quotes only after safe draft compensation once the managed forwards land (L1) (N1). Shipping or acquisition terms now require promotion acceptance even without a current promotion discount (F2).
Migration: Failed promotion-price-change re-quotes now map `CommerceQuoteError` code `UNKNOWN_SKU` to `BAD_REQUEST` (HTTP 400), and `PRICE_NOT_CONFIGURED`, `UNSUPPORTED_TAX_PROFILE` or `PRICING_INVARIANT_VIOLATION` to `CONFLICT` (HTTP 409), forwarding `error.message` and `error.details` instead of the base's `UPSTREAM_UNAVAILABLE` (HTTP 503), "Checkout failed" and `{ feature: "checkout", stage: "quote" }`. Newly supported acquisition-terms-change re-quotes use the same typed mapping (donor N1).
Migration: Failed promotion-price-change re-quotes with `CommerceQuoteCatalogReadError` retain `UPSTREAM_UNAVAILABLE` (HTTP 503), but now return "Commerce catalog is unavailable" and `{ reason: "catalog_unavailable", refusalCode: error.code }` instead of the base's "Checkout failed" and `{ feature: "checkout", stage: "quote" }`. Newly supported acquisition-terms-change re-quotes use the same catalog mapping (donor N1).
Migration: Initial quotes, including normal quoting after saved-continuation fallback, and promotion-price-change re-quotes now map `AcquisitionTermsError` reasons `acquisition_terms_capability_required` and `acquisition_terms_v2_required` to `CONFLICT` (HTTP 409), "Acquisition terms unavailable" and `{ reason: error.reason, refreshRequired: true }`. The base returned `UPSTREAM_UNAVAILABLE` (HTTP 503), "Checkout failed" and `{ feature: "checkout", stage: "orchestrate_order" }` with an optional sanitized preview `diagnosticReason` for initial quotes, or `{ feature: "checkout", stage: "quote" }` for promotion re-quotes. Newly supported acquisition-terms-change re-quotes use the same acquisition mapping (donor N1).
Migration: On those initial/continuation and promotion re-quote paths, `AcquisitionTermsError` reasons `acquisition_terms_policy_unconfigured`, `acquisition_terms_invalid`, `acquisition_terms_ambiguous` and `acquisition_terms_not_effective` retain `UPSTREAM_UNAVAILABLE` (HTTP 503), but now return "Acquisition terms unavailable" and `{ reason: error.reason, refreshRequired: false }` instead of the base's "Checkout failed" and initial-quote orchestration/preview or promotion re-quote stage details described above. Newly supported acquisition-terms-change re-quotes use the same acquisition mapping (donor N1).
Migration: An offer-version or minimum-units ask requires a server offer-policy binding. Without a resolver, reference admission retains its host minimum and original validation refusal before persistence. A composed resolver binds or refuses before any quote, order-draft or runtime write; identity persistence retains its existing earlier ordering. Accepted evidence is bounded and the bound version follows authoritative, steady and replacement quotes (N2).
Migration: An owned saved acquisition quote may continue before re-quoting only when subject context, basket, total, terms, contact, invoice, delivery and starter state match exactly; edits and failed/incomplete lookups take normal quoting (N3).
Migration: Scoped inventory admission contention returns retryable unavailability without provider dispatch or compensation capability; retry identities are unchanged (N4). Raw database error classification remains an adapter responsibility.
Migration: Starter admission accepts injected terms and a supplied graduation constraint, includes the 21-day graduation cadence, compares acquisition revision and rate, and freezes the selected second-delivery discount with steady quote policy/version (N5). Reference starter defaults remain host inputs. End-to-end managed checkout with this cadence requires the managed forwards to land (L1).
Migration: The best-effort account-link helper accepts an optional trigger for its existing timeout log; without a trigger its log and timeout behavior are unchanged (N8).
Migration: Saved-method alias and recurring-mode metadata are host-defined string generics throughout the checkout resolver, handler, orchestration, command and runtime APIs. Reference bindings retain their existing provider unions, wire values and execution behavior.
Migration: The offer-evidence JSON-length limit is internal; consumers use the exported evidence schema.
Migration: The reference browser quote context now admits optional shipping and resolved acquisition terms through their existing validators, preserving strictness and existing fields (donor D3; K1-scope port carried by K2). `pricing/browser` re-exports the identical schema objects without new validation logic.
Migration: `outbox.commerceOrderDraftCreatedEventSchema` now accepts the 21-day starter cadence at `payload.quoteSnapshot.quote.context.starterPack.graduation.cadenceDays`, `payload.orderDraftSnapshot.context.starterPack.graduation.cadenceDays`; invalid-cadence issue alternatives change from `[14, 28]` to `[14, 21, 28]` in that order (donor N5). End-to-end managed checkout with this cadence requires the managed forwards to land (L1).
Migration: `outbox.commerceOrderDraftCreatedOutboxRecordSchema` now accepts the 21-day starter cadence at `payload.quoteSnapshot.quote.context.starterPack.graduation.cadenceDays`, `payload.orderDraftSnapshot.context.starterPack.graduation.cadenceDays`; invalid-cadence issue alternatives change from `[14, 28]` to `[14, 21, 28]` in that order (donor N5). End-to-end managed checkout with this cadence requires the managed forwards to land (L1).
Migration: `outbox.commerceOrderDraftCreatedPayloadSchema` now accepts the 21-day starter cadence at `quoteSnapshot.quote.context.starterPack.graduation.cadenceDays`, `orderDraftSnapshot.context.starterPack.graduation.cadenceDays`; invalid-cadence issue alternatives change from `[14, 28]` to `[14, 21, 28]` in that order (donor N5). End-to-end managed checkout with this cadence requires the managed forwards to land (L1).
Migration: `checkout.checkoutRequestSchema` now accepts the 21-day starter cadence at `intent.starterOffer.steady.cadenceDays`; invalid-cadence issue alternatives change from `[14, 28]` to `[14, 21, 28]` in that order (donor N5). End-to-end managed checkout with this cadence requires the managed forwards to land (L1).
Migration: `checkout.checkoutResponseSchema` now accepts the 21-day starter cadence at `authoritativeQuote.quote.context.starterPack.graduation.cadenceDays`; invalid-cadence issue alternatives change from `[14, 28]` to `[14, 21, 28]` in that order (donor N5). End-to-end managed checkout with this cadence requires the managed forwards to land (L1).
Migration: `contracts.commerceQuoteSchema` now accepts the 21-day starter cadence at `context.starterPack.graduation.cadenceDays`; invalid-cadence issue alternatives change from `[14, 28]` to `[14, 21, 28]` in that order (donor N5). End-to-end managed checkout with this cadence requires the managed forwards to land (L1).
Migration: `contracts.createOrderDraftRequestSchema` now accepts the 21-day starter cadence at `quoteSnapshot.quote.context.starterPack.graduation.cadenceDays`; invalid-cadence issue alternatives change from `[14, 28]` to `[14, 21, 28]` in that order (donor N5). End-to-end managed checkout with this cadence requires the managed forwards to land (L1).
Migration: `contracts.createOrderDraftResponseSchema` now accepts the 21-day starter cadence at `orderDraft.quoteSnapshot.quote.context.starterPack.graduation.cadenceDays`; invalid-cadence issue alternatives change from `[14, 28]` to `[14, 21, 28]` in that order (donor N5). End-to-end managed checkout with this cadence requires the managed forwards to land (L1).
Migration: `contracts.createQuoteBatchResponseSchema` now accepts the 21-day starter cadence at `quotes.0.context.starterPack.graduation.cadenceDays`; invalid-cadence issue alternatives change from `[14, 28]` to `[14, 21, 28]` in that order (donor N5). End-to-end managed checkout with this cadence requires the managed forwards to land (L1).
Migration: `contracts.createQuoteResponseSchema` now accepts the 21-day starter cadence at `quote.context.starterPack.graduation.cadenceDays`; invalid-cadence issue alternatives change from `[14, 28]` to `[14, 21, 28]` in that order (donor N5). End-to-end managed checkout with this cadence requires the managed forwards to land (L1).
Migration: `contracts.orderDraftSummarySchema` now accepts the 21-day starter cadence at `quoteSnapshot.quote.context.starterPack.graduation.cadenceDays`; invalid-cadence issue alternatives change from `[14, 28]` to `[14, 21, 28]` in that order (donor N5). End-to-end managed checkout with this cadence requires the managed forwards to land (L1).
Migration: `contracts.publicCreateQuoteBatchResponseSchema` now accepts the 21-day starter cadence at `quotes.0.context.starterPack.graduation.cadenceDays`; invalid-cadence issue alternatives change from `[14, 28]` to `[14, 21, 28]` in that order (donor N5). End-to-end managed checkout with this cadence requires the managed forwards to land (L1).
Migration: `contracts.publicCreateQuoteResponseSchema` now accepts the 21-day starter cadence at `quote.context.starterPack.graduation.cadenceDays`; invalid-cadence issue alternatives change from `[14, 28]` to `[14, 21, 28]` in that order (donor N5). End-to-end managed checkout with this cadence requires the managed forwards to land (L1).
Migration: `contracts.quoteContextSchema` now accepts the 21-day starter cadence at `starterPack.graduation.cadenceDays`; invalid-cadence issue alternatives change from `[14, 28]` to `[14, 21, 28]` in that order (donor N5). End-to-end managed checkout with this cadence requires the managed forwards to land (L1).
Migration: `contracts.starterPackPlanSchema` now accepts the 21-day starter cadence at `graduation.cadenceDays`; invalid-cadence issue alternatives change from `[14, 28]` to `[14, 21, 28]` in that order (donor N5). End-to-end managed checkout with this cadence requires the managed forwards to land (L1).
Migration: `intent.configuratorIntentSchema` now accepts the 21-day starter cadence at `starterOffer.steady.cadenceDays`; invalid-cadence issue alternatives change from `[14, 28]` to `[14, 21, 28]` in that order (donor N5). End-to-end managed checkout with this cadence requires the managed forwards to land (L1).
Migration: `persistence.configuratorIntentPersistenceRequestSchema` now accepts the 21-day starter cadence at `starterOffer.steady.cadenceDays`; invalid-cadence issue alternatives change from `[14, 28]` to `[14, 21, 28]` in that order (donor N5). End-to-end managed checkout with this cadence requires the managed forwards to land (L1).
Migration: The reference subscription starter-marker reader now also accepts the 21-day graduation cadence, matching the checkout starter plan; 30 days remains refused (donor N5). End-to-end managed checkout with this cadence requires the managed forwards to land (L1).

- Move generic draft/finalize/intent/resume stores, cancellation and sweep adapters, bounded recovery classifiers and token helpers into `commerce/server`. Reference factories inject existing schemas, ordered arguments, response projections and phone normalization; verified subject stamping remains last. Recovery projection/routes stay reference-owned; the C2 release handoff is to be released.
Migration: Runtime-finalize `acquisition_terms_changed` now retains its scoped conflict reason; database-triggered safe pre-dispatch draft compensation and repricing become reachable once the managed forwards land (L1) (N1).
Migration: Draft catalog-head-moved, missing-anchor and offer-membership refusals now map to catalog-admission conflicts without superseding a draft (N1).
Migration: Expired subscription recovery permits an absent host subject only with the exact persisted neutral-command marker and all other eligibility fences; public runtime schemas gain no marker bypass (N6).
Migration: Recovery commercial fingerprints now include shipping terms version, currency, flat charge and threshold; same-money policy drift refuses recreation (N6).
Migration: The token-state classifier permits continuation only for active/order-not-recoverable, separates expired-policy handling and refuses revoked/used/missing/unknown states. Retained routes are not rewired by this addition (N7).
Migration: `StarterDeclaration` stays internal to the checkout engine; derive a declaration type from the `createStarterOfferGuard` binding signature instead of importing a standalone type from `commerce/server`.

- Add the unchanged physical-table offer-availability projection at `commerce/server` over a structural client and explicit provider predicate, and the pure status/reason ladder at browser-safe `commerce`. Reference adapters retain SDK/provider policy and delegate to the one package implementation; M06 retains normalized stock reads and reservation TTL ownership. No preview ATP switch or second allocator.
Migration: The reference reservation binding now maps protected inventory `55P03` failures to scoped `inventory_admission_busy`/`inventory_lock_unavailable` details, refuses schema fallback under contention and preserves the original retry keys (N4). Checkout exposes the existing retryable refusal before dispatch; no compensation capability is fabricated.
- Give structural draft, resume, intent and compensation factories neutral RPC/query names. Reference bindings retain their incumbent exported names and behavior.

- Add experimental neutral OMS schema cores, browser-safe DTOs and ports, generic handler factories, read builders and managed adapters through the existing commerce entries. Reference wrappers bind identity, settlement, fiscal fields, governance and provider projections. No versions, SQL, migrations or pack caps change.
Migration: Host integrations supply `respond`, `authorizeAdmin` and optional read-gate/schema bindings. Mutation request parsing and response envelopes use the donor shared helpers; invalid results remain 502, nominal conflicts 409 and upstream throws 503 with their existing messages.
Migration: Managed clients are structural and RPC-only; query hydration and idempotent note persistence require a separately injected query capability. Manual refund marking calls only the operator-mark RPC and creates no refund.
Migration: Neutral read contracts omit private identity and first-cycle presentation, use open provider/accounting status strings, a neutral fiscal field and neutral provider counter. Hosts extend the schema and pass projections through final validation to preserve their existing response fields and acceptance.
Migration: The reference replacement facade now delegates to the existing fulfillment handler instead of its local handler engine. For managed results, request parsing, success bodies (including defaulted released hold IDs), replay receipts, metadata, idempotency keys, RPC arguments, receiver identity, named 409 refusals and ordinary 400/401/403/405/502/503 responses are unchanged. The fulfillment handler additionally recognizes the native-unsupported sentinel and returns its specific 503; the old local handler would classify that sentinel as an invalid 502 response. The managed adapter does not emit this sentinel. Neither path creates a refund or confirms delivery alignment.
Migration: Default neutral settlement validation checks a three-letter currency and labels empty totals with `XXX`; hosts inject their actual acceptance/default policy. Delivery summaries and labels use neutral defaults until the host supplies its projections.
Migration: Browser-safe `./commerce` exports schemas and pure helpers; handlers, managed RPC/query adapters and detail composition now import from the Node-only `./commerce/server` entry. `./commerce/contracts` remains type-only.
Migration: Unprojected OMS timeline labels now use canonical step keys (for example `delivered`) instead of the reference locale labels. Unknown tokens retain `Delivery status updated`; reference presentation remains behind the existing `timelineLabel` projection. Managed query clients must implement the required `is(column, value)` filter for hydration; class query receivers are preserved by the adapter factory.
Migration: Omitted fulfillment debug now defaults to `No fulfillment data.` in neutral detail schemas. The reference schema binding retains its previous localized summary and serialized field order.
Migration: Commerce no longer re-exports the core locale label helper `timelineLabelForStep` or the label-bearing `FULFILLMENT_STATUS_MAP`. Presentation consumers import these from their core owner or host binding; commerce retains pure canonical step and recovery helpers.
Migration: OMS binds K1 order-money and paid-event exports directly. The concrete OMS payment type is `OmsOrderPaymentStatus`, using K1's unchanged generic `OmsPaymentStatus<PaymentIntentStatus>`. Fulfillment recovery DTOs are commerce-owned alongside their pure recovery helpers.
Migration: Regenerated `commerce.api.md`, `commerce-contracts.api.md`, `commerce-server.api.md`, `communications.api.md`, `fulfillment.api.md` and `identity.api.md` reflect this final declaration graph. Beyond the commerce additions described above, existing declarations change order only: newsletter event `ignored`, fulfillment status members and identity lifecycle-stage members move within their existing declarations. Before and after member sets and types are identical; consumers need no code or SQL migration for this ordering.
- @openlup/platform size growth: Neutral OMS read model, handlers, managed adapters and contracts moved into `@openlup/platform/commerce` and the new Node-only `./commerce/server` entry, together with the rest of the M11 commerce stack; K1+K3a measured 1,562,728 packed bytes; adding K3b, K4, K2 (K2a x1.4) and F3 projects 1,749,300 packed bytes; caps raised once with 10% headroom to 1,925,000 packed bytes, 1,648,000 code-gzip bytes, 8,970,000 unpacked bytes, 2,520 code files and 2,580 total files (K3a PR #370, cap-raise commit 5e42e9ec).

- Add experimental returns, native order review/media and separate hosted-feedback contracts at `@openlup/platform/commerce`, with handlers and adapters at `@openlup/platform/commerce/server`. Reference paths remain thin facades; no route, SQL, activation or release is added.
- Migration: Import returns and native order-review/media handlers and adapters from `@openlup/platform/commerce/server`; schemas and port declarations remain at `@openlup/platform/commerce`. Standalone returns handlers require an injected `BffResponder`; reference handler signatures and observed response context are preserved by their facades. Raw upload HTTP types now use the equivalent package HTTP shapes.
- Migration: Hosted-feedback schemas and RPC-name constants are available from `@openlup/platform/commerce`; Supabase submit/token-check factories are at `@openlup/platform/commerce/server`. Adopters must supply `submit_order_feedback` and `check_order_feedback_token`; native `db/platform` has neither RPC. Hosted feedback remains distinct from native order reviews.
- Returns scope (F9): only request, approve and reject exist. `restockDisposition`, `refundMode` and `refundAmountCents` record intent; receive, restock and refund execution were never implemented. Request owner/key/fingerprint enforcement stays in the database; the contributed TypeScript RPC arguments are unchanged.
- Native handler donor-ahead command-runner contribution is observably identical to the prior inline handlers: the 96 pre-move result pins pass, including admin error mapping and exact `replayed` presence. No behavior migration arises from this command-runner contribution.
- HOST-OWNED class (b) retention: review delay is SQL-only, 14 days native and 21 days in the contributed managed profile. No TypeScript delay seam or SQL change is included.
- Media retains its existing private storage/upload seams. M02 blob storage lacks private read, inspection, temporary write and promotion operations, so a behavior-changing bridge is not included.
- Migration: The package default returns reason set is neutral. Use `createCommerceReturnsSchemas(reasonCodes)` and the customer handler's `requestSchema` dependency for host policy; the reference keeps the legacy set with BASE-identical parsed output, refusal details and responses. Return request/approve/reject RPC behavior is unchanged.
- Migration: Reference browser review and hosted-feedback facades restore jitless Zod initialization before package schema construction. This restores BASE/donor CSP behavior without adding global configuration to the package modules.
- Migration: `runOrderReviewCommand` is internal to the package. Import the customer/admin handler factories from the commerce/server entry; the reference customer-handler facade keeps its BASE factory export.
- Migration: Handlers, adapters and raw upload use the existing `@openlup/platform/commerce/server` entry. The `./commerce` runtime graph is browser-safe; `./commerce/contracts` stays type-only. Reference import paths and observed behavior are unchanged.

- Add experimental Node-only commerce domain-effect consumers at `@openlup/platform/commerce/server`; browser-safe event contracts, projections and ports stay at `@openlup/platform/commerce`. No new executor, emitter or dispatcher.
- Record omitted adopter-private W8/W9 assertions and their owners in the [reference commerce guide](../../src/domains/commerce/README.md#w8w9-conformance-dropped-adopter-private-assertions).
- Migration: Import handler factories, registry composition and `CommerceEmailRuntime` from `@openlup/platform/commerce/server`. The browser entry never imports the server entry or M08 runtime.
- Migration: Reference email handlers and the dispatch registry bind a single neutral implementation. Package ports use `contextName` and `messageId`; reference adapters retain their existing extension/provider fields and public send behavior.
- Migration: `uniqueRegistry` is injected from the existing outbox rail, with no new package dependency. `CommerceEmailRuntime` requires explicit communications parser, transactional scaffold, outcome mapping, locale, money, line-label, paid-presentation, tracking and notification-policy bindings. Reference locale, formatting, provider outcomes and legacy tracking URLs remain unchanged.
- Migration: Refund notices display amounts only with `refundEvidenceVersion: "provider-refund.v2"`; historical order totals and unversioned refund amounts no longer appear as refund evidence (donor-ahead).
- Migration: The frozen refund consumer subset ignores legacy `totalCents` and admits optional string `refundEvidenceVersion`; supplied refund amounts and currencies retain their existing validation.
- Migration: Paid-receipt presentation forwards its proved discount percentage, including non-default percentages (donor-ahead); commercial eligibility stays with the host.
- Migration: Core handler descriptors and expected-descriptor validation are available before claiming. Claim order, flags, independent paid-email/fulfillment duties, same-event timeout composition and risk gating retain donor behavior.
- Migration: Channel-owned buyer communication settles as processed with `skipped: "channel_owns_buyer_comms"`, using a live policy read per event. Cancellation email remains unregistered; its fact can be consumed through adopter `extraHandlers`.
- Migration: Producer event-type literals and payload schema behavior remain unchanged; the draft-event factory accepts exact host snapshot schemas. The neutral source projection preserves external-reference bytes and case, with no inventory SQL or exposure default.
- Migration: Reference email payload parsing binds the existing fulfillment `parseOutboxPayload` export; its schema issues and bounded discard reason are unchanged. K1 owns all producer schemas through `createCommerceOutboxEventSchemas`; all nine golden parse/refusal cases pass unchanged.
- Migration: Paid-fulfillment registration re-exports the existing fulfillment descriptor, preserving its identity, event literal and timeout instead of maintaining a second descriptor.

- Add an experimental structural commerce contribution at the existing composition entry, with explicit installed commerce exports, namespaced ports and existing handler, route and schedule descriptors. Duplicate registrations refuse before maps can overwrite an executor.
- Add an inert, default-off reference commerce binding over existing package callables and the existing native checkout-recovery adapter. Only ready schema observations admit work; unknown and unsatisfied candidates leave the serving selection intact. Native recovery records reminder intents, authorizes their delivery and compacts terminal outbox rows; managed-only expiry and recreation remain separate.
- K5 adds no refactor: the event-contract gap and server entry scaffold are already resolved in the preceding imports. Existing commerce witnesses and engines remain unchanged; no SQL, timer, route activation or second executor is introduced.
Migration: `@openlup/platform/composition` additively exports `createCommerceContribution`. Supply the selected callables, complete required schema and existing descriptors; the factory declares them without installation or execution. Existing imports and default compositions need no change.

- Managed commerce migrations preserve the exact reviewed fixture bytes and ordered prerequisite chain.
Migration: Guest configurator destinations do not rewrite saved delivery or payment preferences; preference writes require a server-proved matching account.
Migration: Legacy omitted-country fallback uses `platform_region_code()` for address identity and insertion; configure the adopter's settlement region. Neutral commands require explicit country.
Migration: Return creation and replay require the server-supplied principal's owned order and identical normalized command; foreign or changed commands refuse atomically.
Migration: Checkout payment-link receipts use the service-only operator entry point and the `checkout_payment_link_mint` audit action.
Migration: Subscription finalize validates retained acquisition terms under the shared policy lock; policy writers require its exclusive counterpart. Completed finalize replay preserves its response after policy changes; one-time checkout is exempt.
Migration: The acquisition terms reader refuses absent effective terms; the no-policy finalize compatibility branch remains available.
Migration: New-purchase stock reads use ATP with renewal exemption fixed false, bounded SKU arrays and conservative stale reporting. The service-only reader uses owner privileges with `SECURITY DEFINER` and `search_path = pg_catalog, pg_temp`.
Migration: Starter graduation admits 14, 21 or 28 days, while provisional creation uses the retained starter interval and subscription timezone default. Rolling back below the forward with a 21-day marker is unsupported; roll forward.
## [0.26.0]

- Publishable on the npm `latest` dist-tag as `0.26.0`, from tag
  `openlup-platform-v0.26.0`.

Managed dunning attempt replay.

Carry the exact applied failure attempt through renewal propagation. Managed
same/stale observations replay the canonical result; newer attributed failures
advance and revoke prior recovery authority, including used tokens.

Migration: `CycleChargeFailurePropagationPort.openDunningCase` now requires nullable `failedPaymentAttemptId`; update host implementations and callers to pass the applied transition's identity.
Migration: `applyFailedResult` may return `paymentAttemptId?: string | null`; return the durable applied attempt so propagation can forward it, including on replay.
Migration: managed hosts must pass exact applied-transition attribution to the new overloads. Fresh missing attribution refuses with SQLSTATE `55000`; do not substitute the current or prepared attempt. Already-applied donor schema/backfill requires the explicit host mapping in DATA_AND_MIGRATIONS.

Native attempt-replay parity remains REGISTERED with M10; these managed forwards
do not implement native parity or authorize host activation.
## [0.25.0]

- Publishable on the npm `latest` dist-tag as `0.25.0`, from tag
  `openlup-platform-v0.25.0`.

- Re-pin the pending M10/F17 control fixtures after landed M08/M09 without
changing either installation rail, the migration manifest or landed N1. The
16-entry packet has seven native and nine managed pins. Native X restores
ATP-counted late-positive stock recovery; Y filters paid retry candidates
before LIMIT. Fold command-preview receipt replay into uninstalled N2, keeping
apply unchanged. Preserve the historical 14-pin approval reader and exact
prefix, definition, statement, ACL and catalog controls. Real PostgreSQL
witnesses cover ATP, starvation, all 43 fresh command scenarios and raw preview
replay with no counts/columns/xmin delta.

No package SQL asset, export, runtime activation or external CI dependency is
introduced. The development-preview boundary remains.

- Fix uninstalled N3 normal_due pagination to exclude waiting/stock_secured cases before LIMIT, preventing normal-renewal starvation.

- Repair uninstalled N2 donor no-op truth for native bundle/resize, plan, package, add-on and same-UTC-day slide commands before repricing: preserve locked prices after catalogue changes, writing only the command receipt, with no quote, event or version increment. Native resize compares lines/cadence; portion mode/factor remain host-owned without native storage. Predicate-removal mutants cover every mapped donor action; apply stays unchanged.

- Audit pending M10 donor change and no-op semantics together. N2 plan edits
apply requested core lines; new add-ons normalize quantity, preserve cadence
and compare UUIDs by value. N3 preserves paused waits, filters eligible recovery
before LIMIT, binds frozen reads to the current active schedule, reports free
stock separately from own holds, and ignores closed/unpaid realization notices.
Real PostgreSQL tables cover applied state, no-op/refusal/replay and rolled-back
assignment mutants. Installed rails and N2 apply remain unchanged; channel
exposure/admission parity stays outside the frozen stock-seam claim.

- Close the 0.24.0 known limitation that managed dunning exhaustion still pauses active subscriptions.
- Land the reviewed managed M1/M2 prefix: refunds preserve subscription lifecycle and paid history; exhausted dunning stays open with NULL retry and active service until authorized same-cycle repair.
- Folded scope E-gate-replay-loop-landed-untested: retain the existing interleaving-aware catalog replay and add the Docker-free landed N1/M1/M2 witness.
- Folded scope D-earlier-pin-digest-unplanted: prove CI and release refuse changed earlier M1 bytes beneath landed M2.

Migration notes: Apply M1 then M2. Existing paused, expired and refund-cancelled history is not rewritten or reactivated. The existing first-cycle refund stock-release guard remains; later refund-evidence parity and stock-wait/winback changes are separate. No runner is activated.

- Add native N2 command preview/apply stores and a P1 command adapter with atomic future terms, actor/key/actual-command receipts and applied/replayed/noop/refused outcomes; preserve frozen current obligations and existing native callers.
- Type-level flip for dev-preview consumers: `NATIVE_SUBSCRIPTION_CAPABILITIES.genericBundleCommands.supported` and `.commandBoundReceipts.supported` change from `false` to `true`; command results now include `SubscriptionCommandRefusal`.

Migration: install N1 then N2 through the complete native manifest; preserve receipts on rollback. Accepted future prices use lock_until_edit, proration none. Address mutation and private introductory/graduation policy stay host-owned; native activation continues to require captured payment evidence.

Migration (C73, temporary limitation): managed `subscription_create_provisional_for_checkout` stamps an explicit timezone literal equal to today's `subscriptions.timezone` column DEFAULT. Adopters changing that DEFAULT must also replace the function until the scheduled follow-up forward follows the DEFAULT; no managed SQL changes here.

Migration: `SubscriptionCommandPort.apply()` may now return `SubscriptionCommandRefusal` (`outcome: "refused"`), so callers must handle it.

- Type-level change visible to dev-preview consumers: `RenewalPaymentRail.execute` adds an optional `failure` field for explicit failure evidence.
- A host or driver skips `openCase` after a replayed `applyFailure` receipt only when that rung's case propagation already committed; otherwise recovery must complete propagation. The P8 retry driver must add a replay/case-advanced signal and a zero-delta witness for replay after committed propagation.
- N2 preview follows the supplied core lines for plan-length changes (omitted lines retain stored expansion); new add-ons normalize missing/nonpositive quantity to one, add-on actions preserve cadence, and quantity updates/removals compare variant UUIDs case-insensitively.

Land the seven reviewed managed stock-wait/ATP and F17 refund-parity forwards.
Managed hosts can use the service-role SQL functions and pgTAP witnesses; the
package declares the SQL surface and keeps TypeScript stock recovery unavailable
because no managed adapter implements the stock-wait/availability ports.

Migration: apply the complete managed prefix through `20261024185100` before
calling stock-wait or refund-evidence functions. M4 extends M2's active/open
continuity with wait exclusion before LIMIT. M5 makes positive customer
cancellations immediately winback-eligible within 120 days, retaining episode
dedupe, and maps started/resumed notices. F17 accepts cumulative provider snapshots,
emits one refunded event on transition, and preserves M1 refund/lifecycle
independence. Keep captured obligations and receipts on rollback and disable the
host stock-wait driver first. SQL installs no scheduler or payment executor.

ATP protects active upcoming demand within 14 days plus live provider hard holds.
The exposure hook remains zero; current donor channel admission is deferred.
This is a development-preview SQL surface, not a composed managed TypeScript port
or a claim of advance future-cycle reservations or stable installation support.

Native stock-wait persistence, frozen discovery and stock-only refusal recovery
now have transaction-bound adapters. The native ATP/new-purchase read protects
hard holds and fixed 14-day soft subscription demand; the renewal allocator uses
the same seam. X restores late-paid released stock once, and Y filters paid and
settled retry obligations before LIMIT. Managed stock wait and runner composition
remain separate; native selection still requires passing real-PostgreSQL proof.

Migration: install the native N3, ATP seam, allocator, X and Y prefix in filename
order, with their package twins and regenerated selected-catalog-v2 inventory.
Migration: upgrading hosts must grant their native inventory-reserving runtime
role EXECUTE on public.inventory_available_to_promise(text,text,timestamptz,boolean)
and public.inventory_channel_exposure_quantity(text,text), plus SELECT on the
seam's underlying relations as listed in Data and migrations, before using the
updated allocator or N3 stock-wait paths.
`StockWaitStorePort.listCandidates` now returns `StockWaitFrozenCase[]`: discovery
may have no durable case yet. Hosts must retain its frozen snapshot and binding.
Frozen discovery requires the active current schedule; paused current waits remain open.
Deficits separate own reserved units from free ATP and subtract both for missing
units. Closed or pending-payment resume callbacks return null without writes; paid
fulfillment-pending orders can complete realization admission.
No advance reservation, physical coverage guarantee or one-time checkout writer
is introduced. No pause, payment execution or parcel-arrival fact is added.
Uncaptured stock refusals rotate on the operation selection timestamp even when
missing or stale stock prevents case creation, allowing replenished work through
a bounded candidate page.

M10 P6 + P8: composed subscriptions (development preview)

Migration: Additive `./subscriptions` facades are `createSubscriptionServices`, `createSubscriptionCommandExamples`, `createSubscriptionLifecycleMessages` and `subscriptionLifecycleTemplate`; hosts explicitly supply readiness, execution, commands and M04 delivery. No factory activates serving work. `SubscriptionLifecycleFact` is exported from this entry; `subscriptionLifecycleTemplate(kind, retryAttempt?)` preserves the installed payment-failure rungs (1, 2, otherwise 3). `runRenewalBatchRows` exposes the existing per-row error-result isolation for composed hosts.
Migration: Additive `./composition` entry `createSubscriptionContribution` describes exactly one selected subscription schedule; off supplies none. Hosts bind its callable to their existing population lease and observe the complete installed schema.
Migration: `createPostgresRetryStore` adds `failureProgress(operationId,key)`, returning receipt replay and committed case progression. The native retry driver completes interrupted propagation and skips already advanced cases; existing applyFailure/openCase signatures remain unchanged.

The inert native reference binding composes mandatory G23, dunning and stock wait.
Captured alignment cases retain authority under off. Prepared attempts reconcile
without re-execution; ordinary retries bind the frozen mandate and logical cycle.
M04 owns delivery; M12 owns aggregation. No SQL asset, serving swap, release or
managed TypeScript recovery is introduced. Native multi-cycle prepaid and M07
prepared-attempt-store capabilities retain their named unsupported boundaries.
## [0.24.0]

- Publishable on the npm `latest` dist-tag as `0.24.0`, from tag
  `openlup-platform-v0.24.0`.

- Require Zod `^4.6.6` to fix GHSA-mrhx-c7xc-m3w5; oversized constrained
  request collections fail before element validation accumulates errors.
- Preserve the observation adapter's accepted minute-precision occurrence timestamps and raw
  idempotency-key bytes with the updated validator; impossible dates still fail.

- Add the optional `runFulfillmentDispatchWorker.shadowCommandFingerprint` callback for a pure, local adopter command hash in shadow mode. Without it, shadow evidence still hashes the same `JSON.stringify(request)` bytes with SHA-256. The callback must return a lowercase 64-hex SHA-256 digest of the adopter's canonical command bytes, never command contents, credentials or contact data. The package accepts only strings matching `/^[a-f0-9]{64}$/`; invalid output or a throw returns a typed refusal with closed cause `adopter_fingerprint_invalid` or `adopter_fingerprint_failed`, without raw output, exception text or claim/attempt/evidence writes. Stage/live never invoke the callback. The fingerprint is used across shadow claim/readback/attempt, including mapped-attempt replay; shadow never begins, and live preparation must produce the same identity; shadow still performs no provider preparation, credentials lookup or POST.
- Preserve optional boolean `submissionAttempted` and `responseBodyRead` facts on typed dispatch errors and finalize evidence. `submissionAttempted: false` proves no provider submission was attempted; absence is unknown. `responseBodyRead: true` means the response body was read, including empty or malformed JSON; `false` means reading failed, and absence means there is no body-read evidence. Credential/request-construction failures include explicit non-submission proof; command validation/rebuild retains its closed `not_dispatchable` refusal. No raw body, exception prose or credentials enter these facts; durable projections admit only actual booleans.

Migration: existing callers need no changes. `shadowDispatchEvidence(request)` becomes `shadowDispatchEvidence(request, commandFingerprint?)`; omitting the new optional argument keeps the same evidence bytes and hash. These facts allow adopter classification without inferring uncertainty from retryability. Package classification remains unchanged: definitive rejections (including an unreadable HTTP 400 body) are `not_dispatched`; ambiguous submission and unreadable successful acknowledgements are `unknown`. No release, default binding, route, schedule or activation is added.

- Add inert native unsupported invoicing ports and runner-independent offline adapter conformance for exact recovery, parent identity, scoped absence, declared host capabilities and safe evidence.
- Document the invoicing design and host boundaries without installing workers, stores, fiscal providers, routes or activation.

- Extract invoice issue sequencing, snapshot/canonical line verification, unchanged allocation, payment evidence and handoff helpers into the existing invoicing entry; retain host payloads, keys, seller/tax policy and routing.
- Migration: compatibility callbacks preserve existing RPC/provider request bytes, issue fences and handoff descriptors. No native store, D7/O2 behavior, default provider, executor registration or activation is added.

- Add correction and reversal workers to the experimental invoicing entry, preserving durable correction identity, recovery, host event/key semantics and fenced outcomes. The reference host requires an explicit conforming correction bridge; its legacy vendor copy stays unchanged and unselected.
- Migration: introduce the two pinned managed v2/compatibility forwards with versioned adapter and pgTAP callers. Unkeyed attempted legacy corrections remain visibly unresolved for provider reconciliation. Preview correction references use correctionRef. Native forwards and runtime activation remain separate.
- See the [M09 forward owner](../../docs/platform/DATA_AND_MIGRATIONS.md#m09-invoicing-forward-design-and-control-approval) for sync-first settlement and permanent-failure parking.
- Registered limit: multi-reason / late-issue compensation can yield more than one full correction per invoice, as the incumbent does today.

- Add an experimental structural-executor native invoice store, a create/readback issue binding, separate native/managed migration descriptors, and six byte-identical sparse SQL assets. Read-only bounded discovery exposes duty/order IDs before facts are installed. Missing host fiscal facts refuse before writes; local-only document construction retains its previous behavior. Native fresh non-ready preflights settle before dispatch; stale preflight/finalizer results write no failure.
- Migration: append the three reviewed native duty/effect/payment forwards at positions 77–79 after the unchanged 160000/165000 prefix. Install the complete catalogue. Native child-document and managed base-row corrections have distinct descriptors. Seller revision and activation remain separate.

### Independent native invoicing duties

Experimental invoicing adds `collectInvoiceDuties` and
`createIndependentInvoiceDutyBinding` for explicitly invoked, separately committed
duty collection. Native fulfillment no longer waits for accounting readiness or
invoice requests. Managed dispatch behavior stays unchanged.

Install the full native catalogue, including 190000/191000 before the exact
reviewed 192000 payment-decoupling forward. Captured settlement and dunning
recovery survive invoice capture failure; retained paid/handoff facts support
later repair. New unlinked payment events retain `accountingRequested=false`,
including after independent issue; historical linked events retain their readback.
Use owed-duty readback for invoice progress. No payment
export, provider activation, scheduler registration or fiscal default is added.

- Extract invoice delivery, PDF validation, accepted-document synchronization, payout item recording and document-history/read helpers into the existing invoicing entry; bind the reference host facades through explicit callbacks.
- Migration: F8 retains A2 payout transport and exact settlement keys; the legacy batch/payment importer preserves donor calls and aggregate results, while package receipt reuse across item scopes is an identity conflict with continued processing and no extra write; distinct recorded receipts require an item-capable host recorder/resolver. F11 retains M04 content, recipient, locale, transport and uncertainty. F9 bounds reference consumers; F12 leaves runbooks and customer correction intent host-owned. Native delivery uses an optional host envelope projection over P4’s store; job store mode binds fenced terminal/backoff outcomes (whole seconds clamp 60..86400, absent/invalid 900, retryable:false parks); callback mode requires terminalFailure before claim; native history requires a safe owned projection. PDF downloads now refuse invalid bytes; the reference panel displays closed diagnostic codes without free-text provider errors. No SQL, activation, executor or fiscal-policy change.

Explicit invoicing composition and first-claim seller revision

PART A: `createInvoiceServices`, `InvoiceServices` and `createInvoiceContribution`
use the existing `/invoicing` entry. Host selection is default-off; readiness
precedes factories and claim. Native helpers compose the real P4/P5 store,
collection, delivery, sync and read-model implementations. Host-specific factories
retain auth, configuration, transport/query projection and the existing executor,
registry and lease. Targeted module runs refuse before leasing.

PART B — Migration: native 195000 and managed 195100 are forward-only,
byte-identical introductions of the approved CTL-M09-4 fixtures. Eligible
obligations freeze the seller at their first-ever durable claim, independently
for corrections; retries retain it. Previously claimed legacy obligations keep
execution-time fallback. Issued documents and installed buyer/line facts are
unchanged. Native reversals use the correction request branch; managed order
reversals preserve incumbent results through the seller request wrapper.
Unknown/unsupported seller reads and order-scoped managed corrections refuse
before claim. SQL replay conflicts surface as typed identity conflicts.

### Selection and installation boundary

Invoicing remains EXPERIMENTAL and DEFAULT-OFF. The issue/correction/reversal,
durable duty collection, native store, delivery/document/payout sync, safe history
and first-claim seller revision helpers are available for explicit host composition.
Select a provider and capability, bind host ports and establish readiness before
factories or claim; the structural contribution registers nothing itself. Fiscal
policy, ownership/authentication, M04 transport, artifact/history projections,
execution leases and route/job registration remain host responsibilities. No live
provider, fiscal acceptance or inbox-delivery evidence is established. Adopters
must not activate unselected or unready invoicing, or infer activation from SQL.

M10 subscription renewal/retry stages remain EXPERIMENTAL, INCOMPLETE and
DEFAULT-OFF, not for adopter activation: contracts, native stores/executor and
N1 SQL are present, but runner activation and the G23/N1 host composition,
correlation, authorization and replay obligations remain pending. Native delivery
alignment must remain off or shadow until the host composes the renewal runner
with its G23 admission decorator.

Migration: upgrade core, outbox and platform together from `0.23.0` to `0.24.0`
for exact internal peers. Install the complete canonical native migration chain
through position 80 (`20261022195000_invoicing_seller_revision.sql`), including
invoicing positions 77/78/79 (`190000`/`191000`/`192000`); P5 adds no SQL and P7
adds position 80. Sparse package projections are not an installation chain.
Managed installations use their own ordered forwards, including correction
`193000`/`193100` and seller `195100`; managed descriptor paths are catalogue
references, not files installed by the npm tarball. Preserve first-claim seller
snapshots and legacy fallback; there is no retroactive backfill or reversal of
forward SQL on application rollback. Retain the `0.23.0` shadow/observation retry
and legacy stock-fingerprint migration precautions when upgrading older rows.

### Limits closed by this set

- The earlier invoicing contract-only/no-SQL/no-worker surface limit is closed:
  P1b–P7 introduce explicit services, native store and helpers, with CTL-M09-1–4
  reviewed forwards at native positions 77–80 and the managed correction/seller
  forwards; see the [design boundary](../../docs/platform/plans/oss-m09-invoicing.md#p7-composition-and-seller-revision).
  Default activation and live fiscal/provider acceptance remain unclaimed.
- M08 stock-evidence replay/reopen was already closed in `0.23.0` by position 76;
  this set does not close its legacy fingerprint conflict or other M08 gaps.

### Known limitations

- Managed dunning exhaustion still pauses active subscriptions; retaining active status needs a managed forward. Native N1 lands the bounded retry/failure repair, with the host obligations below still pending.
- D8-1: native advisory v2 promo-code candidates/rejection details unavailable.
- D8-2: native mounted v2 issue/honor/fallback unavailable.
- D8-3: native acquisition-only mounted issuance/honor unavailable.
- D8-4: full native/managed eligibility equivalence unavailable.
- Bundle-1: independent DB human-only actor-kind enforcement absent natively; first in the native-backend parity round.
- Bundle-2: managed-equivalent actor-kind/email history absent natively.
- Bundle-3 closes injected-reader M05 mounted admin/feed readback only. Native new-purchase stock read absent despite P5a installed-store proof; deferred second after bundle-1 (owner 2026-10-21); readiness refuses.
- Bundle-4: incumbent real-PostgreSQL contention only; no exactly-once guarantee.
- Managed schema/pgTAP retain `44.404`; removal needs owner decision/forward; reference composition supplies it to app code.
- A1 offline only; account/hosted-time/owner TEST evidence unclaimed; `communications/klaviyo` verification-pending.
- M05 omitted opt-ins preserve defaults/outputs/read order/schedules/refusals/acceptance-token bytes/SQL.
- Native inventory adjustment unavailable; address writes refuse readiness. Flat-rate save needs selected port/Core readiness/applied-seed observation.
- Native shipping audit unavailable; handler swallows best-effort audit failure.
- Native flat-rate integer bounds (0 through host maximum; reference 100,000 minor units) use request schema, not DB CHECK.
- Managed ATP/forecast/dated-supply/pagination readback unproved/pending M06.
- Managed two-session locks/concurrency/uncovered compensation unproved/pending M06.
- Managed exact-prefix upgrade/ledger unproved/pending M06.
- Managed address idempotency/conflict/readback unproved/pending M06.
- Managed successful flat-rate read/save unproved/pending host authority.
- M06 stock-wait lifecycle/durable timing/staging controls retain C5/C6; busy/try-gate, continuity/flag/TTL transfers are dispositions, not PASS.
- Shipping national-registry fields/locale-specific `canonicalAddressKey` fold await M16 host market pack/key migration; reference shipping copy stays locale-specific until M16.
- Native durable prepared storage, method setup, absence reopen and cumulative refunds unavailable; no production installation parity claimed.
- Typed refusal-envelope forwarding unavailable (`failureReason` only); reusable registration needs host ownership resolution.
- Incomplete chargebacks stay refunds/unapplied: reclassification bypasses evidence validation into dispute apply; limited operator recovery.
- Audit compatibility still detects `chargeId`; refund operation identity/original money supply no typed charge identity.
- M07 follow-up: repair poll can clear host redirect; post-timeout verify never restarts polling; unlocalized poller; fixture builds/never calls handler.
- M07 follow-up: reference status route wrong-rail witness.
- M07 follow-up: explicit reference-route refusal for unsupported method setup.
- M07 follow-up: deployment-neutral disabled-verify reason.
- M07 follow-up: reference card normalizer missing-amount path; package settling evidence already requires positive money.

- Native delivery alignment stays off or shadow until a host composes the native automatic-renewal runner with the G23 renewal admission decorator. The decorator alone neither composes nor activates the runner.
- The core fulfillment status map carries localized adopter labels; replace them with host-injected labels or internationalization keys at the host presentation boundary.
- The warehouse adapter example is opt-in and has offline conformance only; no provider-account proof or activation is established. Exact absence, label create/void and cancellation remain unsupported.
- After an alignment extension, a deferred renewal operation at the old schedule remains claimed with no reader or reservation effect. Changed terms snapshots conflict under the existing snapshot-conflict rules.

Native parity remains host-owned at these seams. Missing native bindings use the shared `FULFILLMENT_NATIVE_UNSUPPORTED` refusal; no partial write or parity claim is implied.

| Amendment | Host-owned seam and native boundary |
| --- | --- |
| G18 | Replacement creation and atomic eligibility/replay receipts; native replacement callback refuses. |
| G19 | Operator mutations, actor attribution and replay receipts; native mutation callbacks refuse. |
| G20 | Customer alignment rows; native reader refuses, while the pure delay projection remains callable. |
| G21 | Commerce list/detail and shipments overview; native read callbacks refuse. |
| G22 | Authoritative preparation edits, authorization and replay receipts; missing preparation binding refuses before dispatch, after disabled/selection/readiness checks. |

- M08 parity D2 KEEP-GAP: native dispatch finish still loses rejected/unknown error detail.
- M08 parity KEEP-GAP: immutable stock snapshot/alert evidence storage is absent; cursor JSON is overwritten. Hosts retain referenced evidence.
- Stock-evidence replay/reopen is CLOSED by native position 76; legacy `0.22.0` alert fingerprints still conflict with `23505`, including after resolution.

### Invoicing registered limitations

These are notes carried from the landed design, not fixes in this preparation.

- M07 `payment_truth_readback` still joins `accounting_documents`: operator
  ACCESS EXCLUSIVE DDL or denied ACL can block/refuse the call. New unlinked
  payment events remain `accountingRequested=false` after independent issue;
  use owed-duty readback for invoice progress (PR #334).
- Managed multi-reason and late-issue compensation can create more than one full
  correction per invoice. A later finalizer can be fenced `claim_inactive`, leaving
  its row `processing`; failed/pending rows on already-corrected parents may never
  be reclaimed. Reconcile provider identity/evidence, including unresolved attempted
  legacy corrections. Broader reversal/manual arbitration needs a separately
  designed replacement forward (PR #329, #330, #348).
- An in-flight issue can still compensate outside the seller wrapper with
  `legacy_fallback`; latest-parent reselection retains incumbent behavior.
  Managed keys are scoped to invoice/provider/reason, and delegated void stores
  no key; native cross-order reuse refuses. Pre-wrapper native reversal-key
  retries can conflict after wrapper evidence is added (PR #346, #348).
- Managed paid/handoff contention (`55P03`) is a visible retryable no-effect
  refusal with no automatic adapter retry. Fail-soft dispatch can finish without
  an invoice request; durable recreation can require operator recovery and delayed
  shipped-without-invoice monitoring (PR #348).
- A bad host fiscal revision can refuse an entire scoped/provider batch. A null
  payment `providerRef` falls back to the fiscal provider: hosts must supply explicit
  payment identity. A failing `store.fail` aborts remaining leased work; retain
  lease recovery and host retry handling (PR #334).
- Reversed-duty fact installation can still report owed: read authoritative
  reversal/duty evidence, never treat that answer as permission to issue.
  Unsupported reversal and parked document/request residues remain visible and
  unclaimable; later fact installation/reversal retry can change their diagnostics
  (PR #332, #334; design phase obligations).
- Native corrections ride the issue batch; a separate correction operation without
  a host factory refuses `host_binding_required`. Unknown native seller selection
  currently maps to non-retryable unsupported; hosts must handle recovery explicitly
  (PR #348).
- Delivery visibility must exceed transport timeout. Fenced settlement, database
  failure or lease expiry can abort a batch and leave unsent leased rows uncertain.
  Retryable/unsupported transport diagnostics may project as `retryable`; counters
  omit projection failures/parked mismatches, so inspect durable status/error
  evidence. Malformed projections and permanently invalid PDFs can retry without
  an attempt cap (PR #332, #344).
- Reused settlement-receipt detection continues within one call only; it does not
  detect another item's reuse in a later run. Legacy host aggregates expose item
  conflicts through count differences; distinct receipts require an item-capable
  recorder/resolver (PR #344).
- Hosts retain accepted-document observation polling and safe history composition.
  `resolveDownload` must bind the document to the authorized order; the package
  ticket check compares `documentRef`. Opaque-reference filtering covers its listed
  schemes only (PR #344).
- Closed diagnostic policy reduces managed message-only/non-allowlisted errors to
  `unknown`; an empty/non-string earlier `code` can hide a later closed code. The
  separate OMS projection retains redacted free text. Missing-order cleanup can
  log error rather than warn with the same refused/discarded outcome (PR #344, #348).
- PDF content-type normalization retains OpenLup behavior; signature checks are
  stricter than donor ASCII decoding. `invoicePdfFilename` falls back to English
  `invoice`; supply host captions (PR #344).
## [0.23.0]

- Publishable on the npm `latest` dist-tag as `0.23.0`, from tag
  `openlup-platform-v0.23.0`.

- Add `approveTrackingUrl` inputs to `verifyAndNormalizeFulfillmentObservation`,
  `PostgresFulfillmentShipmentSpineOptions`, `FulfillmentAdapterConformanceSubject`
  and reconciliation `trackingCodecs`. Under the strict default, provider tracking
  URLs persist only with host approval and must be query-free and credential-free
  HTTPS; host-built tracking URLs pass unchanged, including query strings.
- Existing `reconcileFulfillmentObservations` callers now receive row-local unknown
  readback failures (`ok: false` with `failures`) while recognized rows still
  process.
- Observation ingest (`verifyAndNormalizeFulfillmentObservation`, the native
  `recordObservation`, `reconcileFulfillmentObservations` and
  `runFulfillmentReconciliationPage`) now applies the durable-sink sanitizer: provider-derived
  references outside the opaque reference rule (for example `#1001` or
  `ORD/2026/1`) are stored as null or redacted and counted instead of verbatim,
  and `firstReceivedAt` must be an RFC 3339 timestamp with an offset; other
  values fail ingest or the reconciliation row. A correlation refused to null can
  be quarantined as `missing_correlation` in reconciliation.
- Fulfillment reconciliation inputs replace `readLocalFulfillmentState` with
  `readLocalFulfillmentStatus`, `latestStatusOccurredAt` and `readHandedOverAt`;
  migrate host persistence implementations to these three reads.
- Add exported page observation contracts and `runFulfillmentReconciliationPage`
  for host-owned scheduling, checkpoint resume and HTTP/ledger result projection;
  exact lookup remains separate. `providerCalls` counts logical page-port reads,
  including failures and exhaustion, separately from transport retries.
- Add redacted dispatch transcript/mapping fields, typed operation errors,
  acceptance recovery evidence and provider-status occurrence evidence. Existing
  unchanged stage/live dispatch identities retain their stored evidence for native replay.
- Migration: shadow drafts/attempts recorded by `0.22.0`'s native dispatch store
  do not replay after this change: shadow now hashes the local candidate rather
  than the provider-prepared command. Claim may consume a remap or raise
  `fulfillment_dispatch_remap_exhausted`; an existing attempt may raise
  `fulfillment_attempt_key_conflict`. Complete or abandon such drafts before
  upgrading. The `0.22.0` native dispatch store has no adopter; no compatibility
  transition is supplied.
- D2 KEEP-GAP: native `fulfillment_dispatch_finish` drops rejected/unknown error
  detail; durable retention is a scheduled SQL follow-up.

- Compatibility: `getStock()` and `getStockMovements()` now return a row union;
  consumers must discriminate rejections with
  `"kind" in row && row.kind === "rejected"` before reading observation fields.
  Provider read failures now return failed worker results (`ok: false`) with
  persisted `providerError` diagnostics when the provider supplies a typed failure,
  instead of throwing. Hosts can map those
  failures to HTTP 502; terminal cursor-write failures still reject.
  Cursor reads, running-cursor writes, local stock/class/reservation reads and
  stock/evidence writes or SKU evidence resolution now also resolve `ok: false`
  instead of rejecting when a terminal failed cursor can be persisted.
- `SyncCursor` adds optional `syncRunId`, `counts`, `items`, `alerts`, `staleSync`
  and `error`, worker results add `rejected`, `items`, `providerError` and `refusal`,
  and `fulfillment_stock_sync_cursors.error_code` now stores safe operation reasons
  (including `operation:SQLSTATE`) or typed provider/admission reasons instead of
  the generic `io_failure`.
- Mixed valid/rejected batches with valid stock rows succeed, retain rejection
  counts and diagnostics, evaluate/resolve alerts for valid SKUs and advance
  `lastStockSyncedAt`; an empty stock response is also valid, but a nonempty stock
  response with no valid stock rows is malformed and non-retryable even with valid
  movements, preserves prior coverage gaps and cannot resolve stale alerts.
  Typed disabled, not-ready and bad-identity refusals retain their original reason
  and retryability in the worker result and cursor.
  Blank stock SKU references are skipped before persistence; stale-sync recovery
  resolves after the terminal cursor, with cleanup failure preserving success.
  Stock and movement rejection diagnostics carry a `kind` discriminator.
  Stock-sync redirects are non-retryable, report `redirect_refused` and make only
  one GET attempt; exhausted stock network reads remain retryable through the stock
  failure projection. Product-sync retains the base client diagnostics and retry
  behavior, including `retryable: false` after exhausted network reads.
- Stock-sync alert fingerprints now contain only `requestKey`, `skuRef` and
  `thresholdKind`: changing quantities, severity or run evidence under the same
  key returns `replayed: true`. Different SKUs or thresholds use different keys;
  a changed identity under a reused key still conflicts.
- Closed the scheduled KEEP-GAP for stock alert refresh/reopen with native forward
  `20261022165000_fulfillment_stock_evidence_replay_reopen.sql`. Matching-identity
  replay reopens the alert, refreshes severity/quantities and clears `resolved_at`;
  identity mismatches retain SQLSTATE `23505`.

Migration: install the complete native catalogue through `20261022165000` before
stock adoption. The package descriptor and SQL asset project that same forward;
replay preserves the row identity, first-seen time and historical resolver run.
There is no managed forward or legacy fingerprint rewrite.

Migration: alert rows written by 0.22.0's native port carry the earlier whole-input fingerprint; subsequent writes under those keys conflict with SQLSTATE `23505`, and resolve only marks the row resolved while retaining its key and fingerprint, so it does not clear the conflict. Legacy fingerprints are documented only; this change does not rewrite them.

- Fulfillment ingress exposes receipt IDs, a host-neutral HTTP result mapping,
  counted correlation/timestamp/tracking refusals and persisted safe superseded
  causes. The opt-in adapter preserves donor webhook key bytes and defaults to
  strict opaque references. Adopters can explicitly allow wider reference shapes
  through `observationCodecs.approveReference`; tracking URLs retain their strict
  default policy. `carrierRef` now stores the service-derived lowercase carrier
  prefix by default, or the safe kind returned by `normalizeCarrier`, and effects
  receive that same value as `carrierKind`. Both are null when no kind is available
  or service evidence is refused; raw provider carrier codes have no fallback,
  matching donor deduplication. Strict timestamp validation applies only at
  webhook ingress, accepting compact offsets and local timestamps as before;
  reconciliation and stock-movement timestamp parsing retain PR2 behavior.
  Hosts retain referenced raw evidence.

Migration (observation ingress): donor-format colon identities remain the
compatibility target. Observation receipts/effects recorded by 0.22.0's native
stores under package digest keys are not recognized under the incumbent colon
keys, so retrying such an event can apply tracking again. Replaying a superseded
receipt processed by 0.22.0 fails with `fulfillment_observation_outcome_conflict`.
Drain in-flight observation retries before upgrading. No bridges or aliases are
provided for these native rows. Wider incumbent correlation/tracking references
require an explicit adopter allowlist; the default refuses and reports them.

Close the scheduled native stock-evidence refresh/reopen gap with forward
`20261022165000_fulfillment_stock_evidence_replay_reopen.sql` and its byte-identical
fulfillment package projection. Matching fingerprints refresh severity and nullable
quantities, reopen status, and clear `resolved_at`; identity, first-seen time and
historical resolver metadata survive. Existing-row replays and resolution serialize
on the row lock. Fingerprint mismatches still raise `23505`.

Migration: install the complete canonical native catalogue through `20261022165000`
before stock adoption, preserving its immutable ledger prefix. Sparse package SQL
is not a standalone install chain. The managed baseline already has this behavior.
Legacy 0.22.0 whole-input fingerprints are not rewritten and still conflict with
PR1 identity fingerprints, including after resolution.

- Add experimental invoicing declarations and explicit default-off capability selection, preserving exact absence, uncertain effects, correction identity and owed-duty visibility.
- Freeze host fiscal/facts/seller/money, registry, artifact, delivery, payout-item and safe account-history seams without installing a worker, store, provider or route.

Approve only the exact frozen M10/F17 native and managed SQL packet through a separate forward-control class, with inert fixtures, refusal plants and a required real PostgreSQL/pgTAP catalog gate. This control adds no migration, runtime activation or new permission to an installation.

- Add experimental subscription contracts and exact server/browser subpaths, preserving schedule identity, graph transaction boundaries, deferred admission and explicit native capability refusals.
- Contribute the unchanged hosted cycle, refusal and durable failure mechanisms with injected policy and their characterization; preserve native captured-case protection through rollback until actual arrival.

- Add injected native renewal and retry stores and a native executor using the subscription ports; bind hosted charge/failure facades to the contributed mechanism and existing M07 policies.
- Type-level change visible to dev-preview consumers: `capabilities.retryRecovery` changes from `"unavailable"` to `"selected"` (asserted in packages/platform/test/subscriptions/portFit.test.ts).

Migration: Install native N1 through the full ordered manifest before composing the retry driver. Native declines can retry or recover the original obligation instead of stalling indefinitely (F16); exhaustion leaves an active subscription and open case with no next retry. Preserve ledgers on rollback. The initial binding preserves case-before-outcome order and atomic terminal/bookkeeping writes. An existing immutable receipt short-circuits initial terminal replay before settlement, rebinding or case propagation, preserving all later retry effects; no runner is activated and M07 native prepared-store parity remains unavailable.

Host obligations: establish explicit logical-cycle correlation before invoking the runner (including prepare/execute). Ordinary retries must use the frozen mandate/authorization; N1 does not bind an ordinary retry method, so the P8 retry driver or host must enforce this, with a composition witness added in P8. Prepared retries retain the existing non-terminal `retry_scheduled` disposition with no next dispatch date. Bare `failed` execution status without explicit failure evidence requires verified readback (or remains awaiting an ACK).

A host or driver must never call `openCase` after a replayed `applyFailure` receipt, and the P8 retry driver must add a zero-delta replay witness.

### Warehouse product-sync parity

A3 #311 restores product-sync parity and safe diagnostics in the opt-in warehouse
adapter, including product/pack projection and injected transport behavior.
It remains default-off with offline evidence only and no provider-account proof.

Migration: upgrade the complete core/outbox/platform set from `0.22.0` to
`0.23.0` for exact peers. Install the complete canonical native chain through
position 76 (`20261022165000_fulfillment_stock_evidence_replay_reopen.sql`),
including native N1, before selecting native stores. Sparse package SQL is not
an installation chain. Follow the shadow-draft, observation-retry and legacy
alert-fingerprint migration notes above; rollback preserves the forward ledger.

### Experimental stages: no adopter activation

M10 subscription renewal/retry is **EXPERIMENTAL, INCOMPLETE and DEFAULT-OFF**,
not for adopter activation. This set includes P1 exports, the forward controls,
and P2 native renewal/retry stores and executor with native N1 SQL landed.
No runner is activated. G23 composition and N1 correlation, frozen authorization
and replay obligations remain pending: compose admission before any new cycle,
bind a logical cycle before prepare/execute, enforce frozen authorization on
ordinary retries, and never open a case after a replayed failure receipt.
The later retry driver still owes its zero-delta replay witness.

M09 invoicing capability selection and type-only contracts are
**EXPERIMENTAL, INCOMPLETE and DEFAULT-OFF**, not for adopter activation.
There is no invoicing SQL, store, worker, provider or route in this stage.
Installing the set does not register subscription or invoicing routes, workers
or a renewal runner; host composition remains explicit.

### Known limitations

- Managed dunning exhaustion still pauses active subscriptions; retaining active status needs a managed forward. Native N1 lands the bounded retry/failure repair, with the host obligations below still pending.
- D8-1: native advisory v2 promo-code candidates/rejection details unavailable.
- D8-2: native mounted v2 issue/honor/fallback unavailable.
- D8-3: native acquisition-only mounted issuance/honor unavailable.
- D8-4: full native/managed eligibility equivalence unavailable.
- Bundle-1: independent DB human-only actor-kind enforcement absent natively; first in the native-backend parity round.
- Bundle-2: managed-equivalent actor-kind/email history absent natively.
- Bundle-3 closes injected-reader M05 mounted admin/feed readback only. Native new-purchase stock read absent despite P5a installed-store proof; deferred second after bundle-1 (owner 2026-10-21); readiness refuses.
- Bundle-4: incumbent real-PostgreSQL contention only; no exactly-once guarantee.
- Managed schema/pgTAP retain `44.404`; removal needs owner decision/forward; reference composition supplies it to app code.
- A1 offline only; account/hosted-time/owner TEST evidence unclaimed; `communications/klaviyo` verification-pending.
- M05 omitted opt-ins preserve defaults/outputs/read order/schedules/refusals/acceptance-token bytes/SQL.
- Native inventory adjustment unavailable; address writes refuse readiness. Flat-rate save needs selected port/Core readiness/applied-seed observation.
- Native shipping audit unavailable; handler swallows best-effort audit failure.
- Native flat-rate integer bounds (0 through host maximum; reference 100,000 minor units) use request schema, not DB CHECK.
- Managed ATP/forecast/dated-supply/pagination readback unproved/pending M06.
- Managed two-session locks/concurrency/uncovered compensation unproved/pending M06.
- Managed exact-prefix upgrade/ledger unproved/pending M06.
- Managed address idempotency/conflict/readback unproved/pending M06.
- Managed successful flat-rate read/save unproved/pending host authority.
- M06 stock-wait lifecycle/durable timing/staging controls retain C5/C6; busy/try-gate, continuity/flag/TTL transfers are dispositions, not PASS.
- Shipping national-registry fields/locale-specific `canonicalAddressKey` fold await M16 host market pack/key migration; reference shipping copy stays locale-specific until M16.
- Native durable prepared storage, method setup, absence reopen and cumulative refunds unavailable; no production installation parity claimed.
- Typed refusal-envelope forwarding unavailable (`failureReason` only); reusable registration needs host ownership resolution.
- Incomplete chargebacks stay refunds/unapplied: reclassification bypasses evidence validation into dispute apply; limited operator recovery.
- Audit compatibility still detects `chargeId`; refund operation identity/original money supply no typed charge identity.
- M07 follow-up: repair poll can clear host redirect; post-timeout verify never restarts polling; unlocalized poller; fixture builds/never calls handler.
- M07 follow-up: reference status route wrong-rail witness.
- M07 follow-up: explicit reference-route refusal for unsupported method setup.
- M07 follow-up: deployment-neutral disabled-verify reason.
- M07 follow-up: reference card normalizer missing-amount path; package settling evidence already requires positive money.

- Native delivery alignment stays off or shadow until a host composes the native automatic-renewal runner with the G23 renewal admission decorator. The decorator alone neither composes nor activates the runner.
- The core fulfillment status map carries localized adopter labels; replace them with host-injected labels or internationalization keys at the host presentation boundary.
- The warehouse adapter example is opt-in and has offline conformance only; no provider-account proof or activation is established. Exact absence, label create/void and cancellation remain unsupported.
- After an alignment extension, a deferred renewal operation at the old schedule remains claimed with no reader or reservation effect. Changed terms snapshots conflict under the existing snapshot-conflict rules.

Native parity remains host-owned at these seams. Missing native bindings use the shared `FULFILLMENT_NATIVE_UNSUPPORTED` refusal; no partial write or parity claim is implied.

| Amendment | Host-owned seam and native boundary |
| --- | --- |
| G18 | Replacement creation and atomic eligibility/replay receipts; native replacement callback refuses. |
| G19 | Operator mutations, actor attribution and replay receipts; native mutation callbacks refuse. |
| G20 | Customer alignment rows; native reader refuses, while the pure delay projection remains callable. |
| G21 | Commerce list/detail and shipments overview; native read callbacks refuse. |
| G22 | Authoritative preparation edits, authorization and replay receipts; missing preparation binding refuses before dispatch, after disabled/selection/readiness checks. |

- M08 parity D2 KEEP-GAP: native dispatch finish still loses rejected/unknown error detail.
- M08 parity KEEP-GAP: immutable stock snapshot/alert evidence storage is absent; cursor JSON is overwritten. Hosts retain referenced evidence.
- Stock-evidence replay/reopen is CLOSED by native position 76; legacy `0.22.0` alert fingerprints still conflict with `23505`, including after resolution.
## [0.22.0]

- Publishable on the npm `latest` dist-tag as `0.22.0`, from tag
  `openlup-platform-v0.22.0`.

- Add eleven experimental reference-application support exports on the existing payment vendor subpaths. Reuse contributed execution, readback, mapping and diagnostic helpers; preserve the no-charge error class identity. Neutral payment exports and default activation remain unchanged.

Migration: none.

### Opt-in warehouse fulfillment example

Add the experimental, opt-in warehouse fulfillment entry described in the README behind the frozen neutral fulfillment ports: explicit injected I/O, prepared-byte binding, closed evidence, token observations and positive readback. Default-off; account readiness is host-owned. Exact absence, label create/void and cancellation remain unsupported.

Missing or malformed evidence refuses before credential resolution or HTTP.

Migration: none

### Offline warehouse fulfillment conformance

Prove the opt-in warehouse fulfillment entry described in the README with M08's offline conformance runner using injected
HTTP and synthetic fixtures. Cover dispatch replay and refusals, observation,
readback, stock and product sync, plus real-worker host-ledger fences after
restart and retention eviction. No provider-account or activation proof is claimed.

Migration: none

### Fulfillment contracts and status canon

Add experimental `fulfillment` and type-only `fulfillment/contracts` entries with
contributed status decisions, strict core parser bindings, concrete provider/store
ports and injected default-off capabilities. No adapter, executor, route or default
profile is activated; existing reference integrations remain unchanged.

Declared adaptation: empty or absent provider selection is a typed refusal in the
new package, rather than the donor host's implicit simulator alias. The donor alias
remains an open owner follow-up; this contribution does not change donor logic.
Private provider trace columns and registry/environment values are excluded from
the neutral package; persisted command fingerprints and opaque host keys are retained.

Migration: none (new surface; no existing reference behavior changes).

### Fulfillment paid handoff and fenced dispatch

Add the paid outbox handler/recovery classifier, injected dispatch worker and
separate durable command-ledger protocol through the new fulfillment entry.
Preserve one contact remap, opaque host keys, actual-command fingerprints,
readback/attempt/begin order and local accepted-proof repair without another POST.
Provider/money/inventory authority remains injected; no SQL, route or activation.

Approved port amendment G14 adds recordProviderAttempt to the new
FulfillmentStorePort. It records only sanitized prepared DispatchEvidence plus
mode/recorded status and opaque references, after authoritative claim readback;
same-key replay writes no second attempt and contact remap retains its own key.
No new named export or subpath is added by this method. Other contracts are unchanged.

Correctable draft re-claim must refresh fingerprint and evidence atomically.
Store conformance and native durability/fencing and SQL proofs remain later work.

Migration: none (new surface; contracts and orchestration land in one release).

### Fulfillment observation and sync workers

Add neutral observation effects, verified ingress, observation reconciliation,
tracking, stock/product sync, read-only evidence handlers and the offline
runFulfillmentAdapterConformance at the existing fulfillment entry.

Migration: approved G15 extends the unreleased SyncCursor with optional
coverageGapSkus (legacy absence reads as []). Only consecutive succeeded runs
confirm a reservation coverage gap; running/failed cursors clear the set.
Migration: approved G16 changes readLocalInventoryStock(requestedAt) to typed
unaggregated lines with skuRef, quantity balances, fulfillable, locationStatus,
lotStatus and expiresAt. The worker filters/sums at the captured clock; expiry
exactly then is excluded. Inventory authority and the provider stock-sync shape
are unchanged.
Migration: approved G17 adds inline localPersistence: ingress records eventKey
receipts preserving firstReceivedAt and marks processing idempotently;
reconciliation reads local status/latestStatusOccurredAt/handedOverAt. No named
persistence type is exported. Durable replay and processing remain host obligations.
A superseding conflict returns superseded but persists only processed status,
without a dedicated superseded-reason field.

Correlated ingress requires a nonblank observation or dispatch external reference
before acceptance/status/effects/processed mark; failure leaves the receipt
unprocessed. Stock-contention annotation is best-effort before the original stock
failure is rethrown; recovered-picked receipt diagnostics remain typed. Effects
retain stock → handover → tracking → invoice and callback/throw order.
Reconciliation fails the run on unknown readback and projects unmapped correlation
evidence before host calls. Product evidence reads retain safe authorization/read
refusal detail. Private codecs, keys, carrier URLs and provider errors stay
host-owned; typed evidence replaces raw payload pass-through. The conformance
runner accepts adapter-owned offline subjects and returns sanitized evidence;
fixture checks do not establish durable store atomicity or arrival alignment.

### Fulfillment native persistence and delivery alignment

Add native shipment, evidence, stock, recovery, dispatch, paid-handoff and
alignment stores through the existing fulfillment entry. Sparse migration
projections bind native units 5/27/51/73/74; install the complete catalogue.
Coverage-gap cursor state and received/status/processed evidence are
durable, while local inventory lines and contact preparation remain explicit
host inputs. Native 3pl acceptance uses a dispatch evidence receipt and preserves
the cancellation fence without inventing an owned label or physical packing.

Native admission: overdue-delivery admission guards only NEW cycle
admission/insert, matching the donor's guard_cycle_insert. Existing-cycle retries
through renewal operations and dunning bypass admission and neither mint nor
consume a one-use receipt. No retry_scheduled state or payments lifecycle change is
introduced. Native continuity requires the complete canonical migration graph,
real-PostgreSQL installation, replay and access-control checks.

### Fulfillment operator lifecycle and customer delay projection

Add host-owned operator and replacement handlers through the fulfillment entry.
Mutation callbacks require actor attribution and idempotency keys; the host owns
atomic replay receipts and replacement eligibility, reservation and hold effects.
Native bindings return a shared typed unsupported refusal without writing.
Customer delay projection keeps absent cases distinct, hides aligned history
when the schedule advances and never presents manual review as protection.
Label helpers preserve transient downloads and cleanup uncertainty. Current
parcel helpers retain sequence selection and companion attribution. These
exports mount no route, dispatch no parcel and attest no replacement arrival.

### Fulfillment commerce reads and recorded progress

Add host-owned commerce list/detail projections, a shipments overview handler and
typed read callbacks. Projected payment status passes through unchanged and
native reads return the shared unsupported refusal. Preserve opaque host overview
buckets and the legacy shipment-status facade. Progress completion requires
recorded milestones and uses the host-resolved customer step.

### Fulfillment internal simplification

Reuse the empty stock-balance constructor in aggregation and sync, and append to
private recovery groups without copying each growing array. Fulfillment results,
public contracts, key bytes and effect order remain unchanged.

### Fulfillment service composition and preparation

Add explicit default-off fulfillment services, a structural contribution and an
inert reference preparation binding. Authoritative source edits and redacted
context synchronization share the native dispatch and shipment locks. Missing
preparation refuses readiness. No route, schedule, renewal wrapper or automatic
dispatch is activated.

### Fulfillment presentation ownership

The status canon, actual-evidence tracking progress, current-parcel selection and
canonical fact parsers belong to `@openlup/core/fulfillment`. Platform keeps thin
compatibility re-exports and preserves its existing narrowed fact type names.
Fulfillment contracts re-export the shared status and progress types from core.
Server orchestration remains in platform. Browser code, including the host
status, fact and current-parcel facades and the account order views, imports
these helpers from core, so no browser graph loads the platform fulfillment
runtime.

Migration: existing platform imports remain valid; no application or schema
migration is required. Core exposes narrowed fact aliases with a `Canonical`
prefix while its generic fact exports retain their names.

Migration: upgrade core, outbox and platform together from `0.21.0` to `0.22.0` for exact peer pins. Install the complete canonical native migration chain through units 73/74 (`20261022080000_fulfillment_command_ledger.sql` and `20261022090000_fulfillment_delivery_alignment.sql`), never the sparse package projections alone. Before, these fulfillment services were host-owned; after, explicitly compose selected ports and default-off services. Nothing mounts routes, schedules dispatch or composes the native renewal runner automatically. Keep native alignment off or shadow until the G23 decorator is composed. Arrival alignment remains once and later-only; undelivered replacements remain outstanding, and replacement confirmation must only record actual customer arrival. Preserve G15–G17 cursor, receipt and local-status persistence when implementing host stores. An application rollback does not reverse the forward migrations; older runners refuse the extended ledger.

### Known limitations

- Portable dunning repair has no managed twin: exhaustion still pauses active subscriptions there; retaining active status needs a managed forward.
- D8-1: native advisory v2 promo-code candidates/rejection details unavailable.
- D8-2: native mounted v2 issue/honor/fallback unavailable.
- D8-3: native acquisition-only mounted issuance/honor unavailable.
- D8-4: full native/managed eligibility equivalence unavailable.
- Bundle-1: independent DB human-only actor-kind enforcement absent natively; first in the native-backend parity round.
- Bundle-2: managed-equivalent actor-kind/email history absent natively.
- Bundle-3 closes injected-reader M05 mounted admin/feed readback only. Native new-purchase stock read absent despite P5a installed-store proof; deferred second after bundle-1 (owner 2026-10-21); readiness refuses.
- Bundle-4: incumbent real-PostgreSQL contention only; no exactly-once guarantee.
- Managed schema/pgTAP retain `44.404`; removal needs owner decision/forward; reference composition supplies it to app code.
- A1 offline only; account/hosted-time/owner TEST evidence unclaimed; `communications/klaviyo` verification-pending.
- M05 omitted opt-ins preserve defaults/outputs/read order/schedules/refusals/acceptance-token bytes/SQL.
- Native inventory adjustment unavailable; address writes refuse readiness. Flat-rate save needs selected port/Core readiness/applied-seed observation.
- Native shipping audit unavailable; handler swallows best-effort audit failure.
- Native flat-rate integer bounds (0 through host maximum; reference 100,000 minor units) use request schema, not DB CHECK.
- Managed ATP/forecast/dated-supply/pagination readback unproved/pending M06.
- Managed two-session locks/concurrency/uncovered compensation unproved/pending M06.
- Managed exact-prefix upgrade/ledger unproved/pending M06.
- Managed address idempotency/conflict/readback unproved/pending M06.
- Managed successful flat-rate read/save unproved/pending host authority.
- M06 stock-wait lifecycle/durable timing/staging controls retain C5/C6; busy/try-gate, continuity/flag/TTL transfers are dispositions, not PASS.
- Shipping national-registry fields/locale-specific `canonicalAddressKey` fold await M16 host market pack/key migration; reference shipping copy stays locale-specific until M16.
- Native durable prepared storage, method setup, absence reopen and cumulative refunds unavailable; no production installation parity claimed.
- Typed refusal-envelope forwarding unavailable (`failureReason` only); reusable registration needs host ownership resolution.
- Incomplete chargebacks stay refunds/unapplied: reclassification bypasses evidence validation into dispute apply; limited operator recovery.
- Audit compatibility still detects `chargeId`; refund operation identity/original money supply no typed charge identity.
- M07 follow-up: repair poll can clear host redirect; post-timeout verify never restarts polling; unlocalized poller; fixture builds/never calls handler.
- M07 follow-up: reference status route wrong-rail witness.
- M07 follow-up: explicit reference-route refusal for unsupported method setup.
- M07 follow-up: deployment-neutral disabled-verify reason.
- M07 follow-up: reference card normalizer missing-amount path; package settling evidence already requires positive money.

- Native delivery alignment stays off or shadow until a host composes the native automatic-renewal runner with the G23 renewal admission decorator. The decorator alone neither composes nor activates the runner.
- The core fulfillment status map carries localized adopter labels; replace them with host-injected labels or internationalization keys before any stable-framework claim.
- The warehouse adapter example is opt-in and has offline conformance only; no provider-account proof or activation is established. Exact absence, label create/void and cancellation remain unsupported.
- After an alignment extension, a deferred renewal operation at the old schedule remains claimed with no reader or reservation effect. Changed terms snapshots conflict under the existing snapshot-conflict rules.

Native parity remains host-owned at these seams. Missing native bindings use the shared `FULFILLMENT_NATIVE_UNSUPPORTED` refusal; no partial write or parity claim is implied.

| Amendment | Host-owned seam and native boundary |
| --- | --- |
| G18 | Replacement creation and atomic eligibility/replay receipts; native replacement callback refuses. |
| G19 | Operator mutations, actor attribution and replay receipts; native mutation callbacks refuse. |
| G20 | Customer alignment rows; native reader refuses, while the pure delay projection remains callable. |
| G21 | Commerce list/detail and shipments overview; native read callbacks refuse. |
| G22 | Authoritative preparation edits, authorization and replay receipts; missing preparation binding refuses before dispatch, after disabled/selection/readiness checks. |
## [0.21.0]

- Publishable on the npm `latest` dist-tag as `0.21.0`, from tag
  `openlup-platform-v0.21.0`.
- Preview set: core/outbox unchanged, UI private `0.0.0`; published `0.20.0` size baselines, unchanged caps.

### Cumulative M07 status: payment truth and repair surfaces complete for this wave

- Experimental payments/contracts/runtime: unchanged prepared ordering; neutral execution/evidence/readback/conformance, verified truth, first-receipt ingress, method lifecycle/reconciliation; host-owned persistence, translation/failure policy.
- Native PostgreSQL truth/settlement/later-only alignment; three unchanged sparse SQL projections, not an install chain. Refunds never cancel subscriptions.
- Repair/recovery/buyer verify inject rail capabilities; unknown rails refuse. Reference BFF retains mapping/schemas/ownership/auth order/transient callbacks. Browser/verify outcomes never prove payment success.
- Reference-application source (no new export), opt-in repair view: `commerce/paymentStatusClient`, `commerce/paymentVerifyClient`, `payment/components/PaymentStatusPoller`; stored paid alone confirms, redirects require HTTPS, collection/confirmation stay injected, unsupported setup is visible. Exact file/specifier guards refuse broad commerce/operator clients; source-import proof keeps default view unmounted.
- Truth services/one optional named binder use the host executor, no new schedule/executor. Selectors default-off: nothing activates by default. First-insert adapter fingerprint excludes receipt time/audit.
- Two experimental example adapter subpaths under `./payments/`, named in the README. Card-processor example: three frozen exports, injected host client/neutral ports; refund creation, split authorization/capture and exact absence unavailable; cancellation needs host support.
- Regional-processor example: host I/O, Model O aliases, verified observations, purpose-sensitive readback; check certificate validity/notification freshness. Both examples have no import I/O/default binding and await account TEST evidence.
- Example adapter advisory: mismatched nonzero refusal money stays unknown/manual; trusted document refusals mean customer data correction; configuration mismatches throw before I/O. Unpaid/transient no-dispatch classifications unchanged.
- Settling money missing/invalid/non-positive or blank currency refuses as amount mismatch; conformance requires positive money. Empty optional transients stop false leak refusals; JSON-escaped transients in diagnostics/readbacks/stored payloads and payer contact in execution results now refuse.
- Private types reuse canonical money/attempts; unused imports removed, runtime/API unchanged.

Migration: upgrade all `@openlup/*` `0.20.0` → `0.21.0` for exact pins. No schema migration; install the canonical catalogue, not sparse projections. Attempts add optional method selection/transient payer contact; contact is dispatch-only, never persisted/audited/logged/diagnosed. Missing adapter-required input requires exact before-dispatch `notDispatched`. Registration refs/kind/status require host `resolveMethodOwner` client/subscription ownership or are omitted. Lifecycle/normalized nested audit copies typed fields only; conformance scans all for secrets/contact. Adapter-filtered redacted audit never stores raw bodies; typed evidence overrides reader facts, audit bag fills untyped facts; identity/fingerprint exclude bag/receipt time. Other changes need no migration, and nothing rewires a host automatically.

Migration: F2 replaces assumed full refund with `require-evidence`: missing/null kind/amount/operation identity is durably recorded/acknowledged, not applied. Supply original money, stable operation identity and cumulative snapshot, event delta or explicit full reversal (`refund`/`chargeback`); full evidence stays valid. Former default needs `refundEvidencePolicy: "legacy-assume-full"`, also in the reference handler; no native parity implied.

Migration: D11 changes every caller of the reference payment control port (the selected verified ingress, the existing provider webhook handler and the captured reference checkout): apply/post-process redelivery using the first stored receipt instant, not redelivery time, so it cannot shift the cycle again. Replay reads winning receipt evidence and refuses (503) when that instant is unavailable. A legacy pre-fingerprint row takes the later clock once. Retain receipt evidence on upgrade; provider routes are not switched to opt-in ingress.

### Known limitations

- Portable dunning repair has no managed twin: exhaustion still pauses active subscriptions there; retaining active status needs a managed forward.
- D8-1: native advisory v2 promo-code candidates/rejection details unavailable.
- D8-2: native mounted v2 issue/honor/fallback unavailable.
- D8-3: native acquisition-only mounted issuance/honor unavailable.
- D8-4: full native/managed eligibility equivalence unavailable.
- Bundle-1: independent DB human-only actor-kind enforcement absent natively; first in the native-backend parity round.
- Bundle-2: managed-equivalent actor-kind/email history absent natively.
- Bundle-3 closes injected-reader M05 mounted admin/feed readback only. Native new-purchase stock read absent despite P5a installed-store proof; deferred second after bundle-1 (owner 2026-10-21); readiness refuses.
- Bundle-4: incumbent real-PostgreSQL contention only; no exactly-once guarantee.
- Managed schema/pgTAP retain `44.404`; removal needs owner decision/forward; reference composition supplies it to app code.
- A1 offline only; account/hosted-time/owner TEST evidence unclaimed; `communications/klaviyo` verification-pending.
- M05 omitted opt-ins preserve defaults/outputs/read order/schedules/refusals/acceptance-token bytes/SQL.
- Native inventory adjustment unavailable; address writes refuse readiness. Flat-rate save needs selected port/Core readiness/applied-seed observation.
- Native shipping audit unavailable; handler swallows best-effort audit failure.
- Native flat-rate integer bounds (0 through host maximum; reference 100,000 minor units) use request schema, not DB CHECK.
- Managed ATP/forecast/dated-supply/pagination readback unproved/pending M06.
- Managed two-session locks/concurrency/uncovered compensation unproved/pending M06.
- Managed exact-prefix upgrade/ledger unproved/pending M06.
- Managed address idempotency/conflict/readback unproved/pending M06.
- Managed successful flat-rate read/save unproved/pending host authority.
- M06 stock-wait lifecycle/durable timing/staging controls retain C5/C6; busy/try-gate, continuity/flag/TTL transfers are dispositions, not PASS.
- Shipping national-registry fields/locale-specific `canonicalAddressKey` fold await M16 host market pack/key migration; reference shipping copy stays locale-specific until M16.
- Native durable prepared storage, method setup, absence reopen and cumulative refunds unavailable; no production installation parity claimed.
- Typed refusal-envelope forwarding unavailable (`failureReason` only); reusable registration needs host ownership resolution.
- Incomplete chargebacks stay refunds/unapplied: reclassification bypasses evidence validation into dispute apply; limited operator recovery.
- Audit compatibility still detects `chargeId`; refund operation identity/original money supply no typed charge identity.
- M07 follow-up: repair poll can clear host redirect; post-timeout verify never restarts polling; unlocalized poller; fixture builds/never calls handler.
- M07 follow-up: reference status route wrong-rail witness.
- M07 follow-up: explicit reference-route refusal for unsupported method setup.
- M07 follow-up: deployment-neutral disabled-verify reason.
- M07 follow-up: reference card normalizer missing-amount path; package settling evidence already requires positive money.

## [0.20.0]

- Publishable on the npm `latest` dist-tag as `0.20.0`, from tag
  `openlup-platform-v0.20.0`.

- Refresh release size-gate baselines from the published `0.19.0` tarballs; all caps remain unchanged.

- Keep active subscriptions active on portable dunning exhaustion (invariant repair).

Migration: apply the complete portable catalogue through
`20261021120000_dunning_lifecycle_active_repair.sql` at position 71. Previously,
NULL next retry expired the case and paused an active subscription; it now leaves
the case open and repairable, retains the final notice and exhaustion event, and
changes no subscription or cycle dates. Existing rows are not rewritten. Pass
NULL only when `isDunningLadderExhausted` holds; a class-terminated rung-one refusal
still must not be passed as NULL. There is no managed twin yet; the managed
baseline still needs a separate forward.

- Add the readiness-gated native flat-rate binding; the host supplies the named
  role-free lane and fixed-key rate port, as in the reference composition.
- Require the native port and Core readiness for the shipping seed migration.
- Refuse missing-row saves; native audit remains explicitly unsupported and best effort.

Migration:
Apply the complete portable chain through 20261021200000_shipping_flat_rate_seed.
The seed preserves an existing rate and inserts zero only when absent; no ACL or
role changes are made. New code on an unmigrated schema keeps refusing. Older code
reads the seeded zero as it read an absent row. An application rollback does not reverse either forward
(positions 71 and 72), and older runners refuse the extended ledger.
Managed host-save authority remains pending.

- Add the shipping `SHIPPING_MIGRATIONS` export and the optional
  `nativeRateReadiness` / `nativeRateSchema` binding dependencies.

Migration: upgrade the complete `@openlup/*` set from `0.19.0` to `0.20.0`
for exact internal pins. Native rate bindings require the selected port plus
Core readiness and a same-database schema observation of the applied seed.
Install the complete canonical migration catalogue, never sparse package
projections as an installation chain.

### Cumulative M06 status

- M06 remains incomplete: inventory and shipping are development-preview
  surfaces, with managed-host proof classes pending.
- Inventory and shipping contracts, stock/ATP reads, reserve/release/expire
  operations, subscription forecasts, delivery selection, address and flat-rate
  handlers first shipped in `0.18.0`. Opt-in inventory/shipping/composition
  bindings (P5a/P5b) first shipped in `0.19.0`. M06's only new behaviour in
  `0.20.0` is native flat-rate save behind readiness; the portable dunning
  invariant repair is separate from M06. Host-owned policy and unsupported
  operations retain their explicit boundaries.

### Known limitations

- The portable dunning invariant repair has no managed twin in this set. The
  managed baseline pauses active subscriptions on exhaustion; keeping them active
  requires a separate managed forward. Portable proof does not establish managed parity.

- D8-1: native advisory v2 promo-code candidates and rejection details are not supported on the native backend.
- D8-2: native mounted v2 code issue/honor/fallback is not supported on the native backend.
- D8-3: acquisition-only mounted issuance/honor is not supported on the native backend.
- D8-4: full native/managed eligibility equivalence is not supported on the native backend.
- Bundle-1: independent database human-only actor-kind enforcement is not supported on the native backend and is the first item of a future native-backend parity round.
- Bundle-2: managed-equivalent actor-kind/email history is not supported on the native backend.
- Bundle-3 remains closed for M05 mounted admin/feed readback with an injected stock reader, while native new-purchase stock reads remain unsupported despite P5a's installed native inventory-store read proof.
- Bundle-4 establishes only incumbent real-PostgreSQL contention characterization and provides no exactly-once guarantee.
- The managed baseline schema and its pgTAP tests retain the incumbent legacy value `44.404`; removing it needs a forward migration and an owner decision, while reference composition supplies that value to application code.
- A1 evidence is offline only: account verification, hosted-time behaviour and owner TEST certification are not claimed, and the `communications/klaviyo` adapter's capabilities stay verification-pending.
- M05 parity seams are opt-in and omitted bindings preserve incumbent defaults, outputs, read order, scheduling, refusals, acceptance-token bytes and exported SQL.
- Native inventory adjustment remains unsupported; native address writes refuse
  required-capability readiness. Native flat-rate save is supported only behind
  the selected port, Core readiness and applied-seed schema observation.
- Native new-purchase stock read is deferred to the native-backend parity round
  (owner 2026-10-21), second after M05 bundle-1; required readiness still refuses
  honestly.
- Native shipping-rate save has no durable audit: audit is explicitly unsupported,
  and the incumbent handler swallows the best-effort audit failure.
- Native flat-rate value bounds (integer, 0 <= value <= the host request schema's
  maximum) are enforced by that schema, not a database CHECK; the reference
  maximum is 100,000 minor units.
- Managed host ATP/forecast/dated-supply/pagination readback is not proved and
  remains pending in the M06 ledger; no managed-host parity is claimed.
- Managed two-session lock order/concurrency and uncovered compensation paths
  are not proved on a managed host and remain pending; no equivalence is claimed.
- Managed exact-prefix upgrade/ledger is not proved on a managed host and remains
  pending; no managed installation equivalence is claimed.
- Managed address adapter idempotency/conflict/readback is not proved on a managed
  host and remains pending; no fixture-to-host equivalence is claimed.
- Managed successful flat-rate read/save remains pending host authority and is
  not proved on a managed host; no successful managed host-save claim is made.
- M06 adopter stock-wait lifecycle, durable subscription timing and staging
  control observations retain their separate C5/C6 evidence gates. Busy/try-gate
  protocol, durable stock-wait continuity and staging flag/TTL rows transferred
  to C5 adopter evidence are dispositions, not PASS.
- Shipping contracts retain national-registry address fields and
  `canonicalAddressKey` retains a locale-specific character fold. M16 owns their
  move behind a host-supplied market pack with a canonical-key migration plan.
- Reference shipping UI copy remains locale-specific until M16.
## [0.19.0]

- Publishable on the npm `latest` dist-tag as `0.19.0`, from tag
  `openlup-platform-v0.19.0`.

### 0.18.0 → 0.19.0 set scope

- Prepare the complete development-preview minor set at `0.19.0`, including everything on main since `0.18.0`; core and outbox are unchanged republications, and UI stays private `0.0.0`.
- M05 parity adds opt-in shipping-promise consent, post-discount threshold shipping and acquisition orchestration to the experimental pricing, promotions and shipping entries; financial policy and acquisition capability remain host supplied.
- M05 parity adds effective native bundle selection and an authoritative preview hook, optional resolved-target/detail/feed context fields and `selectEffectiveBundleTargetPrice`; effective feeds require unambiguous gross unit anchors and whole-BOM readiness.
- Add `createConcurrentCommercePriceAuthorityPort` with concurrent history scheduling, selected-list identity and base-refusal precedence; browser additions are type-only.
- Catalog/contracts draft canonical JSON detects lone surrogates without regex lookbehind so it loads in Safari before 16.4, with unchanged behavior.
- M06 P5a adds explicit inventory store/provider bindings and structural inventory contribution, keeping reference catalog-stock composition inert and managed authorization intact; native new-purchase stock reads remain unsupported pending an owner decision and native adjustment still refuses.
- M06 P5a retains focused installed-consumer, runtime-role, managed FEFO/adjustment and consume/refund replay evidence with unproved parity gates retained in the M06 ledger.
- M06 P5b adds opt-in shipping selection, address and flat-rate bindings with injected validation and authority; native address writes remain unsupported and refuse required readiness.
- M06 P5b adds the final isolated installed inventory/shipping consumer, preserving incumbent selection errors and flat-rate behavior.
- M06 in progress: inventory and shipping entries are early surfaces; module not complete
- Supporting main changes sort platform registration lists one item per line and use the database clock in the M05 P7 quote witness; neither adds runtime behavior.

Migration: upgrade the complete `@openlup/*` set from `0.18.0` to `0.19.0` for exact internal pins; existing bindings need no change and new module adoption remains explicit and experimental. Hosts selecting shipping promises must forward `shippingTerms` through both acceptance callbacks and use a context schema that preserves the selected terms. Bind `resolveQuoteShippingPromotions` to the promotions factory to select the bounded two-pass threshold path; financial policy and acquisition capability remain host supplied. The additive APIs require a minor set and introduce no activation. For both M05 24b and M06 P5b, the pricing and promotions API reports reorder existing enum/union members because declaration emit order changed (24b follows the catalog-to-pricing import); no member is added, removed or changed and callers need no migration for that reorder. Install the complete canonical migration catalogue, never sparse package projections as an installation chain; this preparation adds no SQL migration.

### Known limitations

- D8-1: native advisory v2 promo-code candidates and rejection details are not supported on the native backend.
- D8-2: native mounted v2 code issue/honor/fallback is not supported on the native backend.
- D8-3: acquisition-only mounted issuance/honor is not supported on the native backend.
- D8-4: full native/managed eligibility equivalence is not supported on the native backend.
- Bundle-1: independent database human-only actor-kind enforcement is not supported on the native backend and is the first item of a future native-backend parity round.
- Bundle-2: managed-equivalent actor-kind/email history is not supported on the native backend.
- Bundle-3 remains closed for M05 mounted admin/feed readback with an injected stock reader, while native new-purchase stock reads remain unsupported despite P5a's installed native inventory-store read proof.
- Bundle-4 establishes only incumbent real-PostgreSQL contention characterization and provides no exactly-once guarantee.
- The managed baseline schema and its pgTAP tests retain the incumbent legacy value `44.404`; removing it needs a forward migration and an owner decision, while reference composition supplies that value to application code.
- A1 evidence is offline only: account verification, hosted-time behaviour and owner TEST certification are not claimed, and the `communications/klaviyo` adapter's capabilities stay verification-pending.
- M05 parity seams are opt-in and omitted bindings preserve incumbent defaults, outputs, read order, scheduling, refusals, acceptance-token bytes and exported SQL.
- Native inventory adjustment remains unsupported; native address writes and flat-rate saves refuse required-capability readiness.
- M06 managed host ATP/forecast/supply/pagination, remaining compensation/concurrency/lock-order, exact-prefix upgrade/ledger, address idempotency/conflict/readback and runtime rate authority remain pending in the M06 ledger.
- M06 adopter stock-wait lifecycle, durable subscription timing and staging control observations retain their separate C5/C6 evidence gates.

### Size note

Only platform `pack.docs.maxPackedBytes` rises from 40,960 to 49,152 B; all other caps and budgets remain unchanged. All three baselines use integrity-verified published `0.18.0` tarballs.

Question (2026-10-21): "The platform package's root docs (README + CHANGELOG) will exceed their 40,960 B gzip cap at the next release. What should we do?"
Owner's answer: "Raise to 49,152 B (Recommended)"
Option description shown to the owner: "Same figure as core. Unblocks the next few releases; the CHANGELOG grows every release, so this cap would otherwise block each one."
Recorded as an owner decision taken through the coordinator's question on 2026-10-21.
## [0.18.0]

- Publishable on the npm `latest` dist-tag as `0.18.0`, from tag
  `openlup-platform-v0.18.0`.

- M06 P4: retain named compatibility shims, restrict inventory smoke evidence to package-owned tests, neutralize synthetic transport fixtures and clarify inventory documentation; no runtime or API change.

### 0.17.0 → 0.18.0 set scope

- Prepare the complete development-preview set at `0.18.0`: core and outbox are
  unchanged republications; platform includes every change on main in this set.
- M05 adds catalog foundation/contracts, draft validation, product/lifecycle DTOs,
  authority/GTIN/quantity helpers, media and source-pack operations,
  fixed-bundle read/admin/feed logic, native envelope/draft stores and an inert
  catalog contribution; pricing adds the neutral quote foundation, authority,
  subscription policy and assignment token, quote/offer projection, opt-in
  acquisition terms and promise consent; promotions includes advisory, preview, acceptance,
  admin/native reads and sweep with explicit host bindings; lifecycle/publication
  contracts alone do not provide a publisher or native lifecycle writes.
- M05 P6: pricing and bundle comments are corrected, VAT arithmetic delegates to the
  existing helper and moved test fixtures are neutral with assertions unchanged;
  no API change.
- Reference-application source: opt-in catalog, product, basket, builder and admin UI consumes explicit
  data/locale/media/lifecycle inputs; basket edits invalidate promise consent and
  minor-money display uses the currency exponent.
- Shipped catalog SQL projects unchanged canonical positions 1/8/16/19/58/59/61,
  promotions projects 47/48 and inventory projects 27/33; native catalog factories
  retain the existing store bodies and references preserve their named exports.
- A1 adds 17 neutral marketing/consent declarations, the three-function `communications/resend`
  entry, the `communications/klaviyo` marketing adapter and lazy opt-in reference bindings with
  invocation-time admission; default routes, schedules and handlers stay empty.
  Existing providers remain assignable; existing neutral entries keep their runtime
  behaviour (the declarations above are additive), and the maintained reference
  adapter and default wiring are unchanged.
  Authenticated raw webhooks and GET-only delivery reconciliation retain host
  ownership of persistence and admission; no SDK or default sender is added.
  `communications/klaviyo` profile projection, negative consent readback,
  account-wide deletion acknowledgement and authoritative consent push stay
  verification-pending until the host supplies owner TEST verification.
  Audience-scoped deletion and deletion status are unsupported; newsletter sync
  refuses. No flow control, historical import, suppression edits or automatic
  mutation retry is added.
- Consent push grants stay audience-scoped; only withdrawals may be account-wide.
  The capability declares `grantEffect`; accepted/acknowledged results require
  `reconcileRequired`. Conformance keeps grants unsettled until settlement and
  fresh readback. Withdrawals bypass grant-caused fences/quarantine but retain
  same-key withdrawal fences and account cooling. No push factory, activation,
  callback, retry or subpath is added.
- M06 in progress: inventory and shipping entries are early surfaces; module not complete
- The merged M06 surfaces include inventory contracts/admin/native reads, injected
  new-purchase availability, reservation policy/maintenance and dated forecast
  calculation with required provider injection, plus shipping selection, address
  and rate handlers with required host validation.
- @openlup/platform size growth: added M05 catalog, pricing and promotions implementations, native stores and SQL projections, A1 communications adapters and consent contracts, and the merged early M06 inventory/shipping surfaces with their declarations and documentation.

Migration: upgrade the entire `@openlup/*` set from `0.17.0` to `0.18.0` for exact
core peer pins; new module adoption remains explicit and experimental.
Catalog and promotions server entries are adapters: their declarations require
selected optional `pg` peers, while runtime imports and injected executors work
without them and their contracts entries remain non-adapters. Supply host schemas, authorization,
responders and policies through the documented bindings. Acquisition requires
an explicit `AcquisitionFinancialPolicy` with no default; absence refuses with
`acquisition_terms_policy_unconfigured`, and reference activation remains off.
Bind resolved terms from the final optional issue/honor callback argument for
acquisition-aware acceptance; existing callbacks remain assignable. Stop
assigning `NegativeFeedback.kind` or `.outcome`, now readonly. Reference-application
source threshold classifiers require the host's explicit threshold. Generated enum declaration
ordering changes preserve member values and runtime behavior. Catalog adds
`createPostgresBundleCatalogStore`, `createPostgresCatalogDraftStore` and
`createPostgresCatalogSkuEnvelopeReadPort`, plus `BUNDLE_MIGRATIONS` (16/19) and
`CATALOG_MIGRATIONS` (1/8/58/59/61); composition adds
`createCatalogContribution` and `CatalogContributionInput`, with no public export
removed or renamed. Existing named reference imports remain compatibility paths.
The native writer, pooled transaction binding and transport remain reference-owned;
browser schemas stay local. Core remains the promotions evaluator; no claim writer
is added, and claim writing and mounted acceptance retain their owners. Reference
shipping selection, pickup and stock UI mechanics and browser validation stay local.
Install the complete canonical migration manifest, never sparse package SQL
projections as an installation chain; this preparation adds no new SQL migration.
A1 hosts retain credentials, identity/authority, atomic storage, environment,
egress and schedule ownership; acknowledged/accepted does not establish remote
effect and local consent remains authoritative.

### Known limitations

- D8-1: native advisory v2 promo-code candidates and rejection details are not supported on the native backend.
- D8-2: native mounted v2 code issue/honor/fallback is not supported on the native backend.
- D8-3: acquisition-only mounted issuance/honor is not supported on the native backend.
- D8-4: full native/managed eligibility equivalence is not supported on the native backend.
- Bundle-1: independent database human-only actor-kind enforcement is not supported on the native backend and is the first item of a future native-backend parity round.
- Bundle-2: managed-equivalent actor-kind/email history is not supported on the native backend.
- Bundle-3 is closed for M05 mounted admin/feed readback through the merged availability builder with an injected stock reader; the real native stock read remains M06 P5a work.
- Bundle-4 establishes only incumbent real-PostgreSQL contention characterization and provides no exactly-once guarantee.
- The managed baseline schema and its pgTAP tests retain the incumbent legacy value `44.404`; removing it needs a forward migration and an owner decision, while reference composition supplies that value to application code.
- A1 evidence is offline only: account verification, hosted-time behaviour and owner TEST certification are not claimed, and the `communications/klaviyo` adapter's capabilities stay verification-pending.

## [0.17.0]

- Publishable on the npm `latest` dist-tag as `0.17.0`, from tag
  `openlup-platform-v0.17.0`.

- Add experimental `./communications` and browser-safe
  `./communications/contracts`, plus generic capped raw-body, hex-HMAC and
  constant-time comparison helpers in the existing `./http` entry. Compose neutral
  transport/results/capture, rendering/content, independent Auth verification,
  receipt/observation, polling/reconciliation, consent and membership sync engines.
  Provider clients, protocol/key mapping, copy and activation remain host-owned.
- Require explicit egress admission for supported injected network senders.
  Guarded transports validate fresh host decisions, redirect sink sends and
  suppress drops before network entry; provider names grant no admission.
  Capture remains local acceptance. Preserve the maintained reference transport
  through its trusted composition bridge and keep Auth/provider verification separate.
- Add Polish/English invoice, role, opt-out and inquiry default-content factories
  with whole-copy injection. Preserve implicit Polish invoice and existing role
  expectations; EN invoice is construction-time opt-in. Reference opt-out page
  copy, EN legacy/error text, document language and escaping change deliberately.
  Pure inquiry rendering activates no sender. See the
  [B1/B2 expectation inventory](../../docs/platform/plans/oss-m04-communications-triggers.md#b1-egress-boundary).
- Add an opt-in immutable composition-time purpose registry with mandatory
  classification and finite legacy defaults. Registration grants no consent,
  provider activation or managed schema permission; custom-purpose persistence
  stays with the host. Add neutral newsletter processing and marketing ports
  without a runner or a new public purpose.
- Add four bounded native store groups: delivery observation/readback, existing-rail
  membership sync, operator notification recipients and durable consent decisions.
  Append CREATE-only direct catalogue position 70,
  `20261019200000_communications_native_operations.sql`, and its exact sparse
  projection. Standard factory lanes refuse unsafe effective privileges.
  Sync uses `public.outbox_events`; the sidecar is not another executor.
- Compose selected native readback and atomic signed-token preferences with Core
  readiness, explicit provider/binding identities and host-supplied clocks and
  schedules. Add distinct opt-in operator evidence and installed substitute-provider
  proof. Captured, network-accepted and membership-synced are not delivered.
  Native consent excludes managed 16-hour / 2-day / 4-week caps and legacy
  contact-touching, and is not a send-time fence. No default cadence, deployment
  activation, full native general sender or UI package capability is added.
  [T07 destinations](../../docs/platform/plans/oss-m04-communications-triggers.md#t07-destination-matrix)
  remain explicitly open with their owning modules.
- @openlup/platform size growth: added the reviewed neutral communications runtime and browser content contracts, bounded native stores and SQL projection, and their API/adoption documentation.

Migration: `0.16.0` did not export communications. Upgrade the complete package
set to `0.17.0` for the exact core peers, then explicitly select and bind the new
experimental capability. Existing non-communications entries retain their contracts.
The host retains renderer/copy, environment, origin, egress, provider protocol,
credentials and schedule ownership. The generic HTTP helpers do not replace the
independent Auth Standard Webhooks or provider-specific verification protocols.

Install the complete selected direct canonical catalogue through position 70
before selecting native stores. `COMMUNICATIONS_MIGRATIONS` projects positions
2, 9, 20 and 70; never reapply these sparse files over an existing canonical
history or treat them as a standalone chain. Preserve managed/private lineage
and custom-purpose persistence: registering a purpose does not expand managed
CHECKs. Thread the same registered purpose union and registry through selected
policy, token, newsletter and store bindings; omitted arguments retain finite
legacy defaults and existing signing bytes.

`registerNativeSyncWorkInTransaction` is a trusted host transaction seam. Its
caller-owned executor must already hold the lane's safe effective privileges;
this function does not check those privileges. The caller owns the transaction
and must commit or roll back permission, sidecar and existing-rail effects
atomically. Use a safely admitted lane; the helper grants no provider or claim
authority. Standard native sync factory transactions check
`public.communication_native_sync_state`, `public.outbox_events` and
`public.communication_recipient_consents`.

Custom native stores must provide binding-scoped `findByMessageId`, bounded
`listEvidence` (1–100) and atomic `registerPreference` as declared by the new
surface. Supply explicit provider/binding identities and full catalogue admission.
Hosts preserving older opt-out page bytes retain their own presentation binding;
token purposes, verification and existing HTTP status/header semantics remain.
See the [package composition guidance](../../docs/platform/PLATFORM_PACKAGE_REFERENCE.md#communications-import).

Growth reading: +61.4% against the retained initial `0.16.0` baseline (256,973
packed bytes), measured before S1 notes at 414,808 bytes; final S1 measurements
are recorded in the programme evidence. No cap is changed. Baseline evidence
(2026-10-20): the published `0.16.0` tarball is 257,434 packed bytes, SHA256
`030756175d61279aab0ae7b26b27783e08467ec93673f5623d19d0b7fc436463`.
S1 option B retains the initial release-gates baseline rather than replacing it
with this observed registry identity.

## [0.16.0]

- Publishable on the npm `latest` dist-tag as `0.16.0`, from tag
  `openlup-platform-v0.16.0`.

- Add the experimental identity capability at `./identity` and browser-safe
  `./identity/contracts`: role-based authorization, actor-scoped profiles,
  bounded normalized contact matching, unconfirmed soft accounts with explicit
  email-trust policies, and configured-origin magic-link redirect resolution.
- Add operator invitations with transactional pending acceptance, expiry,
  cancellation and revoked re-invitation for direct stores, and immediate active
  membership with repeat/concurrent recovery for managed stores. Direct operator
  login uses single-use email challenges, operator-audience sessions, live
  membership authorization, explicit first-administrator bootstrap and bounded
  challenge pruning. An opt-in OIDC access-token verifier provides pinned issuer
  discovery, bounded rotating JWKS, strict claim validation and deterministic
  issuer/subject principals for direct composition.
- Add versioned personal-data contributors, identity export and transactional
  direct erasure with contributor vetoes, challenge/invitation cleanup,
  pseudonymization, guarded operator revocation and idempotent receipts. Managed
  export reports incomplete coverage; managed erasure refuses with
  `MANAGED_PRIVACY_ERASURE_UNAVAILABLE` without mutation. Issued tokens may remain
  valid until expiry.
- Add seven byte-identical identity SQL projections and host-selected module
  schema readiness. The projections retain canonical migration identities and
  positions; they are not a standalone installation chain.

Migration: identity adoption is opt-in; upgrade the complete package set together
for the exact `@openlup/core` `0.16.0` peer pin. Supply the selected bundle's schema
inventory, clients and delivery bindings, an explicit email-trust policy, exact
redirect origins, a distinct operator audience and a deployment policy for
admin, operator and privacy routes. Managed soft-account provisioning requires
an email-trust envelope with automatic confirmation disabled and all enabled
non-email providers declared email-verifying. Install the complete direct
catalogue through `20261018190000_identity_privacy_erasures` before enabling
identity; never reapply projections to an existing canonical history. Managed
adopters need their committed chain's
`20261018160000_identity_service_role_capabilities.sql` forward for contact linking
and operator membership capabilities, and must supply their own erasure path.

## [0.15.0]

- Publishable on the npm `latest` dist-tag as `0.15.0`, from tag
  `openlup-platform-v0.15.0`.

- First publication of `@openlup/platform`, the server substrate for an OpenLup application, with one module subpath each for `http`, `bff`, `scheduler`, `blob`, `data`, `migrations`, `job-ledger`, `kernel` and `composition`.
- Transport-neutral scheduled jobs: a `run(context)` contract, an empty job registry, a lease-aware runner and an authenticated HTTP cron entry, with a constant-time cron secret comparison.
- Per-capability bundle readiness that refuses an unknown bundle and reports every missing scheduler, lock and blob setting together.
- Blob capability selection with filesystem, Vercel Blob, Supabase Storage and S3 bindings; `pg`, `@types/pg` and `@aws-sdk/client-s3` are optional peers, and an adapter refuses a missing peer with `OPENLUP_E_PEER_MISSING`.
