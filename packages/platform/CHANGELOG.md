# Changelog

Notable changes to this public-source workspace package are recorded here.
“Unreleased” means no npm version carries the change yet; immutable OpenLup
source previews may already ship some changes, and their release notes say
which. Stable APIs follow SemVer from 1.0.0; experimental symbols and test-support
subpaths retain their declared limits. This file keeps the current release and the two previous ones;
earlier releases are recorded verbatim in `packages/platform/CHANGELOG-HISTORY.md`
in the source repository.

## [Unreleased]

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
