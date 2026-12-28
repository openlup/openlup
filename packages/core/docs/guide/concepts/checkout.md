# Checkout

Requires starter 1.6.0 or later; check `.starter-origin.json`.

The checkout options preview, native quote diagnostic callback and
`activation-gaps` command require starter 1.15.0 or later.

The examples for checkout verification and per-line selection require a
starter that includes these opt-in features. Check the installed starter's
`./lifecycle verify --help` and offer configuration before using them.

Turn a buyer's selected items and contact details into an
accepted quote, an order and payment interaction. Keep the checkout journey
distinct from an individual payment attempt.

## Journey and admission

The configurator intent carries selected variants, quantities, purchase mode,
cadence, promotion codes, contact, address and an `idempotencyKey`. The checkout
handler admits a request before persisting its identity or creating an order.
Admission validates the request, applies delivery and offer prerequisites,
checks rate limits and optionally consults a risk blocklist. Initial
subscription checkout requires explicit enablement and otherwise refuses with
`subscription_checkout_contract_disabled`. Unavailable rate-limit or risk
checks stop admission with `rate_limit_unavailable` or `risk_check_unavailable`.

The host supplies schemas, policies, ports and response handling; route mounting
remains application-owned. Consult
[configuration](../reference/configuration.md), [exports](../reference/exports.md)
and [maturity](../reference/maturity.md) for the selectable boundaries.

## Check a selection before building a view

In an extracted starter, create `checkout.json` in the application root.
For the managed supplements example, start with one subscription line.

```json
{
  "configuration": "supplements",
  "client": "managed",
  "lines": [{ "sku": "ASTER-DAWN-60", "quantity": 1, "mode": "subscription" }],
  "cadenceDays": 28
}
```

```sh
./lifecycle verify --checkout checkout.json --json > checkout-report.json
./node_modules/.bin/openlup-context mcp --checkout-report checkout-report.json
```

Inspect the [checkout goal](../reference/storefront-capabilities.md#verify-a-checkout-goal)
even when the command reports incomplete inventory. The default starter reports
that gap and leaves host bindings unconfirmed. An application can additionally
export `createCheckoutVerificationInput(goal)` alongside `createVerificationInput()`
to supply observations for the selected profile, the client serving checkout
and the result of its own offer validation. Keep both functions read-only.
Use `owned` when your application serves its own checkout. For a one-time order,
set every mode to `one_time` and omit `cadenceDays`.

The optional `read_checkout_verification` MCP tool returns the saved requirements,
proof scope, limitations, findings and next actions. The recheck command uses
the application and selection paths from the original invocation. It reads a single application-relative report of up
to 200,000 bytes at startup. Rerun verification and restart the tool after
changing the application. Keep local reports out of source control.

To exercise the subscription controls on a disposable starter database,
run `./lifecycle proof postgres --checkout`. A filtered scenario helps diagnose
one failure. Check all required tiers and the matching build before publishing.

### Check a recurring box with one extra

Use a starter and platform version that accept bundle lines in
`checkoutGoalSchema`. In a store with the US net offer and the PICK card,
save this example as `checkout.json`. Replace the configuration and client
with the ones your installed store actually serves.

```json
{
  "schemaVersion": 2,
  "configuration": "us-owned",
  "client": "managed",
  "cadenceDays": 28,
  "lines": [
    {
      "lineKey": "box", "quantity": 1, "mode": "subscription",
      "bundle": { "code": "PICK", "choices": [
        { "sku": "ASTER-DAWN-60", "quantity": 2 },
        { "sku": "ASTER-DUSK-30", "quantity": 4 }
      ] }
    },
    { "lineKey": "sample", "sku": "ASTER-DUSK-30", "quantity": 1, "mode": "one_time" }
  ],
  "capabilities": ["mixed_extra"],
  "expectedTotal": { "amountMinor": 6434, "currency": "USD" }
}
```

Run `./lifecycle verify --checkout checkout.json --json`. Read
`storefront.checkoutGoal.findings` first. Each refusal gives a file, a fix
and a recheck. For a selection refusal, check the v2 switch and the box
choices in `owned/store.config.ts`. Preserve the source keys and order.
For a client mismatch, check `owned/storefront-proof.json` and rebuild
the client serving checkout.

The example deliberately reports missing evidence even when the host accepts
the box. The optional `mixed_extra` entry asks about discount evidence.
Its support stays `unknown` because the installed proof has no such capability. The standard browser proof observes SKU lines. It cannot certify
component allocations, the automatic discount on the loose unit or a
partition of recurring lines into `groups`. Check those in the installed
host. To describe multiple schedules, supply `groups` alongside `lines`.
Each group lists `cadenceDays` and `lineKeys`. Assign each recurring key
once in increasing cadence order, starting at the goal cadence.

For a v2 subscription with SKU lines, the optional `expectedTotal` checks
the paid order in minor units and its currency. It never sets a price.
Use an independently agreed amount. A missing payment leaves the goal
unproven. The example amount assumes the controlled tax and shipping
settings of the US box exercise. A saved MCP report describes the past
run, even if `ok` was true. Its `currentReadiness` is `unverified`.
Use the recorded `recheck` on the intended build and refresh the report.

### Turn off the starter acquisition offer

For a new demonstration store, set `acquisition.enabled` to `false` for the
configuration in `owned/quote.config.ts` before installation. This leaves
the campaign absent for both cart formats and both tax bases. Test a new
customer. A returning subscriber can have different eligibility.

On an existing database, a paused campaign still counts as configured.
An earlier starter may also have installed the disabled example as a paused
row. The rows can look identical. Check the store's installation history
and consult the campaign owner before retiring one. The starter refuses an
unresolved conflict at installation (`starter_promotion_seed_conflict`)
and on a new subscription quote (`acquisition_terms_not_effective`).

In a starter that supports `acquisition.retiredVersion`, the store operator
can inspect the current row on the store's PostgreSQL database. Replace
`coffee` with the configuration ID.

```sql
SELECT d.promotion_id, d.active, d.definition->>'status' AS status,
       d.definition_fingerprint, d.revision,
       encode(sha256(convert_to(jsonb_build_array(current_database(),
         d.promotion_id,d.definition_fingerprint,extract(epoch from d.created_at),
         d.revision,d.xmin::text)::text,'UTF8')),'hex') AS row_version
FROM public.commerce_promotion_definitions d
WHERE d.promotion_id = 'demo-acquisition:coffee';
```

If there is no row, leave `retiredVersion` unset. If the operator confirms
retirement of this exact inactive, paused example for future purchases,
keep `enabled: false`, record that decision in the application's change
history and set `retiredVersion` to the observed `row_version` string.
Coordinate the change with campaign writers while installing. An active
campaign, a changed definition or a second regional acquisition campaign
requires separate resolution. Never delete the row to clear a conflict.

This acknowledgement is local to the row version. A write, including
reactivation followed by another pause, invalidates it. Recheck after
database transfer or restore. To revoke the decision, remove
`retiredVersion` and review the campaign before accepting new orders.
Rerun the installation, check the fresh checkout with its current renewal
disclosure, then verify the first renewal. Existing accepted terms and
claim history stay intact.

### Publish campaigns during subscription checkout

Apply the native database migrations through
`20261207140022_promotion_scope_lock.sql` before updating the checkout server.
The acquisition adapter locks the definitions it needs and then takes a
shared lock on the promotion definitions table before checking the selection
again. This also protects a region with no matching campaign. A new
definition or region change must wait until the draft commits or rolls back.
Moving the designated campaign to another region does not establish its
absence.

A definition writer already in progress can cause a new subscription draft
to fail with `acquisition_terms_changed`, even for edits in another region.
Keep publication transactions short. Refresh the quote after the writer
finishes and ask the customer to confirm changed terms. Never retry by
dropping the discount. Replaying a saved receipt keeps its original terms.
One-time purchases retain their existing checks.

### Try two purchase modes in one sandbox order

Use a fresh extracted starter and a disposable database. For the supplements
exercise, edit the following application settings **before** the first seed.

| File in `owned/` | Local exercise |
| --- | --- |
| `store.config.ts` | In the supplements offer, set `purchaseSelectionVersion: 2` and `freeShippingFromMinor: 6000`. |
| `quote.config.ts` | Set the supplements acquisition campaign's `enabled` to `false`. A paused definition in an existing database still counts as a configured campaign. |
| `renewal.config.ts` | Enable the local renewal worker and set `sandbox.initial` to `'succeeded'` in the demo renewal configuration. |

Use this goal in `checkout.json`. Set `client` to `owned` if you scaffolded and
built the React client. The goal names the expected purchase. It cannot turn
on the feature or change host bindings.

```json
{
  "schemaVersion": 2,
  "configuration": "supplements",
  "client": "managed",
  "lines": [
    { "lineKey": "a", "sku": "ASTER-DAWN-60", "quantity": 1, "mode": "subscription" },
    { "lineKey": "b", "sku": "ASTER-DAWN-60", "quantity": 1, "mode": "one_time" },
    { "lineKey": "c", "sku": "ASTER-NOON-60", "quantity": 1, "mode": "one_time" }
  ],
  "cadenceDays": 28
}
```

Run both proof tiers on the same build. Then repeat the verification commands
above. The PostgreSQL command creates a disposable local database and needs
the starter's browser and database prerequisites.

```sh
npm run build
./lifecycle proof fixture
./lifecycle proof postgres --checkout
```

By default the mixed proof selects one unit
of the first product in each mode and one unit of the second product for today.
For another catalogue supply your cart URL in
`routes.selectionEntry.per_line` in the storefront proof file. Keep its keys,
line order and cadence identical to the goal. The proof compares the accepted
terms with two actual sandbox renewals. For the demo the first purchase is
121.00 XTS. Each renewal includes one Dawn and delivery for 43.40 XTS in all.
A missing binding or stale proof can still block publication.

For this exact demo, run `./lifecycle browser --project=supplements --grep 'mixed checkout'`
to check the order, two renewals, event amounts and local receipts.
For the scaffolded client set `OPENLUP_TEST_SCAFFOLD_BROWSER=1` for this
command. The browser runs the test for the client that serves checkout
and skips the other client.

For an actual quote pass the same keyed lines, configuration and version in
`cart`. Replace the goal's `cadenceDays` with
`subscription: { offerVersion: 'classic', cadenceDays: 28 }` and omit `client`.
Omit `subscription` for one-time items alone. Typed starter callers can use
`purchaseSelectionInputs.offer` and `purchaseSelectionInputs.checkout` in
`shared/operation-types.ts` to validate these inputs. Preserve the accepted line keys
and send the host's current `quoteAcceptance`, total and renewal disclosure on
submit. Requote and collect consent again after an edit, even if the total
stays the same. Never derive the next shipment by matching SKU alone.

### Preview order options before building the storefront

From the starter host, call
`await previewCheckoutOptions(config, cart, Date.now())` from
`host/fixture-quote.ts` with the proposed profile and cart. Check the
country, tax basis, acquisition policy and selection version. The report
uses fixture prices, tax and stock. It cannot reserve inventory, predict a
live tax amount or authorize payment. Follow up with the installed checkout
goal and host proof for this client and configuration. General mixed-mode
support remains unavailable outside the verified local v2 profile.

A refusal code describes the requested cart. A separate two-order option
can still appear for plain items on a single schedule. Show each shipping
charge, total and recurring disclosure. Ask the owner before changing the
store to a two-order flow. Obtain fresh buyer consent against actual host
quotes. Box choices and independent schedules cannot be split this way.

### Diagnose a native quote refusal

Pass an `onQuoteDiagnostic` callback in the options of
`composeNativeBindings`. Bind the sink to the authorized operator context
for that store. The callback receives the stage, reason, action and an
opaque reference. For an exclusive tax refusal the reference identifies
the evaluation. Otherwise it identifies this event. A pending claim needs
the original outcome. After a price change, obtain a fresh quote and
renew consent. For a checkout failure, reconcile the original order before
any retry. Sink failures do not change buyer responses. Store these events
outside browser logs and keep each store's records separate.

### Check a mixed US cart offline

Use a fresh starter candidate with the packaged PostgreSQL migrations
and Chromium installed. Run the offline exercise from the application root.

```sh
./lifecycle browser browser/us-renewal-full-loop.spec.ts --project=supplements --grep 'US mixed order'
```

Use one subscription interval, plain SKU lines and an explicit per-line
selection. Keep the original cart for a single mode. The controlled
adapter accepts USD net prices with a separate
destination tax calculation. Review the current charge and later pre-tax
totals with the customer. Each renewal uses the agreed net prices and
shipping rule, then calculates destination tax again. A refusal with
`purchase_mode_unavailable` means you should check the store profile,
migration and original payment channel before retrying.

### Try a mixed order with the reference test card adapter

Apply `20261207140027_checkout_payment_scope.sql` and update the native host
and renewal worker together. Use one `createStripePaymentAdapter` in test mode.
Match its own account reference to the store's payment account and USD
limits. The accepted quote binds the installation, provider, channel, card,
account, mode and currency. Keep that configuration available after turning
off new purchases. Older sandbox and offline receipts keep their own channels.

Resume an interrupted card confirmation with the original checkout key.
If the provider result is unknown, reconcile the prepared attempt. An empty
lookup cannot authorize another charge. A declined renewal needs merchant
review. The automatic retry driver skips these net-price agreements by default.

The experimental server hooks for a US test renewal are not a store switch.
Keep them unset unless the host verifies the merchant policy, closed previous
attempts, current mandate and unchanged tax evidence for the same sale.
Use one native job with an explicit `freshOperationIds` set and a `saleRetry`
policy digest. Its execution callback passes the database deadline unchanged
to the existing payment rail through `saleRetryLease`. Check withdrawal in
that callback, bind the deadline to the intent and generation for this call
only and discard it on return or error. Never reuse it after restart. A
prepared attempt permits readback only. A missing database gate, stale lease
or uncertain result requires reconciliation. Never send directly from a hook.

Escalate refunds of renewals for manual reconciliation. For the initial
order refunded by the provider, reconcile the verified event with the exact paid
units and any refunded shipping. The host needs a matching tax adapter with
line reversal and recovery support. Reuse the same refund key after an
interruption. Missing evidence or a dispute requires investigation. Keep the
remaining balance unknown until the evidence is complete.

The installed exercise uses scripted responses. A browser payment, renewal
and refund on a provider test account require separate qualification. Keep
live sales and automatic provider refund requests disabled.

### Add a box to the US test order

Use the [net bundle setup](../how-to/build/bundles.md#sell-a-virtual-bundle)
and keep one renewal interval. The automatic fixed promotion with
`applies_to_payload: { cart_mode: "mixed_extra", sku }` targets one loose unit.
The offer must be exclusive, have no code or other eligibility conditions
and leave a positive price. The host checks the same campaign again when
saving the order. Requote if it changed. A discount that costs more in extra
shipping loses. A tie keeps the discount. Neither the sample nor its saving
renews.

### Limits of the mixed checkout exercise

The sandbox exercise covers a single plan, one address, one currency, tax-inclusive
catalogue prices and sandbox payments. For fixed or configurable boxes
and component refunds, follow [Sell a virtual bundle](../how-to/build/bundles.md#sell-a-virtual-bundle).
The checkout goal checks bundle admission. Test a bundle
through the installed host, including its physical allocations and replay.
Mixed introductory discounts, tax-exclusive mixed orders and live payment
adapters remain outside this exercise. Use the original cart for single-mode
stores. Remove `purchaseSelectionVersion` to stop new v2 purchases. Keep the
migration, accepted orders, payment recovery and renewal worker in place.
An accepted sandbox order stays on that payment channel. If you switch
providers, you can still read a completed order. To resume an unpaid v2
order that is still payable, restore the original sandbox and retry with the
same request and key. After technical expiry a v2 order cannot be recreated
from a recovery link. Start a new checkout with a fresh review after
confirming that the original payment did not settle.
The host refuses a new payment on a different channel with
`purchase_mode_unavailable`.

An older owned client needs a manual merge of the updated templates before
it can present a v2 review.

### Separate renewal intervals

In a native PostgreSQL store, set `offer.purchaseSelectionVersion` to `2`,
`offer.independentRenewals` to `true` and `quote.acquisition.enabled` to
`false`. Offer both intervals in your catalogue and plan. In the sandbox
you can include one-time extras. For the [US test card adapter](#try-a-mixed-order-with-the-reference-test-card-adapter),
apply `20261207140029_checkout_group_obligations.sql` before updating
the host and renewal worker together. Use only recurring lines, without
discounts or trials. Keep all components of a box on one schedule.

Show every group in `renewalSchedule.groups` before confirmation.
Each must meet its plan minimum. A 28-day and a 56-day product share one
initial charge and delivery. The first renews alone on day 28. On day 56
both renew separately, each with its own shipping and delivery address.
US renewal previews exclude tax. The worker calculates tax when due.
A late delivery can postpone a renewal.

The test card is shared. Changing the account default leaves both
subscriptions on their accepted card. Revoking that card blocks both.
Retry interrupted activation against the original paid order.
Check each subscription and its charges separately. The installed
single-schedule verification cannot prove the grouped outcome.
Set `offer.independentRenewals` to `false` to stop new grouped purchases.
Keep the original payment account, workers and receipts for existing orders.

### Cross-device saved selections

By default, a buyer's cart stays in browser storage. To let signed-in customers
save and load selections across devices in a native starter, provision a
dedicated account-cart table outside the platform database, bind `savedCartPool`
in the host and set `offer.savedCartDays` (`1` to `365`; `0` disables access).
The `account.cart` operation stores one selection per store configuration and
customer with optimistic revision checks (`starter_cart_conflict` on concurrent
changes) and 24-hour-day expiry. Loading an account cart keeps the guest cart
separate underneath until saved, and an interrupted payment still resumes from
its original order.

## Repair a paid sandbox subscription

If the starter reports `activationPending: true` on a paid order, keep
showing that order. Reading its status does not retry activation. After an
interruption, the operator can finish it in the local Compose project.

An operator with local runtime database access can find pending orders without
a subscription ID. Run `./lifecycle activation-gaps --configuration "$CONFIGURATION"`
inside the application container. This read lists up to 100 of the oldest paid
starter orders for that configuration, with the order reference, age in seconds
(null if settlement time is unavailable), operation and next action.
When `truncated` is true, pass the returned `nextCursor` as `--cursor` to
the same command with the same configuration. Each page reads current state
and requires runtime access. Start a new scan from the beginning to pick up
earlier entries that changed during a scan.

An `activation` gap has a provisional activation. A `renewal_attachment` gap
lacks renewal terms after activation. A `purchase_group` gap has terms but
an unresolved group. Check `groups` on any row for affected intervals and
their `pending` or `refund_required` status. For `escalate`, contact the
provider or grouped purchase owner. Never request a second payment.

For `repair-activation`, set `ORDER_UUID` to the original `orderRef` and
`CONFIGURATION` to the store configuration used for that purchase. Run

```sh
PROJECT=$( (cd .context && cat compose-project) 2>/dev/null) && [ -n "$PROJECT" ] ||
  { printf '%s\n' 'Run ./lifecycle up first.' >&2; exit 1; }
docker compose --project-name "$PROJECT" exec -T application \
  ./lifecycle repair-activation "$ORDER_UUID" --configuration "$CONFIGURATION"
```

The command uses the original capture, accepted quote and consent. It can
complete an accepted purchase after you disable new v2 purchases. It never
requests another payment.

The US mixed checkout also supports repair for offline and provider test cards.
Repair requires the active card saved by a verified capture on the original
attempt. If the capture arrived without a reusable card, wait for the signed
event that supplies it before running repair. Keep the original order and key.

For a scoped provider test card, reconciliation can settle the order before
the signed event arrives. The read alone cannot attach a card. A later
verified success for the same payment attempt can finish activation with the
original terms and one matching active card. If the order stays pending,
check the account, amount, currency and card receipt before retrying repair.
Do not start a second checkout.

- For `renewalAttachment: "complete"`, read the original order again.
  The pending flag should be absent.
- For `pending`, resolve the interruption and run the same command again.
  You can also repeat the command after a lost response.
- If the repair starts the subscription and its first renewal date has passed or
  is less than an hour ahead, the first renewal counts from the day of the repair. The buyer is not charged at once.
  Known limit: if the database hangs for about an hour while it commits the start, the date can pass in that time and
  the next renewal run can charge at once. A check just before the charge will close this in a following change.
- For `starter_activation_repair_refused`, check the original configuration,
  order and payment evidence. Only initial subscriptions paid through the
  sandbox or the controlled offline card test are eligible. Use the provider's
  reconciliation path for other payments.

## Purchase admission and replay

The native starter can complete an eligible one-time purchase of a
[published SKU](../reference/limits.md#published-starter-catalogue-limits).
The server checks the current offer and reviewed total for each fresh order.
`catalog_admission_quote_authority_required` means the requested operation
lacks purchase authority. Exact authorized replay uses the original key and
stored receipt and can continue during a catalogue withdrawal or quote outage.
[Recreating an expired checkout](../how-to/build/checkout-recovery.md)
requires a separate decision.

For tokenless legacy checkout, equal payable does not establish equal owner
evidence. The private record reports a comparison only when the owner can
authenticate both sets of references. Otherwise the comparison is unavailable
and legacy checkout can continue.

## Accepted money and persisted order

The quote guard recomputes the authoritative quote and checks supplied
expectations and required promotion acceptance. A changed total or invalid
required acceptance returns `price_changed` before order orchestration.
See [catalogue and prices](catalogue-and-prices.md) and
[Read prices for a quote](../how-to/build/quote-prices.md) for price selection.

The orchestrator passes the accepted quote snapshot to the order writer. The
runtime finalizes the order, reserves inventory and opens a payment intent
before execution. These separate port calls do not form an atomic transaction
around a payment provider.

## Attempts and payment hand-off

The journey key links the order, inventory and payment work, while the runtime
can derive a fresh execution identity from the payment-attempt sequence.
See [idempotency](idempotency.md) for replay boundaries.

A redirect or client confirmation continues payment interaction; it is not
evidence of settlement. An unresolved dispatch must remain unresolved until
payment evidence permits another action. [Payments](payments.md) owns intent
and attempt states, verified results, transient secrets and late success.

## Expiry and recovery

### Inventory reservation lifetime

In 1.2.0, `reservationPolicyFor(input, policy?)`
and `normalizedTtlMinutes(value, policy?)` from `@openlup/platform/inventory`
accept a `CheckoutReservationLifetimePolicy` with `minMinutes`, `maxMinutes` and
`defaultMinutes`. Omission preserves the 1440–2160-minute clamp and 1440-minute
fallback. Each call validates positive integers up to 5270400 minutes (ten
years, so expiries stay representable for any realistic clock; a `now` within
ten years of the JavaScript Date limit still throws a `RangeError`) and
`minMinutes <= defaultMinutes <= maxMinutes`; invalid policy throws
`reservation_policy_invalid`, including for non-checkout kinds.

For `checkout_payment_window`, positive finite TTL input is floored and clamped;
missing, non-finite or non-positive input uses `defaultMinutes`. Other kinds
retain null expiry and TTL. For example, `{ minMinutes: 10, maxMinutes: 60,
defaultMinutes: 30 }` permits a shorter checkout window. Pass the calculated
`expiresAt` to the purchase reservation port when creating a fresh hold.

The native purchase port persists that expiry. Later reads and matching replay
retain it after configuration changes; replay must carry the original command's
expiry. Recomputing it with a changed policy conflicts with the original keyed
input. Native SQL requires a finite future expiry for a fresh hold and imposes
no 1440–2160-minute clamp. An explicit `expiresAt` bypasses this TS helper; null
at the native purchase port selects its existing 30-minute SQL fallback.

### Checkout recovery

Checkout expiry and recovery-link expiry are separate decisions. The native
one-time expiry sweep uses elapsed inventory reservations and checks recorded
capture evidence before expiring an unpaid order and releasing held stock.
Initial subscription abandonment uses a separate provisional-activation sweep
that excludes orders with prior payment attempts or external payment evidence.
Constructing the recovery-wave adapter starts no scheduler.

Recovery inspection is read-only presentation, not payment authority. Existing
order retry and expired-order recreation are separate paths: recreation checks
prior-payment safety and a fresh matching quote before preparing a replacement.
The starter's recovery actions select the sandbox rail; unconfigured real-provider
actions refuse with `native_prepared_attempt_store_unsupported`. The native
provider attempt ports require explicit host composition; see [payments](payments.md#dispatch-and-settlement).

Use [Recover abandoned checkouts and payments](../how-to/build/checkout-recovery.md)
for token authority, reminder scheduling, retry and recreation composition.
Consult [refusal codes](../reference/refusal-codes.md) and
[recovery limits](../reference/limits.md#expired-checkout-recovery-and-order-holds)
when deciding which continuation to offer.

## Confirm a warehouse count

After the first consumption for a source and SKU, a stock sync can lower
availability. It takes a confirmed count to raise it above the remaining safe
quantity. Selling the last unit leaves zero available even if a cached response
reports that unit again. A new sync time, a different run ID or a count of zero
cannot prove that a warehouse recorded the movement.

Use the native stock owner for this step. Before collecting a count, read the
current `idempotency_key` and `last_consumed_reservation_id` for the source and
SKU from `public.fulfillment_stock_current`. Obtain an authoritative count that
covers **all** consumption through that reservation and supersedes the last
confirmed count. Include units still held or committed. Exclude consumed units,
including paid renewals awaiting dispatch. If the warehouse cannot establish
that coverage, leave the limit in place and reconcile the movement first.

1. In one transaction, lock the stock row and compare both identities with the
   ones read before counting. Restart the count if either changed.
2. Record the observation through the existing stock port on that transaction
   using a fresh request key. Use the same key and payload on retry. An exact
   replay must never confirm a later movement.
3. For a new observation with a non-null last consumed reservation, call
   `public.inventory_confirm_stock_count(source_key, sku, new_request_key, last_consumed_reservation_id)`
   on the same connection. Do this even when the previous count was confirmed.
   The function returns true for a changed limit or cleared debit and false when
   already covered. Roll back on refusal. For `inventory_stock_confirmation_stale`,
   read the current identities and get a new count before trying again.
4. Commit and reread availability. A confirmed count of five with one live
   reservation and no other demand allows four new purchases.

Apply `20261219231832_inventory_consumption_coverage.sql` before updating the
native reader. Drain writers and verify counts against earlier shipments and paid
renewals before resuming. Historical consumption cannot be inferred safely.
Keep one authority per source. Rehearse the adapter with a lost response and
a stale count before enabling it.

## Native stock priority

Native available-to-promise (ATP) subtracts eligible held and committed reservations,
uncredited active subscription demand through the installed renewal horizon, and
channel exposure. The cutoff is inclusive. Only the fenced renewal allocator can
skip soft demand; a new purchase cannot select that exemption. This policy does
not change subscription dates, delivery alignment or frozen renewal terms.
See the [renewal stock protection catalogue entry](../how-to/operate/settings-catalogue.md#inventory_renewal_protection)
for the default and effect.

In 1.2.0, `@openlup/platform/inventory` exports
`RenewalStockProtectionPolicy`, `installRenewalStockProtectionPolicy(db, policy)`
and `readRenewalStockProtectionPolicy(db)`; its contracts subpath also exports the
type. Apply the ordered native migration
`20261123130000_inventory_renewal_protection_policy.sql` before using the helpers.
An explicit installation writes the `inventory_renewal_protection` commerce setting:
exactly `{ revision: 'store-1', renewalProtectionDays: 14 }`, with a nonblank revision
and an integer from 1 through 3660. Absence returns
`{ revision: 'default', renewalProtectionDays: 14 }` and keeps historical ATP results.
Malformed stored data refuses with `inventory_renewal_protection_policy_invalid`.
Use a host-owned installation connection to write. ATP callers need EXECUTE on
`inventory_renewal_protection_days()` in addition to their existing ATP grants.
After the migration, upgrade each custom runtime role before resuming ATP calls
(replace `runtime_role` with the host's role):

```sql
GRANT EXECUTE ON FUNCTION public.inventory_renewal_protection_days() TO runtime_role;
```

Without it, ATP raises SQLSTATE `42501` even when no policy is installed. The
restricted SECURITY DEFINER helper reads settings with its owner's privileges;
ATP callers need no settings-table SELECT. The TypeScript policy reader still
requires SELECT on `commerce_settings` to return revision and days. Qualified
installations supply both privileges through their service-role binding.

After applying `20261123142000_inventory_renewal_protection_validation.sql`,
a custom runtime role needs this separate grant for connected settings
validation or preview. It is optional for ATP.

```sql
GRANT EXECUTE ON FUNCTION public.inventory_renewal_protection_validate(jsonb) TO runtime_role;
```

The pure validator reads no table. Direct calls without the validator grant
raise SQLSTATE `42501`.

The starter editor uses `createPostgresStockAvailability().readInstalled(skus)`.
A running editor picks up the installed horizon on its next stock read. Use
[Preview before changing a setting](../how-to/operate/configure-settings.md#preview-before-changing-a-setting)
to inspect current availability by SKU and the direction of a proposed change.

`createPostgresStockAvailability().readPort.read` admits only `horizonDays` equal
to the installed value and no excluded order; otherwise it retains
`native_stock_read_options_unsupported`. Set the `horizonDays` option on
`createNewPurchaseStockAvailabilityPort` to that same value when composing it.
A request cannot override installed priority. The managed stock adapter retains
its existing 14-day contract; this native migration does not change managed SQL.
