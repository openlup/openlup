# Changelog

Notable changes to this public-source workspace package are recorded here.
“Unreleased” means no npm version carries the change yet; immutable OpenLup
source previews may already ship some changes, and their release notes say
which. Stable APIs follow SemVer from 1.0.0; experimental symbols and test-support
subpaths retain their declared limits. This file keeps the current release and the two previous ones;
earlier releases are recorded verbatim in `packages/platform/CHANGELOG-HISTORY.md`
in the source repository.

## [Unreleased]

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
