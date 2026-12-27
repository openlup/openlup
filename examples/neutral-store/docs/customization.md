# Customize the running store

Status: maintainer implementation notes. Reader guidance: [OpenLup guide](https://github.com/openlup/openlup/blob/main/packages/core/docs/guide/how-to/build/customize-the-starter.md). Sections marked "Evidence" are frozen historical records.

`dev.mjs` owns the source build/watch and host restart loop.

Run `./lifecycle scaffold client` to copy the React storefront views (`main.tsx`,
`entry-server.tsx`, `storefront-views.tsx`, `cart.tsx`, `configurator.tsx`,
`checkout.tsx`, `payment-status.tsx`, `recovery.tsx`, `account.tsx`, `auth.tsx`,
`payment-repair.tsx`, `terms.tsx`) plus default `src/style.css` into `owned/client/` after
running `npm ci` at the application root. `host/server.ts` serves server-rendered
HTML on `/`, `/products`, `/products/:slug`, `/terms`, and `404` with JSON-LD `Offer`
structured data, while keeping interactive cart,
builder, checkout, account, auth, recovery, and managed `/admin` routes isolated.
A product page publishes the offers that the quote accepts for a new buyer now:
the price, the stock that checkout can reserve, and a link to the smallest cart.
It leaves out an offer that the quote refuses, and names a first-order discount
only while that quote gives one.
The command adds `host` to an absent or byte-pristine `owned/storefront-proof.json`.
If you edited the proof file, merge the printed `host` entries before building or
running proof. Use `./lifecycle scaffold client --list --json` to inspect the
available blocks.

Run `npm run dev -- --data-mode fixture` and open
`/api/fixtures/state/cart.with_selection` on the printed development origin.
The managed cart opens the owned checkout on that origin. Fixture pages label
orders and payments as simulated. Run `npm run proof:fixture` before editing.

Pass `--single-port` to serve the Vite development middleware, SSR rendering, and
`/api` routes through the single loopback host listener instead of starting a
separate Vite dev proxy port. Supplying `--public-origin` or
`--fixture-frame-ancestor` activates single-port mode automatically so framed or
public-origin previews share one origin and session cookie; unresolved module
requests in single-port mode return HTTP `404` (`starter_asset_unavailable`)
rather than falling back to HTML.

Use exclusive access for in-place edits during scaffold and while resolving
retained directory entries. If activation stops after copying, follow the
recovery command and retain `owned/.scaffold-<id>/` until proof passes. The
[client guide](https://github.com/openlup/openlup/blob/main/packages/core/docs/guide/how-to/build/own-the-client.md#recover-a-partial-scaffold)
covers an interrupted copy of the declaration and reconciliation of concurrent
saves.

The scaffold binds assent to the buyer details, the host’s checkout scope and
the current quote. Its completion route uses the purchase selected by the
account page or recovery link. It keeps submitted card attempts across reloads
and offers payment continuation or expired-link recovery when the host admits
it.

The fixture proof checks the scaffold's checkout submit anchor. Removing it
makes the 320-pixel duplicate-submit control exit 1 and save a `failed` verdict
with the default adapter's `adapter_anchor_missing` finding. The run earns no
proof or readiness credit.

For a client you build yourself, use `owned/client/` and declare its build
and paths under `host.client` in `owned/storefront-proof.json`. Starter upgrades
preserve that directory. The supported build, bindings and operations are
documented in `node_modules/@openlup/core/docs/guide/how-to/build/own-the-client.md`.
To read a selection from a checkout URL, use the named `parseSelectionEntry`
import from `@starter/shared/selection-entry`.
Check the upgrade notes for changes to a listed type or the shared transport.

The managed `npm test` checks browser imports and leaves the unit's tests to its
own runner. Files named `*.test.*`, `*.spec.*` and `*.config.*` can use Node
built-ins, `@openlup/platform/storefront/testing` and `@openlup/platform/lifecycle`.
Keep those files and entries out of the browser source. Use `import type` for
`StoreConfig` from `shared/config.ts` and `Locale` or `LocaleMarket` from
`shared/locales.ts`. `npm run typecheck` checks the managed project and delegates
to the declared unit's TypeScript project, which can configure JSX independently.

A manually declared React/Vite client can also set `host.client.dependencyMode` to
`"application"`. Keep `owned/client/tsconfig.json` and use `"vite build"` for
`buildCommand` and `"vite"` for an optional development command. Run `npm ci`
at the application root. If admission reports a missing root lock entry, run
`npm install` at the application root and commit the lockfile. Remove the unit's
npm manifest, lock or shrinkwrap, and any `node_modules` under the unit or
directly under `owned/`. Leave
`dependencyMode` unset for a client with its own complete npm recipe.

## Add a store operation

Export `storeOperations` from `owned/host-mount.ts`. Each entry names a
`store.*` action, declares `public`, `customer` or `operator` admission,
and supplies a `handler` and one input definition. Retained 1.7.0 hosts use
the legacy `StoreOperation` mount with `parseInput`, which returns `undefined`
to refuse invalid input. The schema-backed mount is available from the next
starter release after 1.7.0. A `SchemaStoreOperation` supplies synchronous Zod
`input` and `result` schemas. The host checks both live and fixture inputs
before dispatch and checks each serialized success against the result schema.
Its result checks preserve the serialized value, including any extra fields.

The handler receives its parsed input, verified
actor references and the configuration, command key, catalogue, availability
and quote capabilities. Availability is a quantity for a catalogue SKU or
`null` when the host has no published quantity for it. Keep runtime imports
in the mount to owned files and installed `@openlup/*` packages. Schema-backed mounts may also import `zod`.

Set `quotes: true` to re-quote a revised cart through the managed offer path.
The host allows one quote call per action request. Public quote operations
share a limit of 10 requests per requester per minute. The starter derives the
requester from the socket peer by default. A request over the quota returns
`starter_store_quote_throttled`. A second quote call returns
`starter_store_quote_limit` and a quote without a declaration returns
`starter_store_quote_not_declared`. Keep the starter command key when
retrying the same intent. A proposal that adds an item must offer the revised
cart and quote for review. Clear prior consent when the buyer accepts the
proposal, and require fresh consent before create.

Find the managed action contracts in `shared/operation-types.ts`. A 503
`starter_response_invalid` leaves the command outcome uncertain. Keep its
original command key and reread the affected state before deciding whether
to repeat the operation.

Put the input and result types in `owned/operation-types.ts` as a
`StoreOperationTypes` augmentation. See “Propose an order bump” in
`node_modules/@openlup/core/docs/guide/how-to/build/own-the-client.md`.
“Choose the mount form for your starter” shows working definitions for both
forms. Startup refuses names outside `store.*` and collisions.
Read `application.status` to see each mounted operation and its source file.

If a missing action should block publication, list it in
`owned/storefront-proof.json`. Add `"requiredOperations": ["store.packContents"]`
inside `host`, keeping any existing client and command settings. List each
essential `store.*` name once, independently of the mount. Omit the field
or use an empty array to skip this check.

Run `./lifecycle verify --json` to check the local registrations. For a
nonempty list, verification imports the mount. Keep its imports free of
side effects. Look in `storefront.flows[].proven.findings`. Restore missing
entries in `owned/host-mount.ts`, repeat verification and restart the host.
The default local verifier still reports unknown application readiness.

Repeat the external fixture or PostgreSQL proof from a trusted runner with
the same declaration and `--target-url`. Before admission, the gate requests
`application.status` from that origin and checks the data mode, built clients
and required bindings. A matching reply cannot rule out a replay. The
registration check never calls the listed handlers. Test the action separately
with a known SKU, an unknown SKU and unavailable data.

Add a `fixtures` map to an operation to provide a scripted action result by
state ID. The fixture host checks admission and input, then returns that
state's answer. A missing answer returns
`starter_store_fixture_answer_missing` with the operation name. If your client
sends create through a different store action, add the matcher under
`host.commands.create` in `owned/storefront-proof.json`. Use `method: "POST"`
and the action's exact path without query. The proof reports
`adapter_matcher_unmatched` when the declared matcher misses create.

## One input and three fragments

`owned/store.config.ts` exports `configurations`, `defaultConfigurationId` and
`selectConfiguration`; each configuration satisfies `StoreConfig` in
`shared/config.ts`. The host and lifecycle share that registry. The managed
`assertConfig` validator admits lowercase alphanumeric IDs with single hyphens,
at most 80 characters, and checks required document, return and hold settings.
Domain inputs include `owned/renewal.config.ts` (account actions, pause presets, cancellation offers and retry
timing) and `owned/quote.config.ts`. Follow the reader guide's
[business-configuration convention](https://github.com/openlup/openlup/blob/main/packages/core/docs/guide/how-to/build/customize-the-starter.md#keep-business-configuration-owned).

`owned/fragments.ts` exports `fragments` with `offerIntro`, `productCard` and
`checkoutSummary` methods and their `CustomizationFragments` interface. Each
receives `PageContext` from `client/context.ts`; the product method also receives
its product and the summary receives its quote.

Set `offer.products[].physical` in `owned/store.config.ts`. Use a mass
`netContent` in `openlup:g` at scale zero and a primary `gs1:gtin` identifier
with its verified issuer and exact digit string. For synthetic editor rows,
set the numeric whole-gram `physicalSize` in `owned/subscription-editing.ts`.
Both sizes range from 1 through 2147483647 grams. Startup checks these inputs
before it starts Docker or connects to the database.

## Change identity, layout and one commercial rule

The builder and checkout host both call `evaluateOffer` from `shared/offer.ts`.
The example's minimum is three units; its two-unit refusal is shared by both.
Host admission revalidates SKU, quantity, purchase mode, cadence and terms.
`assertConfig` requires local product-media paths and six-digit hexadecimal theme
colors. The source watcher is `dev.mjs`; its host dependencies and client build
remain separate restart/build operations.

## Continue a purchase after sign-in

Link a paid receipt to the localized account route with `receiptAccountPath`.
Only the order UUID travels through sign-in. Keep the checkout credential on
the completion page. The account host checks both the principal and the customer
before it reads the order, including when a link opens outside the first page.

Use `readOrderDetail` and `orderFacts` for the original purchase. Render
`parcels` separately. The legacy `fulfillment` field identifies the last parcel.
A missing item read fails the request. A group awaiting a refund is still
unsettled. Use `renewalFacts` for current items and amounts. Retained prices
can still incur additional tax. A renewal claim fixes the amount before
payment preparation, including during a recoverable stock wait. Show the
amount as unknown if the claim's tax quote expires before preparation.
Keep `watchAccountSession` mounted on the account page so an authentication
change in another tab discards pending reads and reloads the account.

## Update an existing React account page

Upgrades preserve `owned/client/src/account.tsx`. Compare it with the current
`templates/owned-client/unit/src/account.tsx` and port the changes manually.
Send `slide` only for a renewal date the buyer selected. Keep cadence and
items read-only until you connect preview and apply. Label the date picker
as the next cycle. A renewal date does not promise arrival.

Show the upcoming renewal (`nextCycleAt`), scheduled charge (`chargeAt`) and
late delivery protection only for an active subscription with a scheduled
cycle. Paused and cancelled subscriptions can retain those dates. For
`nextCharge.source` equal to `frozen_claim`, show the fixed renewal amount
and omit the upcoming charge date. For `frozen_obligation`, show
`nextCharge.chargeAt` as a pending renewal payment even after pause or
cancellation. Keep receipt confirmation hidden without an identified,
delivered replacement.

In `account.paymentMethods`, handle null `last4`, `expMonth`, `expYear` and
`isDefault` as unknown. Keep a failed read distinct from an empty list.
A purchase provider alone cannot replace a saved method. Without explicit
setup support the starter returns `setupAvailable: false` and
`account.paymentMethodSetup` reports `unconfigured`.

### Replace a subscription card

Use `cardReplacement` from `shared/account-client.ts` on each agreement.
Only an eligible individual card can change. A checkout group keeps its
accepted method. Changing a default or replacing a card on one subscription
neither revokes a card nor updates other subscriptions. Contact support
about revocation or a new agreement when the binding cannot change.

The card ID shown on a subscription is the end of its local method ID.
Use `savedMethodUsage` to match a saved card by its full ID. An unmatched
card has no known assignment in this view. A recorded method that cannot
fund automatic renewals gets a separate warning even if another saved
method works. Its cause may be unknown.

To opt in, export `ownedCardSetup` implementing `HostedCardSetup` from
`host/account-card.ts` in your `owned/payment-rail.ts`. Use the selected
adapter instance, its scoped merchant account and mode, and an exact HTTPS
`redirectOrigin`. The adapter must support unattended payments and readback.
Its `methodPort.setupMethod` must only collect a new card, preserve the
idempotency key and metadata, and leave the provider default unchanged.
Keep the hosted URL transient. Never collect card details in the starter.

Implement `read(requestId)` against the provider. Require a unique, current,
completed setup from `account.card-update`, an attached active card authorized
for unattended renewals, and verified metadata for this customer, subscription,
original method and request. Return only normalized fields and an opaque new
reference. Refuse ambiguous, superseded or revoked results. The buyer confirms
in the original tab. Only that action can link the new card. Registration
callbacks cannot apply setup when this option is enabled. Lifecycle events
still handle revocation.

Route every payment webhook through the starter and use a session-preserving
PostgreSQL connection. All instances sharing a provider must use the same
configuration. The starter serializes webhook processing and confirmation
from provider readback through commit for that provider. Bound the duration
of `read` and ensure your provider retries HTTP 503 responses. A concurrent
delivery or confirmation may receive 503 and must retry. Test cancellation,
lost replies, late callbacks and the next eligible renewal on your adapter
before enabling it.

With this option, the customer can also replace the card while a declined
renewal waits for its next retry. That retry and all later renewals of the
subscription then use the new card. A card event of the provider can start the
retry before its planned date. If the old card was refused for good, the customer
also confirms the payment link. The card cannot be replaced while a payment of
the renewal is on its way, or when sales tax is added on top.

### Link profile settings and order actions

In this candidate the scaffold owns the exact account path. Keep its orders
subpage managed. In an existing copy, add these two links beside the signed-in
profile and each order respectively. Use the existing localized labels.

```tsx
<a href={routes.invoices[locale] + '?preferences'}>Profile and billing</a>
<a href={routes.invoices[locale] + '?' + new URLSearchParams({ orderRef: order.orderId })}>
  Invoices, returns and order again
</a>
```

Sign in on a local PostgreSQL store. Save a payment preference and read it
again after signing back in. Newsletter controls support reading and withdrawal.
See [Buyer requests and staff access](support.md) for signed-in intake and review.
Export and erasure require separate execution bindings.

For a paid order, `account.orders` with `orderRef` and `includeItems: true`
returns sold positions, return decisions and receipt times. Use each item's
`requestKey` for one portal request. The managed returns page uses the same
key, `return-item-` followed by the lowercase sold item ID. After a lost reply,
retry unchanged or reopen the order and compare the request ID. Older forms
and direct API clients can use independent keys. Compare the returned item ID
and quantity against existing requests before submitting another request.

Apply the portable `20261219231500_commerce_return_receipts.sql` migration
before deploying the host. Add all positions before approving or rejecting a
request. The decision locks its contents. In **Returns**, use **Next** to find
older requests. Check the approved request against the parcel, select its
condition and confirm only if all listed positions
and counts match. A note or approval leaves the receipt time empty. For a
discrepancy, keep the request open and contact the buyer. After an uncertain
response, refresh the list or retry the same contents as the same operator.
Receipt leaves inventory, money and subscriptions unchanged. To roll back,
disable receipt entry and keep the recorded facts in PostgreSQL.

Corrections show acknowledgements from the last 20 account events. Check with
the store before resubmitting an uncertain correction since a repeated key can
append another event. The invoice uses the buyer captured for that order.

Order again opens the individual items for one-time review at current prices.
The cart refuses unavailable SKUs and asks before replacing a different draft.
Recheck with `node lifecycle.mjs browser --project=supplements browser/acquisition.spec.ts -g 'en: returns portal'`.
To roll back, remove the links and keep servicing existing requests by ID.

## Subscription editor values

In the 1.2.0 starter, `subscriptionOffers` in `owned/store.config.ts`
is the commercial input for checkout and classic/sized servicing. The typed
`shared/policy.ts` helper accepts `set(...)` and `range(min,max,step)`;
ranges use `(value-min)%step === 0`. Global cadence and explicit per-SKU rules
both apply. Missing SKU/rule refuses, and overlapping cadence rules or a default
outside its domain refuse configuration. List concrete variants explicitly;
adding a catalogue variant never grants it admission automatically.

`checkoutDays` and `preferredDays` optionally narrow acquisition and visible
choices within `days`. `defaultDays` only selects an initial value. Neither a
default nor a recommendation widens admission. Checkout can have its own
`checkoutMinimumBaseUnits`; servicing uses `minimumBaseUnits`. One-time purchases
retain the cart's independent purchase-mode and total-unit checks.

`owned/subscription-editing.ts` derives editor limits and choices from this input;
physical-size preferences, portion modes and synthetic subject/catalogue facts
remain there. Full-result classic, exact and sized preview/apply admission covers
unchanged lines and add-ons, including edits retaining frozen prices. Selecting a
cadence preserves quantities; incompatible selections must be repaired explicitly.
Current membership is checked only for fresh checkout/editor work. Completed
matching receipts replay before current membership; payload conflicts still refuse.
Existing active commitments are not rewritten by changing configuration.

Installation writes `subscription_minimum_base_units` as text in
`commerce_settings`; the package's TypeScript and SQL minimum checks read that
same value. Admission checks that installed minimum against the owned input;
reapply the existing demonstration installation and restart after changing it.
A stale installation refuses edits rather than silently using different minima.
It also writes the matching introductory phase policy and the
synthetic subject fixture. Each owned demonstration customer uses that fixture
with its own authenticated subject reference. Explicit current exclusions take
precedence over inherited exclusions, including an empty array. The host locks
the installed fixture row during apply; do not replace it with browser facts.
There is no need-entry form or demand-driven plan/portion resize policy.

The configuration supplies grouped variants, exact physical size, synthetic
demand units, exclusion attributes and fictional stock quantities. The install
creates verified opaque documents and uses the public stock writer. A real
application must replace these fictional data and resolvers with its own owned
facts. Neither a product label nor illustrative coverage is usage advice.

## Check a mixed US order offline

Use a fresh candidate installation with the packaged PostgreSQL migrations.
Run this exercise from the application root with Chromium installed.

```sh
./lifecycle browser browser/us-renewal-full-loop.spec.ts --project=supplements --grep 'US mixed order'
```

The exercise creates a disposable US store. It sets `offer.purchaseSelectionVersion`
to `2`, uses USD net prices, disables acquisition campaigns and passes an explicit
per-line cart to checkout. The host mounts the in-memory tax bridge and marks
only its injected test card adapter with `offlineMixedCard: true`. Leave this
marker off every external adapter. Changing the offer alone cannot enable payment.
Keep the original cart for single-mode purchases.

A $50 subscription every 28 days and a $10 one-time item meet the $60 threshold.
At the fixture rate of 7.25%, the posted lines cost $64.36 in total. Later
deliveries include $5 shipping and cost $55 before destination tax. Check
two payments of $58.99 with the unchanged fixture destination. A change to
the selection or destination requires fresh review. For a missed activation
use the original order with `activation-gaps` and `repair-activation`.
A missing verified card requires operator investigation. Never submit the
order a second time with a new key.

This exercise does not enable live payments, multiple schedules, promotions
or boxes. Refund evidence produces position corrections for the host.
External refund dispatch and tax reversal still require separate qualification.

## Sell a choice of six with one gross price

Start a separate supplements demo with a fresh database. Before first install,
copy `templates/selectable-box.ts` to `owned/selectable-box.ts`. Update
`owned/store.config.ts` as follows.

```ts
import { selectableBoxProfile } from './selectable-box.ts';

// After building the configurations and before selecting the store
configurations.supplements = selectableBoxProfile(configurations.supplements!);
```

This sets selection v2, disables acquisition and installs explicit gross
component prices. Keep this profile separate from derived recurring pricing.

In the operator panel, open **Bundle administration** and click **Read current state**.
The list shows the allowed version codes and opens the selectable box editor.
Preview and confirm each step. The editor checks price windows using
database time. If a separate subscription price takes effect before
activation, remove the conflict and request a fresh preview. Changing
the clock on the application host cannot move that price window.

1. Create draft `SIX-V1`. Replace choices and limits with six slots, Dawn
   and Noon, each with a maximum of six. Set the gross price to `7799`
   minor units for both purchase modes.
2. Check stock and both prices per SKU. The target cannot replace a missing
   component price. Activate and reload the shop. Check that the card lets
   you choose six units and the quote identifies `SIX-V1`.
3. Copy to `SIX-V2`, replace Noon with Dusk and set a new price. A copy
   needs its own price. Preview the changes while the old version sells.
   Withdraw V1, then activate V2. Sales pause between these actions.
4. To reverse the change, withdraw V2 and activate V1 again. Restore an
   archived version as a draft first. Keep published compositions intact.
   The example allows four version codes. Extend the owned list to add more.

The card needs exactly one active version. If it disappears, check the
active versions, allowed SKUs and prices before retrying. The market needs
one effective price list with tax included. It must be the newest active
list for that currency across all regions, with no tie in creation time.
Use one gross `any` target with no overrides for either mode. Each SKU needs one gross
entry per mode. You can still withdraw a version with conflicting prices. Refresh a stale
selection and review the new quote. Existing orders and subscriber contents
keep their original version. A subscriber must accept a fresh quote for an
eligible edit.

## Add a recurring box and a one-time extra

Apply `20261207140028_checkout_net_box.sql` before updating the host and
renewal worker together. Use the US test configuration with
`offer.purchaseSelectionVersion = 2` and acquisition disabled. Add the
`pick` card from `templates/configure-box.ts` to `offer.bundleOffers`. Publish
the matching virtual bundle and its choice groups. Use active one-time net
prices for the components on the same tax-exclusive USD list as the
subscription bundle's net target. Only that target sets the fixed box price.

The cart, product page and quiz can build the same selection. For example,
pass two Dawn and four Dusk SKUs to `configureBox` and include the extra
as a separate line. A box alone is an unfinished draft in this profile.
Keep the original selection and the latest signed review through submission.

For one automatic saving, use an exclusive `promotion-engine.v2` fixed
product benefit on `order_total`. Set `applies_to_payload` to
`{"cart_mode":"mixed_extra","sku":"ASTER-DUSK-30"}`, leave `eligibility`
empty and use no code. Match the fixed amount to `discount_value`. The
extra must be the only one-time line, contain one unit and retain a positive
price. Matching units inside the box keep their allocated prices. The
checkout compares totals including shipping before calculating tax.

With $15 net anchors, a $50 box and a separate $15 Dusk, a $5 saving
keeps shipping free. The controlled California exercise posts $4.34 in tax.
Expect $64.34 now and $58.97 on each renewal including $5 shipping.
A customer can confirm a same-price substitution before the edit cutoff.
Refund the original paid position even if the customer later changed the box.
Set `offer.bundleSales` to false to stop new sales. Keep the catalogue
and original payment account available for servicing and recovery.

## Exercise the same US order with the reference test card adapter

Apply `20261207140027_checkout_payment_scope.sql` and keep the same offer,
prices, cart and shipping threshold. Set `purchase.taxExclusive.channelKey`
and `providerKey` to `stripePaymentCapabilities.providerKind` from the payment
adapter. Set `mode` to `test`. Match `installationRef` and
`paymentAccountRef` to the installed USD limits for the `card` method.
The reference transport is opt-in. When extracting a fresh candidate,
pass `--mode candidate --provider-qualification enabled` to include it and
its pinned SDK. Open the test account with `openTestProvider` in
`host/provider-transport.ts`.
Pass its result to `createCardPaymentIntentClient`. Supply one
`createStripePaymentAdapter` with that client's `ownAccountRef`,
webhook verification and USD support. Use the same account in the worker.
Keep the quote acceptance keyring and tax lifecycle available for recovery.
Never enable `offlineMixedCard` for an external account.

Tax posting never decides whether a paid subscription starts or renews. The
webhook records the payment, starts or renews the subscription, and posts the
sale last. If tax definitely refuses, the webhook returns 200 and the paid order
keeps the pending sale. If the tax provider is unavailable, reports a conflicting
reference, or its reply is lost, the
webhook returns 503, so the payment provider delivers the event again. The
subscription has started in both cases. Each run of
`./lifecycle renewal --configuration "$CONFIGURATION"` posts every paid,
reportable sale that is still unposted, even with renewals turned off. The
[background worker](ownership.md#background-worker) does this for the configuration
that the host serves, in a job of its own. A sale that waits for an answer then delays
neither order mail nor renewals. A renewal itself still waits for the calculation of its
own tax, and the renewals after it in the same pass wait too. For another
configuration, schedule the command with the runtime connection.
Without the option it runs the default configuration. Its `taxPosting`
result gives the number `posted` and lists `unposted` orders with a fixed reason.
A sale whose tax calculation requires no report is never listed. `tax_sale_not_postable`
means that the sale carries tax that this connection cannot report, for example a
fee. Record it by hand in the tax provider's dashboard. It stays listed.
The same run repeats a tax reversal that is missing after a refund from the
operator panel. `corrected` counts those orders and `uncorrected` lists the ones
that still wait. `unreversed` lists fully refunded ordinary orders without a tax reversal. If the command itself
fails after it has checked the database, it writes that result to standard error and still exits with an error.

One tax call may take 30 seconds. After that it counts as a lost reply, and a
repeat sends the same request. A store process waits for at most two such calls at a
time. A call that never answers can stay open after its 30 seconds. A further sale or reversal, or one for an order that is being posted,
returns 503 and is done when the event arrives again.

The webhook records a full refund at once and then reverses the sale. If the
reversal cannot run yet, it returns 503 and the repeated event does the reversal.
In `unreversed`, `tax_reversal_missing` means that the sale is posted: deliver the
refund event again, or reverse the sale at the tax provider.
`tax_sale_unconfirmed` means that OpenLup never received a confirmation of the
sale: check at the tax provider whether it exists, and reverse it there if it does.
OpenLup cannot see that work, so the order stays listed. A refund that an operator
records by hand stops a sale whose posting has not begun. It reverses no sale. If
posting has begun, or the sale is posted, the order is listed. Mixed and grouped orders
keep the refund procedure below.

Four cases need a check at the tax provider: a full refund that an operator
records by hand, a full refund that arrives during or after a posting whose reply
is lost and before the next posting, a listed sale whose calculation expired,
and a listed sale whose reply an earlier release lost.

For an unattended renewal, the test transport passes recognized issuer
advice and decline codes to the payment adapter only on a confirmed SDK
card refusal. Advice takes precedence. For example, `do_not_try_again`
blocks a retry even with `insufficient_funds`. The transport discards
provider messages and identifiers from the refusal. A network failure
or generic SDK error leaves the payment unknown. Reconcile the original
attempt before any further charge. Reading back an intent still exposes
only the coarse error code from its last payment error.

The platform test `tests/postgres/neutralStoreOwnedAdapters.test.ts` exercises
the installed starter with scripted transport. Select `mixed test card` in
that suite to reproduce the checkout.

Check one initial charge of $64.36 and two renewals of $58.99 at the controlled
rate. For a provider tax calculation, compare the posted lines to the approved
quote. Resume the original order after interrupted confirmation. A changed
account or an unknown outcome requires investigation. Never create a second
charge to recover the first. Keep the original account available after
disabling new purchases.

## Refund an order from the operator panel

Apply `20261219231826_operator_order_refunds.sql` and
`20261219231828_us_tax_order_refunds.sql` before updating the host. Every store
needs both, also without U.S. sales tax.
Open the order, or a received return in **Returns**, and choose **Refund**.
Select everything that is left or single items. The store reads the exact
amount from the original prices. One confirmation sends the refund.

- A purchase paid through the built-in simulator is refunded at once. No real
  money moves.
- A purchase paid with the reference test card is sent to the provider once.
  The signed `charge.refunded` event settles it. The client passed to
  `createStripePaymentAdapter` needs `createRefund` and
  `listRefunds`. The starter's client has both.
- After a timeout choose **Check the outcome**. The store looks for the refund
  at the provider and never sends a second one. If the provider lists no such
  refund, the same check releases the amount after one hour.

If the provider reports later that an accepted refund failed, **Check the
outcome** releases its amount, and you can start again. A signed refund event
that arrived first keeps the refund settled.

The refund appears in the order and in the customer's account. It does not
end a subscription. A refund made this way does not stop price changes once
it is settled.

The panel sends no refund for a live payment or a renewal. It names the reason
and the next steps before any confirmation.

An order with sales tax added to the price also needs a tax adapter in test
mode that supports the reversal and its recovery. Then the panel refunds:

- an initial order that mixes a subscription with one-time items or groups, in
  full or by item. The adapter must support line reversals.
- an ordinary one-time order, only as a whole. For a part, the panel shows the
  reviewed procedure instead of an amount.

The store refunds such an order only after its sale is recorded at the tax
provider. Until then **Check the outcome** tries to record it. If the tax
provider refuses the sale for good, the store cannot refund that order. Do not
refund it in the payment provider's dashboard. Give the order number to the
person who runs the store. Only orders from test accounts can come into this state.

After the signed refund event the store reverses the tax of exactly that refund.
If the reversal fails, the order shows that the tax correction is waiting, and no
further refund can start.
The repeated event, the renewal command and **Check the outcome** each repeat
only the reversal. None of them sends money. A repeat first looks up the
earlier reversal. If that does not confirm it, the store sends the same request
again under the same reference. Your tax adapter must therefore accept each
`reversalRef` only once, as the supplied adapter does. Wire
`effects.findTransactionIdByReference` as described below, so that an old
reversal with a lost reply can be confirmed.
For any other order with sales tax, refund the amount in the
provider's dashboard and correct the tax with the procedure below.
A refund made in the provider's dashboard leaves the order under review
until its records are reconciled. The panel then offers no second refund.

### Match a refund to the return that it paid

The store records which refund paid each received return. Only that refund
closes the return, never one of the same amount. The panel refunds exactly the
received units, up to the approved amount, and once.

A return waits when a refund of the order covers more units of a returned item
than the returns that it already paid. This happens when you refunded the item
from the order, in the provider's dashboard, or as goodwill. Neither that return
nor another return of the same item is then paid. Open the return and decide:

- If the refund paid for this return, choose it, confirm and select **Record
  this refund**. No money moves. The order note names the refund. When the
  approved amount differs, the form and the note show both. This cannot be undone.
- If it did not, open the order and refund the received units there. Then come
  back and choose the new refund.

The refund that you choose must cover all units of the return. A return that was
paid by two smaller refunds stays open, and so does one that you paid with a
different amount in the provider's dashboard. Compare those refunds with the
approved amount, send only what is missing and add an order note.

One refund can pay for several returns. Record it on each of them. The buyer
has had one mail about the refund itself, and recording it sends no other.
A return stays closed when its refund fails at
the provider after the signed event. Look for that in the provider's dashboard.

After the upgrade, refunds made by an earlier version need this step once. The
migration records two kinds by itself: the refund that **Request remaining order
refund** sent for a returned whole order, and a partial return that the earlier
version already showed as settled, with one settled refund of the same units and
amount and no other return like it. Look through the open returns under **Finance** before you send
a new refund.

To go back, first finish the tax corrections that still wait with **Check the
outcome**, because the previous host does not repeat them. Then start that host
again. The column stays and changes nothing for it. The database still refuses a second payout of a return under its
documented key.

### Let an order from a test account pass the price check

A price change checks every order from the last 24 hours. It accepts an order
paid through a provider's test account only when the installation names that
account. As the migration owner, record the account once after you have checked
that its signed events arrive:

```sql
INSERT INTO public.payment_capture_time_test_qualification
  (singleton, qualified_at, provider_ref, source_path, provider_account_ref)
VALUES (true, now(), '<adapter provider kind>', 'signed_webhook', '<test account ID>');
```

Delete the row to withdraw it. The table holds one account. Orders paid through the
simulator need no row. An order with sales tax added to the price does not pass
this check, refunded or not. Change prices when such an order is 24 hours old.

## Reconcile a refund against the original order

Apply `20261219231800_order_refund_balance.sql` before updating the host.
Open the order in the operator workspace or customer account. The balance
shows how much of the original payment remains after confirmed refunds.
A held group's balance covers only that group's original items. Neither
amount changes the subscription or earlier renewals.

- **Refund** in the order, or on a received return, sends the money back in
  full or by item. Read [Refund an order from the operator panel](#refund-an-order-from-the-operator-panel).
- **Record completed external refund** marks the entire order in the OMS.
  This action moves no money and supplies no settlement or tax evidence.
  Without that evidence price changes stay blocked until the order is
  24 hours old.
- For a separately qualified provider that supports creation and observation,
  use `createPostgresOrderRefunds` on an authorized server with an
  auto-committing executor. Call `request` once. Even an accepted response
  needs verified ingress and `reconcile` with the original command key, event
  ID and provider refund reference. Resolve an unknown response by matching
  the provider's idempotency key before any further payment.
- Use `recordExternal` for a verified payment made outside the store.
  It assigns the paid positions without requesting money. For an order with
  separate sales tax, its tax helper performs this step.

To enable **Request remaining order refund** in Returns, explicitly pass
`returnRefunds: { pool, scope }` to `composeNativeBindings`. Use a separate
read-only reporting pool on the same installation with complete settlement
and dispute visibility. Supply the trusted installation, provider, account
and mode in `scope`. The active adapter must match that account and mode and
support both refund creation and observation. Leave the option unset to
disable new requests. Keep observation and reconciliation running.

Confirm physical receipt before requesting payment. Only an approved full
return covering every original item and quantity can request the remaining
balance including paid delivery. Review partial returns, explicit amounts,
renewals, disputes and unmatched captures manually. The server uses
`return:<canonical return UUID>` as the order refund command key. After a
refusal, which moved no money, the next request adds `:2`, `:3` and so on. The
database recognizes this key and applies the decision for that return. With
another key, pass the return as `returnRequestId`. Never
substitute a new key after a timeout. A pending or unknown result needs the
original provider evidence and reconciliation described above. An order with
separate sales tax follows the same conditions as in the operator panel.

For an externally refunded initial test-card order, call `reconcileStripeOrderRefund`
in `host/tax-transactions.ts` with `db`, `taxLifecycle` and a command containing
`orderId`, `idempotencyKey`, `providerEventId` and the explicit paid `target`.
Use the signed cumulative event for that increment and its original capture.
Use `{ kind: 'lines', lines: [{ sourceOrdinal: 1, quantity: 1 }] }` for one
unit of the first paid position. Use `{ kind: 'remaining' }` only when the
whole remainder, including any paid shipping, was actually refunded.
For the $64.34 choice box example, the first $8.94 refund includes a
$0.60 tax correction and leaves $55.40. The next signed cumulative total
is $64.34. Once the remaining $55.40 and its tax correction are confirmed,
both views show a zero balance and $4.34 in total tax corrections.
Reuse the same command after a lost reply.

Both detail responses include `refundBalance.taxCorrectionMinor` only when
the original sale has matching reversal receipts for all settled positions.
It gives the cumulative tax portion of the refunds in the order currency.
A confirmed balance alone provides no evidence of a tax correction.

The tax adapter must support line reversals and recovery. When using
`createStripeTaxAdapter`, connect the host's `reserveReverse` to the same reservation store that
`effects.reverse` reads by reversal reference. Use the adapter's request
digest and the original posted positions. Wire `effects.findTransactionIdByReference`
to the provider transaction lookup for recovery after a lost reply. The
starter's private in-memory reservations cannot supply these callbacks.
A custom adapter must accept each `reversalRef` only once, because repeating
this procedure may send the same reversal again.
Keep manual review open for disputes, missing evidence or an unconfirmed
reversal. In both detail responses, `refundBalance.remainingMinor` stays
null during `payment_pending`, `payment_review` and `tax_review`. Reopen the
order after matching the evidence. Only a confirmed balance can show zero.
A fully settled group can show zero while still on hold for reconciliation.
After its correction, call `resolveNativePurchaseGroupRefund` again to close
that group. Escalate earlier sales without posted position IDs.

Scripted checks do not qualify an external account. Verify browser confirmation,
signed events, renewals and refunds separately with an authorized test account.
Keep live sales and live store-initiated refunds disabled. Escalate renewal
refunds for manual reconciliation. Cycle orders lack the initial order's
position evidence and the host refuses automatic application.

## Schedule a promotion from the operator panel

Use the standalone tax-inclusive profile. Install the supplied offer once.
After installation, sign in as an administrator and open **Promotions**.
The host needs the publication binding and the current database migrations.

1. Choose **First subscription** to schedule the installed first and second
   delivery discounts. The start counts and the end does not. Outside the
   approved window the ordinary subscription price applies. Returning
   subscribers keep their existing agreements.
2. Alternatively, choose **One-time order code**. Set a whole percentage
   from 1 to 99 and a positive total use limit. Both endpoints count.
   This single code applies to the whole eligible order. Keep the same code
   when rescheduling. It cannot stack or discount a specific item.
3. Enter UTC times and select an eligible sample SKU and quantity. Preview
   the sample as a new customer. The change covers all eligible purchases.
   Check the price per unit, order total and any later payments. Confirm
   only after checking the version and dates.
4. If the reply to **Apply** is lost, select **Retry confirmation** on the
   same operator page before reloading or navigating away. Only that page
   holds the review key needed to recover the receipt.
5. Once you see **Saved revision**, refresh the shop and review a new quote.
   A changed price or promotion needs a new preview.
   Use **Withdraw now** to end future use. Previous payments, claims and
   renewal terms stay attached to their original orders.

Do not reseed or edit historical claims to change a promotion. A protected
order can still block a later price change. Inspect that order before
reviewing a new price.

## Offer separate renewal intervals

Use one plan when every recurring item ships together. For different intervals,
apply the three purchase group migrations through
`20261207140016_group_destinations.sql` before updating the host and workers.
In the native tax-inclusive sandbox set `offer.purchaseSelectionVersion` to
`2`, `offer.independentRenewals` to `true` and `quote.acquisition.enabled`
to `false`. Offer both intervals in the catalogue and classic plan.
Use the sandbox payment adapter for this profile.

For US net prices, apply `20261207140029_checkout_group_obligations.sql`
before updating the host and renewal worker together. Use the same three
offer and acquisition settings above with the reference test card
adapter described in the previous section. Leave `offlineMixedCard` unset.
Include only subscriptions across two or more intervals. A whole box
can take one interval and a loose product another. The US grouped flow
does not accept one-time extras. Keep the existing single plan with an
extra for mixed purchases.

Both profiles require undiscounted groups. Leave promotions, trials and
acquisition offers off. The managed cart shows one interval selector per
recurring line. A bundle stays together.

For a custom configurator, import `withPlan` from `shared/cart-draft.ts`.
Assign stable line keys and let the helper group equal intervals.

```ts
const cart = withPlan(config, [
  { lineKey: 'daily', mode: 'subscription', sku: first.sku, quantity: 2 },
  { lineKey: 'refill', mode: 'subscription', sku: second.sku, quantity: 2 },
], 28, { key: 'refill', days: 56 })
```

Pass the complete cart to review. A selection URL carries only one interval.
A custom client must show the products, interval, shipping and total of
**every** group in `renewalSchedule.groups` and obtain consent again after
a change. The first interval alone cannot describe this purchase.
Use the commercial selection to display bundles and the quoted physical
line keys to match their contents. Equal intervals collapse to one plan.

The buyer pays once and receives one first parcel, including any one-time
extras in the sandbox. Later the first group renews every 28 days from
payment and the second every 56. On day 56 each has its own charge and delivery. Each group
must meet its plan minimum. Each pays its own shipping after the first
delivery, using its own subtotal and the accepted shipping threshold.
When a customer edits one group, show both totals including shipping.
A quantity change can cross that group's free shipping threshold.
For classic and sized line edits, read both totals from `subscription.preview`
and send its `quoteHash` as `acceptedQuoteHash` to `subscription.command`
for the same subscription. For `edit_checkout_bundle`, compare the current
total in the editor with the preview's `newTotal`. Send the preview's
`quoteAcceptance` unchanged when the customer confirms.
Sandbox prices include tax. For US orders, show today's tax and explain
that each group's renewal total includes shipping and excludes tax.
The worker calculates tax at each renewal using that subscription's
delivery address. A delayed delivery can move a linked cycle later.
Manage future addresses, changes, cancellations and payment recovery by
subscription ID. These intervals count days, without calendar billing or
prepayment for multiple cycles. For the sandbox use its native renewal
worker. For US orders keep the original test payment account available
for each subscription.

### Recover an unpaid renewal

Keep the initial checkout continuation separate. Opening payment recovery
from an order or subscription clears any recovery link saved in the tab.
Ask support for a fresh link if you no longer have the one sent for this
renewal. A notification alone never
charges the customer. After sign-in, read `payment.recover` with
`action: 'read'` and `includeDetails: true`. Show the returned order,
subscription and amount. Submit the same order reference on confirmation.

A fresh link for the same unpaid renewal shows an existing schedule without
asking for another confirmation. After a lost authorization reply, both views
read the status once with the same link and order.

A scheduled retry waits for the worker. A prepared retry needs readback.
The starter shows dispatch only for a matching simulator attempt. Refresh
the status after a lost response and reconcile any uncertain outcome before
trying again. Only `recovered` confirms settlement on the original order.
Keep declined net-fixed renewals in manual review.

Set `offer.independentRenewals` to `false` to stop new grouped purchases.
Keep the workers and migrations. If activation stops after capture, retry
the original activation with its saved terms. After registration the
operator can call `resumeNativePurchaseGroups` with the original order ID.
Inspect the individual statuses. For a permanently failed pending group,
`resolveNativePurchaseGroupRefund` stops further activation and identifies
the paid positions to reconcile. The operator can then use
`simulateNativePurchaseGroupRefund` to record a sandbox receipt. This does
not move money. Never charge the original order again.

For an existing starter, copy the new setting descriptor into your owned
settings host. Compare owned clients with a clean starter and carry over
the interval controls and full review before enabling the option.

## Offer a virtual bundle

Use the tax-inclusive native sandbox with `offer.purchaseSelectionVersion` set to
`2`. A prepacked item with its own stock and SKU is an ordinary product. A virtual
bundle sells one offer and reserves the individual products. In
`owned/store.config.ts`, add cards to the selected profile’s `offer.bundleOffers`.
For example, the supplements profile can show a pair and a six-item selector.

```ts
bundleOffers: [
  {
    code: 'PAIR', title: { en: 'Dawn pair', pl: 'Para Świt' },
    permittedPurchaseModes: ['one_time'],
    contents: [{ sku: 'ASTER-DAWN-60', quantity: 2 }],
    fixtureTargetMinor: 7799,
  },
  {
    code: 'SIX', title: { en: 'Choose six', pl: 'Wybierz sześć' },
    permittedPurchaseModes: ['one_time', 'subscription'],
    contents: { pricing: 'sum', groups: [
      { quantity: 2, skus: ['ASTER-DAWN-60', 'ASTER-DUSK-30'] },
      { quantity: 4, skus: ['ASTER-NOON-60'] },
    ] },
  },
],
```

On each card, choose one variant per slot and select the purchase mode.
Add a loose product from its own page for a one-time extra. The cart quantity
counts sets. Checkout shows each allocated amount, set number and renewal
scope. Use the card or `addBundle` from `shared/cart-draft.ts` for bundle
lines. Cart links below accept ordinary SKUs only.

These cards control which offers shoppers may select. The scripted fixture
uses `fixtureTargetMinor` for fixed prices. The native sandbox ignores that
field. Publish an active virtual offer with the same code, products, quantity
rules and effective price in the store’s currency and market. Use
`pricing: 'fixed'` to allocate its target across the chosen products or
`'sum'` to use their current prices. The subscription profile requires
explicit component prices for each mode on a price list without a derived
subscription policy. Disable `quote.acquisition.enabled` for recurring bundles.
The default demonstration seed alone cannot supply these recurring offers.

A v2 line carries either `sku` or `bundle`. The latter contains only
`{ code }` for a fixed composition, or `{ code, choices: [{ sku, quantity }, …] }`
for one set. Send the original selection to both `offer.validate` and
`checkout.create`. Preserve the returned acceptance, total and any renewal
notice. Reconfirm after changes to the composition, price or revision.
Set `offer.bundleSales` to `false` to stop new bundle sales while retaining
accepted orders, returns and subscription contracts.

### Finish a six-item quiz

Copy [the quiz template](../templates/configure-box.ts) to
`owned/configure-box.ts` and remove the generated managed-file comment
from your copy. Import `pick` from that copy in `owned/store.config.ts`.
Set `bundleOffers: [pick]` and `purchaseSelectionVersion: 2` on the
supplements offer. Set `features.acquisition` there and `acquisition.enabled`
in `owned/quote.config.ts` to `false`. Match the groups and target in the
native catalogue before taking a sandbox order.

Call `configureBox(config, slots, extraSku)` with one SKU per answer,
including repeats. Show the fresh selection for review before replacing
an existing cart. On `undefined`, keep the answers
and the current cart. Ask for two Dawn or Noon units and four Dusk units,
and check that any extra can be bought once.

Run the function from a view or a Node test with the same store configuration.
For two Dawn, four Dusk and a loose Dawn, expect one recurring set every
28 days and a separate one-time line. With the supplements fixture, the
first total is 11,699 minor units and the renewal is 7,799. Check five
and seven answers and a three-three split before handing over the branch.
Keep these tests in the store. After a merge or starter upgrade, rerun them and request a fresh
quote. A previous acceptance belongs to the original selection.

## Save a cart across devices

The native host and managed cart support one selection per configuration
and customer. With the default settings the cart stays in the browser.
Fixture and preview hosts have no cart database.

1. Choose a separate PostgreSQL database for this store. Run
   `await installAccountCart(installationClient)` from
   `installation/account-cart.ts` in your installation process as the table
   owner. Grant your dedicated runtime role `SELECT, INSERT, UPDATE` on
   `public.starter_account_carts`. Keep this database outside the platform
   database and its transfer process. The host owns retention, erasure,
   backups and transfer of these rows.
2. In `owned/host-mount.ts`, add `savedCartPool` to `providerBindings`.
   Supply a dedicated `pg.Pool` from your server-only database module.
   Use the runtime role above. The native host closes this pool on shutdown.
   Keep connection details out of the store configuration.
3. In `owned/store.config.ts`, set `offer.savedCartDays` to a whole number
   from 1 to 365. On upgrade, merge that entry from a clean starter's
   `owned/settings-host.ts`. Run `npm run settings -- show offer.savedCartDays`,
   restart the host and check that `application.status` shows `account.cart`
   bound. Both the pool and a positive lifetime are required.
4. Sign in, open the cart and select **Review account cart**. Check quantities,
   purchase modes and cadence before replacing either selection. Save a cart,
   sign in on another device, compare and load it. The cart checks current
   availability and requests a fresh quote for valid choices. Removing an
   unavailable item lets you continue editing. Checkout still requires review
   and consent. Resume an interrupted payment through its original order.

In the original tab, reopen checkout and resume the order even if the
guest cart is empty or saved carts have since been disabled. A native card
attempt can resume with its original amount when the provider supports
readback and the host verifies the original review. A new subscription
order still requires fresh consent. Custom clients should use the checkout
flow's `resume()` and keep any returned card handoff in memory. While
`checkout.resumedPayment` is true, hide the current form, quote and renewal
terms. They describe a different purchase.

Loading keeps the guest cart underneath the active selection. Imported choices
and their edits live only in this tab until explicitly saved. Reloading or
signing out returns to the guest cart. The managed UI requires
`BroadcastChannel` for sign-out across tabs. Session changes also notify
older tabs when the current host has stopped offering saved carts. Keep the cart and checkout on
the same managed client. A skeleton or owned client must provide its own
comparison, memory-only editing and session invalidation.

For a custom client, call `account.cart` with `{ action: 'read' }`. Use the
returned session `scope` on later reads and send
`{ action: 'save', scope, revision, cart }` to replace the account cart.
Send the structural v1 or enabled v2 selection only. Read again before loading
and check that the revision still matches. After `starter_cart_conflict` or
an uncertain response, read again and ask the customer to decide. Never
merge or retry automatically.

Each save sets an expiry in 24-hour days. Expired selections cannot be loaded
or overwritten with an old revision. The next read clears the expired payload.
Schedule deletion of expired rows in the host database for inactive customers.
Setting the lifetime to zero or removing it turns off access after restart.
Existing rows retain their deadlines. The guest cart, orders and payment
continuations remain available.

## Open the cart with a selection

The cart route of each locale (`routes.cart` in `shared/routes.ts`) accepts a
selection in its query string, so a buy link or a verification harness can start
with a cart without seeding browser storage. `shared/selection-entry.ts` owns the
grammar; build links with `selectionEntryPath(locale, selection)`:

```text
/cart?mode=one_time&line=EXAMPLE-SKU-1%3A2
/cart?mode=subscription&cadence=28&line=EXAMPLE-SKU-1%3A2&line=EXAMPLE%3ASKU.2%3A1
```

An address is an entry only when it carries at least one `line`. For a
version 1 cart, three parameters describe the selection.

- `line=<sku>:<quantity>`, repeated for several lines and split at the last `:`.
  The SKU matches `^[A-Za-z0-9._:-]{1,128}$`. The quantity is `0` or a whole
  number of at most 9 digits without sign, fraction or leading zeros; the cart's
  own rules then refuse `0` and anything above 99 or the store's limits. A `+` is
  never valid, encoded or not: no grammar admits it. At most 50 lines are read.
- `mode`: `one_time` or `subscription`, given at most once. When it is absent, the
  store's start mode applies: `subscription` when every product in the owned
  configuration permits only subscriptions, otherwise `one_time`.
- `cadence`: subscription cadence in days, given at most once: a positive whole
  number of at most 9 digits without sign or leading zeros, which the store must
  offer for the selection. Absent means `offer.defaultCadenceDays`. It is ignored,
  and removed, in one-time mode.

For the local native sandbox with `offer.purchaseSelectionVersion: 2`,
use `selectionEntryPath(locale, selection)` with a `PurchaseSelection` to
choose a mode per line. This example orders one unit of the same SKU in
every delivery and another only today.

```text
/cart?mode=per_line&cadence=28&line=a%3Asubscription%3AEXAMPLE-SKU-1%3A1&line=b%3Aone_time%3AEXAMPLE-SKU-1%3A1
```

A `per_line` entry carries `line=<lineKey>:<mode>:<sku>:<quantity>` for
each item. Use a unique key of 1–64 letters, digits, hyphens or underscores.
All subscription lines share the same cadence. Omit cadence if all units
are one-time purchases. The parser reports `read_per_line` for this
format. A store without the opt-in refuses it. Keep the complete
`candidate` as `cart` for both quote and order requests.

After payment, the customer’s order history and the operator’s order
detail show which items were for this order only and which recur. Open
the order by reference in the operator’s Orders section. The list shows
order headers. The customer’s subscription card shows the current package
for the next delivery. Editing that package leaves the original purchase
lines unchanged.

The selection is checked with `validateCheckoutCart` against the storefront
catalogue, or against the configured products when the store has no catalogue
binding. Until the catalogue answers, the cart shows a loading line and writes
nothing; a catalogue error shows its refusal and leaves the address unchanged.

- An empty cart is replaced by the valid selection.
- A cart that already holds the same selection is left as it is.
- A cart that holds anything else shows a question, **Use the selection from the
  link** or **Keep my cart**. Until the buyer answers, the page offers no other
  cart control and no checkout. The entry never merges lines.
- An invalid selection shows the entry's own refusal with the cart's texts, as a
  polite status, and writes nothing. It never prints raw link text: a SKU is shown
  only when a product has it.

Once decided, only `line`, `mode` and `cadence` leave the address, with one
history replacement. Every other parameter, including any price, amount or
currency, keeps its bytes and has no effect. The cart's checkout button carries
`storefrontAnchor.action.proceed_to_checkout` from `@openlup/platform/storefront`
while no question is open.

A store that owns `client/pages/storefront.ts` or `client/main.ts` keeps its copy on
upgrade. To add the entry, import `decideSelectionEntry` and
`withoutSelectionEntry` from `shared/selection-entry.ts` in the cart page, and set
`catalogueSettled` in `PageContext` from the catalogue request, settling a rejected
request as unavailable with `settleCatalogueRequest`. Without it, the entry
validates before the catalogue answers.

## Support contact

The `supportEmail` validator beside `assertConfig` admits bounded ASCII email
and refuses whitespace, HTML and URL schemes with `starter_support_email_invalid`.
`client/pages/destinations.ts` renders the optional owned value through text
nodes, without an email link or form, and links the localized account route.

In the owned React client, open Support & Profile or Privacy while signed in.
Both show the same plain text contact and link to signed-in requests.
Omitting `supportEmail` removes the contact. Opening the link submits nothing.
[Check the request history and update an existing copy](support.md).

## Buyer text and demo diagnostics

`client/buyer-view.ts` owns the buyer's success messages, field labels and
statuses in every configured language, so an older `owned/copy.ts` still works.
It shows only the fields it has a label for, and a choice that the store no
longer offers as another option. `showsDiagnostics` returns the raw
output on the operator panel, on the limits page, and on every page when
`demoDiagnostics` is `true` in the owned configuration.

To add a success message to a form, add text to `buyerCopy` and name it in the
form's `success` option. When the form's own success redraws the content around
it, pass a live region outside that content as `receipt`. A form runs one request
at a time and turns its controls off until the answer is on the page. To make
several forms and buttons wait for each other, put them in one `lockGroup()` and
run each button's request through `oneAtATime`. Links keep working.
An operator form turns only its buttons off.
To show another field of a saved record, add its label to `labels`. The test
`test/buyer-pages.test.ts` fails for a new field without a label until you add
one or name the field in its `omittedFields` list.
It also checks each sample answer against the host's response schema in
`shared/operation-types.ts`, so keep the samples complete when a schema changes.
`buyerStatuses` holds the text of each order, payment, subscription, invoice,
return, parcel and review status. A status without text shows as unknown, except a parcel status,
which keeps the host's word. `readDate` in `shared/locales.ts`
reads ISO dates, also as PostgreSQL writes them. Every page shows other text
as it is, for example from a database with a nondefault `DateStyle`, because its
day and month order is ambiguous.

## Public origin

`assertPublicOrigin` in `shared/config.ts` owns the optional `publicOrigin` and
`allowInsecurePublicOrigin` inputs. It caps input at 256 characters and normalizes
only a root slash or explicit default port. Its HTTP exemptions are exactly
`localhost`, `127.0.0.1` and `[::1]`, without DNS lookup.

`createOriginPolicy` and `admitRequest` in `host/origin-policy.ts` own exact Host
selection and Origin/request-marker/content-type admission. The configuration
validator uses `starter_public_origin_invalid`, `starter_public_origin_not_canonical`,
`starter_public_origin_flag_invalid` and `starter_public_origin_tls_required`;
HTTP admission uses `starter_local_host_required` and `starter_same_origin_required`.
Action admission also refuses invalid command keys and non-object JSON. These
responses carry a `fix` and a `docs` link. Buyer authentication has its own
`customer_session_required` refusal.
Lifecycle validates configuration before Docker work; the host validates at startup.

## Preservation proof

The lifecycle wrapper delegates `openlup upgrade plan` and `openlup upgrade apply`
to the installed CLI.

Evidence (historical record, 2026-11-13):
Before upgrading, hash the owned files, add a fictional identity/layout/minimum
change, and commit that independent application's work. Use the installed
`openlup upgrade plan` and `openlup upgrade apply` once available. Compare owned
hashes, restart and repeat the minimum-unit refusal and successful purchase.
Record the actual old/new package and schema identities and browser results.
An unchanged file-copy test alone is not upgrade acceptance.

## Prepare the first parcel or release its renewal

A paid order, also one from a renewal, has no parcel until an operator prepares one. In Orders, open
the order and choose **Prepare the first parcel**. The order tools send
`operator.prepareShipment`. The action creates one parcel for the order's
own destination on the manual port `starter-manual`, contacts no carrier and
charges nothing. Repeating it returns the same parcel. Then record the
label, the handoff and the delivery.

With delivery alignment in `protect` or `auto_align`, a subscription renewal
waits for that delivery. If the order will never be sent, choose **Release
renewal** once the renewal is due and waits, and record the reason. `operator.releaseRenewalHold` ends the wait
for this order only, and the next renewal charges the customer. It is refused
with `starter_renewal_hold_parcel_undelivered` while a prepared parcel is not delivered, and
with `starter_renewal_hold_not_found` when no renewal waits for the order.
A repeated request with the same command key returns its first successful
answer, even while a parcel is not delivered, and releases nothing more. A
renewal of the same order that starts to wait later needs a new key.
A refunded order without a parcel still holds the renewal, so its order tools
show **Release renewal** too.
A prepared parcel of a subscription order cannot be cancelled, because the
starter cannot replace it. Deliver it, or end the subscription.

`starter_fulfillment_port_not_registered` and
`starter_fulfillment_port_not_routable` mean that the database has no manual
port, that it was turned off, or that its type is not `manual`. The local installer adds the port on
`./lifecycle up` and leaves one that was turned off as it is.

## Resolve a delivery exception

Open **Orders → Inspect**. Choose **Hold and escalate to support** and
record an internal reason. This creates a `manual_support` hold for review
in Orders. It sends no message. The shortcut appears when the store enables
that reason in `orderControls.holdReasons`. Select the exact hold to release
and record why work can resume.

Choose **Review current parcel** to check the accepted destination, carrier
and tracking number. A subscription address edit applies to future orders.
Record label evidence and handoff only after checking the parcel. Record
delivery only when the parcel reached the customer. A hold blocks new labels
and handoffs. If the response is lost, retry the same request in the open drawer.

Before a label is issued, cancelling an undispatched parcel releases its
recorded reservations and leaves the order and any hold in place. For a
paid one-time order with a carrier exception, first resolve all holds.
Only confirm cancellation if you intend to **cancel the entire order**
and release its outstanding reservations. This does **not** refund payment.
The native command requires carrier confirmation before cancelling the order.

Both forms send the reviewed `operator.shipment` cancellation scope to
`operator.cancelFulfillment` as `scope` (`parcel` or `order`). Omitting
it permits only parcel cancellation. The host checks the recorded effect
before commit and on replay. If the scope changed, review the parcel again.

A replacement copies the predecessor's destination. The drawer sends
`expectedShipmentRef` to `operator.replacement` and the host rolls back if
the native command chose a different parcel. Only delivery-exception holds
can be released by replacement. To confirm receipt, an account integration
must submit the delivered replacement's own ID. The host checks ownership,
arrival and all outstanding parcels again before it settles an open case.

## Retrieve existing shipment labels

Pass `extensions.retrieveLabel(reference, signal)` to `mountAdminWorkspace`
when your store can read existing labels. Without a reader, Orders hides the
batch controls. Review the current page, then retrieve the ready labels.
Orders checks the latest parcel by order again before every read and retry.

In your reader, authorize the operator on the server and verify the current
`orderId`, `shipmentId`, `labelOperationId` and `label_created` status together.
Return `stale` if they changed. Deliver the existing document through your
controlled viewer and return `retrieved` on success. Return `retryable` only
for a transient failure known to be safe to repeat. Use `unavailable` for
all other failures and respect cancellation through the signal. Keep provider
URLs and payloads out of results. The native store records label operations
without storing document bytes. Never issue a label, dispatch a parcel or
start a print job from this reader.

## Check operator access and stock

Before a shift, sign in as each administrator in a separate browser profile.
Open **Diagnostics** and check **Shift access** in PostgreSQL mode. Verify
distinct principal IDs. The scripted fixture simulates actions and has no
notification roster. For missing invitations or removal, ask the identity
administrator to use their trusted workflow or have the integrator
[connect Staff](support.md#enable-staff-access). Renewal retries and return
settlement need separate bindings. Sandbox renewal retries can be connected
when renewals are enabled. A connection alone never establishes eligibility
for a specific case.

For an automated check, read `operator.workspaceMetadata` and pass its
`operator.principalId` as `expectedPrincipalId` to `operator.systemDiagnostics`.
On `operator_required`, verify the session and restart both reads. Check
`access.omsAddNote` for the Commerce prerequisite shared by notes and holds,
and `access.notificationOperator` separately. Workspace capabilities also
report export and erasure bindings. After any change, reload Diagnostics
and reopen the order. Read `operator.omsGetOrderDetail` with its `orderId`
to verify notes in `order.operations` and active holds in `order.holds`
before retrying an interrupted action.

In the local starter, `./lifecycle operator <e-mail>` creates the first
administrator with both roster entries, and `./lifecycle sign-in-code <e-mail>`
shows the newest valid sign-in code from the private demonstration mailbox.
Use the steps below for other administrators and other installations.

1. Keep the installer free of operator accounts and grants. From a trusted
   host, use `createPostgresOperatorIdentityStore({ connectionString })` with
   the runtime connection and call `bootstrapFirstAdministrator({ email })`
   on a fresh demo. Redeem the invitation through
   the operator mailbox challenge. For an existing store use the identity
   owner's invitation workflow. Confirm active human `admin` membership in
   `operator.workspaceMetadata`. **Customers** allows email correction and
   revokes the customer's sessions.
2. As database owner, follow **Provision operator rosters** in
   `node_modules/@openlup/core/docs/guide/how-to/build/customize-the-starter.md`.
   Match the verified principal UUID. Create the `commerce_operators` row for
   **Orders** notes and holds. Separately enable `platform_communication_operators.active`
   for notification access and support reads. Check both in **Diagnostics**
   (`operator.systemDiagnostics.access`) and reopen the relevant order.
3. To withdraw notification access, disable that roster entry and check
   **Diagnostics** again. To withdraw Commerce and console access, have another
   active admin revoke membership through the identity owner's
   `OperatorInvitationStore.remove` and revoke sessions by principal. Preserve
   the Commerce row for hold attribution. Verify that the former session gets
   `operator_required`.

For **Exceptions**, check the external ticket first. A store without ticket
ownership can [configure a duty lead and hand off a case](support-exceptions.md#hand-off-a-case-without-an-external-ticket-system).

**Settings** shows checkout availability for the storefront SKUs after holds
and installed renewal protection. `operator.catalogStockList` reports the
source key, last sync (`updatedAt`) and age in seconds at read time. A missing
observation is unknown. A stale observation blocks new sales even if the last
count was positive. Check the source sync and refresh before quoting again.
To record a count by hand, open the page first, then count. Enter the SKU and
the units on the shelf in **Record stock**. Include units reserved for new
orders. Leave out units that paid renewals still wait for, because a paid
renewal has already released its reservation. Each later parcel handover and
paid renewal lowers what the store sells. **Settings** then shows the last count
and the sellable part of it separately. Record a new count when goods arrive or
the shelf differs.

The form shows the count that a new one replaces and the last parcel handover or
paid renewal. If either changes after you enter the number, the store refuses
with `operator_stock_count_outdated` and keeps the earlier count: count again.
**Refresh** does not make an entered number newer.
`operator.stockCount` writes to the same source as the demonstration stock, and
[confirms the count](https://github.com/openlup/openlup/blob/main/packages/core/docs/guide/concepts/checkout.md#confirm-a-warehouse-count)
in the same transaction, only when `createOwnedFulfillmentRegistry()` in
`owned/fulfillment-adapter.ts` explicitly returns `stockAuthority: 'manual'`.
If the file is absent, unmarked after an upgrade, or declares
`stockAuthority: 'provider'`, `operator.stockCount` refuses with
`operator_stock_count_authority_required` without reopening sales. A direct
caller sends the `basis` that `operator.catalogStockList` returned for the SKU.
Without it, the operation accepts a count only while no unit of the SKU has left
the stock. A connected warehouse sync should replace this form.
The quantity in `purchase.stock.quantities` is only the first value of a product
without a stock record. Later changes to it don't change what the store sells,
and `./lifecycle up` can refuse them with
`fulfillment_stock_current_idempotency_conflict`. Keep the old value and use
**Record stock**.
For `operator_stock_unavailable`, check runtime database connectivity, grants
and installed migrations. The fixture shows scripted quantities with no
observation time.

## Demonstration sessions and mailbox

`host/sessions.ts` uses PostgreSQL when the platform session table is installed.
The process-local fallback holds up to 1000 sessions and clears them on restart.
Sessions expire after one hour. Native stores recheck customer ownership and
operator membership on requests. Customer support journey reads also require
the active communication roster. An email correction revokes the customer's
existing sessions.

`host/native-composition.ts` captures messages in the container's
`/application/.context/captured-messages/identity.jsonl`, mode 0600, owned by
`node`. The host never serves this file over HTTP. The quote-acceptance keyring
is separate private `.context` state admitted by the database demonstration
marker and preserved only across restarts of the same container.

## Catalogue authoring and storefront

Sign in as an administrator and choose **Catalogue drafts → New product**.
Enter the product slug once. Choose a size and a whole unit from the installed
type, then add the SKU, unit GTIN and issuer, names in each configured language,
net quantity, gross weight in grams, tax category and warehouse reference.
Choose **Use store default** to use the displayed tax-inclusive category.
This leaves the native tax class override unset. For tax-exclusive pricing
or registered class overrides, use the full editor.
Use a local image such as `/media/dawn.svg`. **Save product draft** reserves the
SKU code. It does not publish, set a price or add stock.

In the same tab, choose **Reopen last draft** after an interruption or
`catalog_revision_conflict`. The tab remembers only the draft ID when session
storage is available. You can also search by product name, slug or SKU with
**Find drafts**. Leave the field blank to browse open drafts that fit the simple
editor. Use **Next page** to continue. Selecting a product reads the current
revision under your current permissions. Compare the saved values before
editing again. **Preview saved revision** checks that revision only.
Use `openlup:g` for net mass from 1 to 2147483647 whole grams. Gross weight
must equal or exceed net mass. You can save a count in `starter:each` on
the first draft, but the preview requires net mass even if you enter gross weight.
If an upgrade retains a type without size choices, the form reports
`starter_catalogue_declaration_required`. Use the full editor until you
install a catalogue type with size choices.
**Abandon draft** closes it and retains the SKU reservation. For
`starter_catalogue_advanced_draft`, read the full payload in **Advanced JSON draft editor**
under **Bundle administration**. Keep the extra fields when revising it.

`owned/catalogue.ts` supplies the draft type. If `owned/catalogue-rules.cjs`
is present, `./lifecycle up` installs its rules and the operator form uses
them. Use **Load draft example**, save it, and select **Prepare saved draft**.
Older drafts keep the rules they were saved with. Keep the local catalogue
build volume with the demonstration database when restarting the store.
Without a rules bundle, `starter:item@1` can use its inline validator.
For adopter types, follow **Install a pack in the starter** in the installed
catalogue extension guide. Save and Prepare require the verified build for the
exact declared type version.
The native draft writer owns the command. The host supplies the command key
and session actor outside the JSON payload.

To [add a second size](#add-and-manage-a-second-size) after activation, keep
the same product draft. To author both sizes together in the full editor,
use draft version 4 with the installed type from the example.
Select the `size` axis once and give each SKU a distinct `small` or `large`
choice with the same variant attribute. A single SKU can omit the axis.
Keep the draft ID, revision and command key. Reopen that revision after an
interruption. Ask a catalogue operator to approve the exact prepared candidate.
Use the publication receipt's head to read the recorded product and SKU facts.
Earlier receipts continue to use their original schema.

If the type or rules are missing, have the installer restore the matching
build before retrying. If access is refused, ask the store administrator
for catalogue permissions. For `catalog_publication_lineage_unknown`, stop.
A seeded product has no publication to revise. Use a new product identity
or ask the catalogue owner to establish its history. Publishing a draft with
no activation leaves it off sale. The warehouse must supply stock for its
mapped SKU and the pricing owner must supply an effective price.

After each change, run `npm run typecheck` from the extracted application root.
Check packs and fixtures with `npm run --silent catalogue:check:source` and
rules with `node --test owned/catalogue-rules.test.cjs`.

Activating a bundle alone does not list it. Check the number of enabled
storefront cards in the operator catalogue, then [match the offer](#offer-a-virtual-bundle)
and repeat the server quote. With the publication binding enabled, run
`npm run catalogue:apply` to publish the catalogue. After Activation, this
command only verifies live prices. To review and change a live base price,
run `npm run catalogue:apply -- --reprice`.

### Sell the saved SKU

1. Reopen the product draft and choose **Check publication**. Check the
   saved revision, size and warehouse reference. A human administrator must
   choose **Approve saved revision**, then **Release without sale**. Saving
   or releasing alone leaves the SKU unavailable.
2. Enter the initial gross price in minor currency units. Choose **Preview
   initial price**, check the amount, currency and price list, then
   **Confirm initial price**. If an entry already exists, read it back.
   Never overwrite a different entry to resume setup.
3. Check the warehouse source, last sync time and available quantity for this
   SKU. If stock is missing, stale or zero, enter a count in **Record stock**
   or have the warehouse operator sync the exact code. Choose **Refresh stock** to reread the warehouse snapshot,
   publication and price. This does not start a sync or create inventory.
4. Choose **Save activation draft**, then **Check publication** and
   **Review activation**. Check the price and the previous publication.
   The administrator approves the saved revision again before choosing
   **Activate sale**. Verify the one-time quote and open the product in
   the storefront. Checkout checks availability again at purchase.

After an interruption, reopen the same product and choose **Check
publication**. The panel checks the publication head, issued SKU, price
and current stock. A missing receipt in a different administrator's session
does not prove a publish failed. For `head_conflict` or
`publication_draft_advanced`, compare the latest revision and obtain a fresh
decision. For `expected_state_mismatch`, have the price owner verify the
current entry and policy first.

The host recognizes this activation from the saved product form. Before
committing it checks the exact released SKU, the reviewed gross price and
policy, and fresh stock available for new purchases. These checks do not
reserve stock. Advanced drafts use their own publication workflow.

When retrying a lost reply through the API, use the same administrator,
publication key and request body. The price is a condition for issuing the
activation. Changing only the price on a retry of an issued command returns
the original receipt and leaves the price unchanged.

### Add and manage a second size

With one active SKU, choose **Check publication → Add size**. The simple
form adds one size under the same slug, product names, image and default tax
category. Enter a different size, unused SKU, distinct unit GTIN and its issuer,
net mass, gross weight and warehouse reference. **Variant name (all languages)**
uses one title across locales. The additional size requires `openlup:g`.
Enter 1 to 2147483647 whole grams net and at least that many grams gross.
If the form refuses a weight, correct it and save again. The draft stays
at the same revision until you save. Use the full editor for more complex drafts.

Choose **Save new size** and repeat [the sale steps](#sell-the-saved-sku)
for the new SKU, including its own price, stock check and activation.
In the storefront, follow the new variant link, check the SKU and price,
then choose **Add to cart** and complete a one-time demo purchase. Keep the
order ID. Activation alone permits only one-time sales.

You can correct the second size only before **Release without sale** succeeds.
If review or release fails, reopen the draft and
choose **Check publication → Correct new size**. Keep the reserved SKU.
For a duplicate GTIN, verify the barcode and issuer against the packaging.
Enter the corrected values, choose **Save new size** and review the new
revision before approving it. The original size remains on sale.

Start each change with **Check publication** on the same draft. After saving
or preparing a change, check publication again, compare both SKUs and choose
**Approve saved revision** before the final action.

- Verify the active SKU's **Warehouse reference** with the warehouse. Choose
  **Save mapping**, check the old and new values and **Publish mapping**.
  If that publication is still current, **Prepare correction** proposes the
  preceding reference. Verify it before **Publish correction**. This creates
  a new publication and preserves the earlier receipt.
- **Prepare withdrawal** requires another active size. Activate or restore
  another size first. To stop sales of the entire product, use the full editor
  under **Bundle administration** to draft a product withdrawal with all SKU
  states, then have the catalogue operator review and publish it.
  To withdraw just one of two active sizes, choose **Prepare withdrawal** for
  the target SKU, then **Withdraw this size**.
  Check that its storefront link offers help and the other active size still
  sells. A cart containing the withdrawn SKU needs updating before checkout.
  In **Orders**, find the original order by ID for service.
- To sell it again, choose **Prepare restoration**, check publication and
  verify the current price and fresh positive stock. Choose **Review activation**
  before approval, then **Restore this size** and recheck the one-time quote.

### Offer a size by subscription

Use an active, individually sellable SKU in the tax-inclusive starter. Check
its recurring price and stock, and connect a payment method that supports
unattended renewals. A one-time sale alone does not enable subscriptions.

1. Choose **Check publication → Review subscription** beside the exact SKU.
   Check publication again. Compare the SKU, quantities and delivery intervals
   with the installed classic offer. Choose **Approve saved revision**, then
   **Allow new subscriptions**.
2. In the storefront builder, select subscription, an offered interval and an
   allowed quantity. Check the first payment, later amounts, renewal dates
   and change deadline before accepting. A changed offer needs a fresh quote.
3. After a successful test purchase, open the agreement in the account and
   preview a quantity change. Verify the selected size and its next price.
4. To stop new subscriptions, choose **Review removal** beside that SKU.
   Check publication, approve and choose **Stop new subscriptions**. Check
   that a fresh one-time purchase is still available. Existing agreements
   retain their terms. Use the account editor for a separately agreed change.

The published `starter-classic-v1` membership uses the installed classic
rules without rebuilding for each new SKU. Keep explicit per-SKU rules in
the store configuration for custom constraints. This form does not configure
sized boxes or change their contents.

### Change a price for new sales

In the product panel choose **Change price** beside the active size. **Prices**
lists the products in the storefront, including those that the store was installed with.
A later `./lifecycle up` or upgrade keeps the new price.
Check the price list name, gross price in minor currency units and effective
time. **Price details** shows the entry, recurring discount and rounding rule.
A pending price blocks a replacement. Review again when it takes effect.

Enter a new unit price and choose **Preview price change**. Check which new
purchases use that price. A subscription example appears only for eligible
sizes when the store supports one unit every 28 days and two every 56 days.
Compare the amount per payment with the total for two units over 56 days.
The example separates the product, recurring discount and shipping. Tax is included
in the gross price. A larger payment can cover more days. The example
does not enable a new plan or predict a particular customer's bill.

The agreement counts are read-only. No existing agreement migrates.
Review unresolved terms separately. **Confirm price change** takes effect
immediately for new sales. A changed price, policy or population requires
a new review. After a lost reply use **Retry confirmation** to recover
the same receipt, then check the current entry. Previously accepted orders
and renewal obligations keep their prices.

## Acquisition location choices

`owned/acquisition-addresses.ts` supplies choice IDs, localized labels and
opaque source/reference/revision/provenance tuples. The runtime maps the selected
ID to that tuple before calling the native acquisition case port.

The starter admits configured whole-day cadences from 1 through 3660 using
`MAX_CADENCE_DAYS` from `@openlup/core/subscription`. Apply the complete native
catalogue, including `20261122190000_subscription_cadence_bound.sql`, before
using longer cadences. Checkout admits at most 50 selected lines and
99 units per line within the configured total. Stock and seeded unit prices fit
PostgreSQL integers; each offered mode must have a positive seeded unit price.
Tax legal-basis text is at most 200 characters and the shared legal revision is
trimmed, nonempty text of at most 64 characters. Configuration rejects values
outside these native boundaries before composition.

Evidence (historical record, 2026-11-13):
The existing install-only seed uses the acquisition foundation migration header
contract (lines 16-17) to load the adopter-owned registry through the owner connection
behind the same identity and demonstration-marker checks as the catalogue.
Repeating an identical tuple is safe. A different provenance or inactive row
fails the entire transaction rather than overwriting it. A customer environment
needs its own owner-loaded registry and onboarding. Editing this list never
grants runtime registry writes or customer delivery qualification.

## Buyer quality bar

Every owned checkout, payment status and recovery page in `owned/client/` must meet four buyer-facing requirements:

1. **Keyboard & focus.** Every interactive control is reachable in DOM order with `Tab` and `Shift+Tab`, displays an unclipped focus ring (`>= 2px` outline), moves focus to the programmatically focusable `Payment status` heading after an in-document submit/transition, and recovers focus cleanly when an async refresh or card reload removes or disables the active control without overriding subsequent buyer focus.
2. **Reflow & zoom.** At `320` CSS pixels and `200%` browser zoom from `1280` CSS pixels, all labels, errors, disclosures and enabled controls stay reachable by vertical scroll with zero horizontal overflow or ancestor clipping.
3. **Clear payment terms before assent.** The review displays payable total, shipping (even zero), `Tax included` or `Tax`, optional `Next delivery`, and the exact `buildRoscaDisclosure` renewal text inline above the consent checkbox and submit control. Changing a payable quote clears consent and demands fresh assent.
4. **Order total & card confirmation.** Payment status displays `Order total` (or `Order total unavailable` while keeping valid actions) above payable buttons and shows the frozen `Amount to pay` (and `Sales tax` when supplied) above embedded card entry. Keep `owned/client/src/style.css` independent of commerce anchors so design changes never alter proof attribution.

## Mount background jobs through `owned/host-mount.ts`

Export an optional `storeJobs` declaration (`createStarterStoreJobs(...)` or `{ composition, runnerMode, cronSecretEnv, lease, observations }` from `host/store-jobs.ts`) in `owned/host-mount.ts`. When left `undefined`, cron routes stay disabled (`GET` returns `404`; unauthenticated `POST` hits CSRF admission at `403`). When defined, the starter host automatically registers authenticated `/api/cron/<instanceKey>` endpoints (`CRON_SECRET` Bearer guard) on `createApplication(...)`, and both the full starter layout (`--app ./host/store-jobs.ts`) and thin 8-file skeleton layout (`--app ./_managed/host/store-jobs.ts`) expose `createJobsInput()` for `openlup jobs doctor`, `diff`, and `apply`.
