# Changelog

Notable changes to this public-source workspace package are recorded here.
“Unreleased” means no npm version carries the change yet; immutable OpenLup
source previews may already ship some changes, and their release notes say
which. Stable APIs follow SemVer from 1.0.0; experimental symbols and test-support
subpaths retain their declared limits. This file keeps the current release and the two previous ones;
earlier releases are recorded verbatim in `packages/platform/CHANGELOG-HISTORY.md`
in the source repository.

## [Unreleased]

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
