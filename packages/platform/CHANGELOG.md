# Changelog

Notable changes to this public-source workspace package are recorded here.
“Unreleased” means no npm version carries the change yet; immutable OpenLup
source previews may already ship some changes, and their release notes say
which. Stable APIs follow SemVer from 1.0.0; experimental symbols and test-support
subpaths retain their declared limits. This file keeps the current release and the two previous ones;
earlier releases are recorded verbatim in `packages/platform/CHANGELOG-HISTORY.md`
in the source repository.

## [Unreleased]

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
