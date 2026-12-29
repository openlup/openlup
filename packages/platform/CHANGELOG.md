# Changelog

Notable changes to this public-source workspace package are recorded here.
“Unreleased” means no npm version carries the change yet; immutable OpenLup
source previews may already ship some changes, and their release notes say
which. Stable APIs follow SemVer from 1.0.0; experimental symbols and test-support
subpaths retain their declared limits. This file keeps the current release and the two previous ones;
earlier releases are recorded verbatim in `packages/platform/CHANGELOG-HISTORY.md`
in the source repository.

## [Unreleased]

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
