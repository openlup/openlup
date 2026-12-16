# Changelog

Notable changes to this public-source workspace package are recorded here.
“Unreleased” means no npm version carries the change yet; immutable OpenLup
source previews may already ship some changes, and their release notes say
which. Stable APIs follow SemVer from 1.0.0; experimental symbols and test-support
subpaths retain their declared limits. This file keeps the current release and the two previous ones;
earlier releases are recorded verbatim in `packages/platform/CHANGELOG-HISTORY.md`
in the source repository.

## [Unreleased]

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
