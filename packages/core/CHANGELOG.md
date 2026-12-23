# Changelog

Notable changes to this public-source workspace package are recorded here.
“Unreleased” means no npm version carries the change yet; immutable OpenLup
source previews may already ship some changes, and their release notes say
which. Stable APIs follow SemVer from 1.0.0; experimental symbols and test-support
subpaths retain their declared limits. This file keeps the current release and the two previous ones;
earlier releases are recorded verbatim in `CHANGELOG-HISTORY.md`
in the source repository.

## [Unreleased]

## [1.17.1]

- Publishable on the npm `latest` dist-tag as `1.17.1`, from tag
  `openlup-core-v1.17.1`.

The managed starter empties the cart once the order placed from it reads as
paid in the same tab.

Migration: Upgrading replaces the managed starter files. If you customized
`shared/checkout-flow.ts`, `shared/storefront-bindings.ts`,
`shared/cart-draft.ts`, `shared/checkout-browser.ts` or the managed checkout
pages, reconcile them together.
An owned client that keeps a cart can pass the new optional `onPaid` port to the
checkout flow. No database, policy or installation step is required.

## [1.17.0]

- Publishable on the npm `latest` dist-tag as `1.17.0`, from tag
  `openlup-core-v1.17.0`.

Provider recipes can now use `.ts` relative imports, which the starter host
needs to load them. `openlup recipe verify` accepts these imports and
`openlup recipe scaffold` writes them. Verification also warns when plain Node
cannot load a recipe. The starter leaves recipe suites out of
its own type-check and test run. `openlup recipe add --verify` refuses before
it writes files when Vitest is missing and names the install command.

Migration: A recipe installed or scaffolded with an earlier version may use
relative imports that end in `.js`. The starter host then stops with
`ERR_MODULE_NOT_FOUND`. Change those endings to `.ts`, then run
`npx --no -- openlup recipe verify owned/adapters/<domain>/<provider>`.
The managed upgrade updates `tsconfig.json` and `client-unit.mjs`.

In starters with a tax adapter, a refused tax posting no longer stops a paid
first subscription from starting. The payment webhook starts or renews the
subscription and then posts the sale. A definite tax refusal answers 200. Each
`./lifecycle renewal` run posts every paid, reportable sale that is still pending, and lists
the others under `taxPosting.unposted`. If the tax provider is unavailable or its
reply is lost, the webhook still answers 503, so the payment provider delivers
the event again. One tax call may take 30 seconds. Fully refunded ordinary
orders without a tax reversal are listed under `taxPosting.unreversed`.

Migration: No database step is required. Schedule
`./lifecycle renewal --configuration "$CONFIGURATION"` for the configuration that
charges tax, also when renewals are off. `./lifecycle upgrade`
delivers the changed `host/` files. If you edited one of them, the upgrade plan
stops and names it. Reconcile that file before you apply.

Starters from 1.5.0 to 1.16.0 could leave a paid order without its subscription.
After the upgrade, run `./lifecycle activation-gaps --configuration
"$CONFIGURATION"`. An affected order has the operation `activation`. Its first
renewal date is the payment date plus the delivery interval. If that date has
passed or the payment method has expired or was removed, do not repair the order and do not
deliver its event again, because the first renewal would be due at once or could
not be charged. Contact the buyer instead. Otherwise:

- If the row has `groups`, open the order in `/admin` and use **Retry pending
  groups** when it is offered.
- If `nextAction` is `repair-activation`, run `./lifecycle repair-activation
  "$ORDER_REF" --configuration "$CONFIGURATION"`. After a tax refusal it usually
  ends with `starter_activation_repair_refused`, because the earlier release
  stopped before it saved the card. Then deliver the event again.
- If `nextAction` is `escalate` and the row has no `groups`, or the repair was
  refused, deliver the original successful payment event again from your payment
  provider. It saves the card and starts the subscription without a new charge.

Run `activation-gaps` again. Only an order that has left the list is finished.
An event without a reusable payment method answers 200 and starts nothing.
Contact the buyer if the order stays listed or the provider can no longer
deliver the event.

The next `./lifecycle renewal` run posts the missing sale while its tax
calculation is valid, also when the subscription has not started. An expired
calculation cannot be posted. Reconcile that sale at the tax provider. It stays
under `taxPosting.unposted`, because OpenLup cannot see that work.

The native starter can hide unavailable recurring purchases on product and
bundle listings, in both carts and in the configurator. Buyers retain their
saved selection until they remove or explicitly change it. An empty sale
catalogue still permits account access and payment continuation.

Migration: Omit `purchase.deliveryAlignment` to keep current behavior. The
managed upgrade updates the shared cart editor and clean client template.
It preserves `owned/client/`. Before opting in, replace pristine copies of
`main.tsx`, `storefront-views.tsx`, `cart.tsx` and `configurator.tsx` under
`owned/client/src/` from the updated template, or merge the catalogue loading,
bundle and mode controls into customized copies. Rebuild and test a saved
cart after switching modes. Only `auto_align` is accepted when configured.
Other values fail startup with `starter_purchase_configuration_invalid`.
Verify the database mode separately. This change never sets policy.

The starter box editor checks prices and stock at one database timestamp.
After a price change, a difference between the application and database
clocks no longer makes a conflicting price look inactive during review.
Reopen the preview after correcting a price conflict.

The starter's buyer pages no longer show developer output. After an action, a
buyer sees a short localized message instead of "Observed response" and raw
fields. Orders, the buyer of an invoice, saved addresses, billing profiles and
preferences show labels, formatted money, localized dates and statuses in the
buyer's language. A database with a nondefault `DateStyle` keeps its own date text. A subscription
shows its charge date apart from its next cycle or pause. The named limit panels
and their inert buttons stay on the limits page. An order's invoice history now
offers the download, so a buyer no longer types a document reference. Refusal
messages, their codes and the sandbox payment notice are unchanged, except that a
failed account read after a saved subscription change no longer says that nothing
was recorded.

Amounts follow the decimals of their currency on the buyer pages and in the
operator's price, box and discount previews. Before, every amount was divided by
100, which was wrong for currencies such as JPY and KWD.

Migration: Existing stores need no change to `owned/` files. A store that relied
on the raw output, for example in a demo or a browser test, can set
`demoDiagnostics: true` in `owned/store.config.ts` and restart the host. Remove
it before real customers use the store. Browser tests that keep the default must
read the buyer text or the `data-*` attributes instead of field names. A pending
payment carries its attempt in `data-payment-attempt`, and a saved subscription
address carries its identifier in `data-saved-address-pointer`.

When a card is refused in an unattended renewal, the starter's test transport
passes recognized issuer advice and decline codes to the payment adapter.
Advice takes precedence: `do_not_try_again` blocks a retry even with
`insufficient_funds`. Provider messages and identifiers are discarded. A network
failure or a generic SDK error leaves the payment unknown. Reconcile the
original attempt before any further charge. This applies to the provider test
account profile of the starter.

The starter accepts version 4 catalogue drafts and shows the lifecycle of
each published SKU. The example product type offers small and large sizes.
A single SKU can still omit the size axis.

Migration: The managed upgrade preserves `owned/catalogue.ts`. If your copy
matches the 1.16.0 starter, replace it with the new starter copy to use sizes.
For a customized copy, merge the optional size dimension, axis and matching
variant attribute into `starter:item`. Keep your units, validators and packs.
You can keep the previous declaration if you do not need sizes.

Run the installed starter’s `catalogue:check:source` script. Then run
`./lifecycle up` with the original database and catalogue build volume.
The installer versions the declaration with its rules. If startup reports
`starter_catalogue_pack_invalid`, correct the indicated declaration.
For `starter_catalogue_build_invalid`, restore
the matching retained definition and rules. Reopen an older draft and prepare
a new one before publishing. No installed policy change is required.

Starter configuration refusals name the rejected field and its rule,
for example `legal.demoOnly` or `offer.products[0].media`. Codes stay the same,
except that the code of an unsupported language shows `invalid` when its name
is empty, long or has unusual characters.

The starter profile report (`node host/capabilities.ts <configuration> --json`)
shows the configured boxes: `bundles.configured` counts them, and
`bundles.cards` lists the code, pricing rule and purchase modes of each box that
the storefront can offer. The report cannot confirm a live price or stock.

The managed starter keeps a consent tick given right after editing checkout
details when the new quote returns the terms on screen, and shows a next renewal
date and price only for an active subscription.

Migration: Upgrading replaces the managed starter files. If you customized
`shared/checkout-flow.ts`, `shared/checkout-review.ts`,
`client/quote-acceptance.ts` or the managed checkout page, reconcile them
together: `createCheckoutReview` now requires `onWithdraw`, which clears the
consent control and keeps the disclosure. No database, policy or installation
step is required.

The native starter can require automatic delivery alignment before admitting
a new subscription or mixed cart. One-time purchases and existing order
continuations keep their behavior.

Migration: No change is required to keep existing behavior. The managed upgrade
preserves `owned/settings-host.ts`. For settings discovery, replace a pristine
copy with the new starter copy or merge the `purchase.deliveryAlignment` entry
into a customized copy. In `owned/store.config.ts`, omit the field or add
`deliveryAlignment: 'auto_align'` under `purchase`. Other values cause
`starter_purchase_configuration_invalid`. Run the starter settings check for
your configuration and restart.

Quotes and checkout only read database policy. On existing databases, verify renewal admission,
review outstanding obligations and confirm the operator selected `auto_align`
in the correct database. Other modes and missing control rows cause
`purchase_mode_unavailable` on new recurring quotes and checkout.

When `purchase.deliveryAlignment` is set to `auto_align` before the first
`./lifecycle up`, the local demo installer changes the new database from
`off` to `auto_align`. Wait until setup finishes before explicitly selecting
`off`. During creation that value looks the same as the migration default.

Migration: Existing stores require no changes. On restart, including after
an interrupted first setup, the installer preserves the mode. For an opted-in
store, check `deliveryAlignment` in the progress output and confirm it with
`SELECT public.subscription_delivery_alignment_get_mode()` on the intended
database. Ask the operator to verify renewal admission and review paid
history and outstanding deliveries before enabling automatic alignment.

Buyers can enter one discount code at the starter checkout. The field appears
for one-time carts without boxes in stores with tax-inclusive prices. A code
that does not apply is refused with `starter_promotion_codes_unsupported`.

A code works here if it was created under **Promotions**, or if it already
exists in the database in exactly this form: uppercase text used by one active
promotion, a whole percentage from 1 to 99 off the whole one-time order, no
combination with other promotions, no eligibility rules, a total use limit, no
limit per customer and `promotion-engine.v1`. Other existing codes are refused.

A paid order with a discount code does not block price changes if it was paid
through the sandbox and not refunded. Without purchase selection version 2, one
successful payment through a qualified provider test account also passes. It
must be the only payment attempt for the order. Other orders with a code, such
as live payments and refunds, can block price changes for 24 hours.

The checkout can also show what the same items cost as a one-time purchase.

Migration: The managed upgrade preserves `owned/client/src/checkout.tsx`. Your
current copy keeps working, but it shows no discount code field. If the file
matches the starter version you installed, replace it with
`templates/owned-client/unit/src/checkout.tsx` from the upgraded starter. In a
customized copy, merge these parts:

1. Import `supportsDiscountCode` from `@starter/shared/cart-draft`.
2. Return `promoCode: value('promoCode')` from `readBuyer`.
3. Add the `promoCode` input, shown when `supportsDiscountCode(cart, config)`
   is true, as in the template.
4. Add the message for `starter_promotion_codes_unsupported`.
5. Optionally show `quote.oneTimeSubtotalMinor`.

Rebuild the client. Test a one-time order with a valid code, with an invalid
code and without a code. No setting or database policy change is required.

The starter's managed tests use a fixed demo store instead of the first
configuration in `owned/`; only its languages follow `owned/market.config.ts`.
A store can change its brand, market, prices and
products, including to United States prices without tax, and keep a green test
suite. Tests about the store itself still follow `owned/`. When you rename a
configuration, replace a product in the selection links or raise the minimum
order, update `owned/storefront-proof.json`. An upgrade does not replace owned files, so a store
that mounts its own tax adapter should copy the first case of
`owned/tax-adapter.test.ts`. A store that adds sales tax at checkout
needs a mounted tax adapter; without one it cannot quote, and the PostgreSQL
proof test reports that.
The default links of the storefront proof kit now open a product, mode and
quantity that checkout accepts.

In the starter's support requests, staff can open the order, invoice and payment
behind an invoice correction request with **Review invoice and payment**. When
the document cannot be matched to an original invoice of that buyer, the panel
asks staff to check it manually. OpenLup issues no correction by itself, and a
partial refund needs a separate document review.

The live preview check of a scaffolded storefront client
(`browser/dev-loop.proof.ts`) no longer reloads the page while Vite reloads it.
When both reloads met, the browser refused one of them and the check failed. It now
waits for the reload that Vite makes.

`./lifecycle mail-reconcile` in the starter compares accepted messages with the
database time. Before, it used the time of the host. A slow host clock skipped
a message whose status check was due and still reported success, and a fast one
checked a message too early. No action is required.

Starter order messages without a private link now go to the buyer's current
address after an email correction. Messages with a private link stay held with
`starter_checkout_mail_identity_changed`, and nothing is sent after the
customer's data was erased. Recording a received return queues a confirmation
for the buyer. An interrupted payment reminder is dropped once an operator has
sent a newer recovery link for the same payment.

Payment problem, recovery and recovered-payment messages were only captured
locally in 1.16.0. With `OPENLUP_EMAIL_MODE=test` the care pass now sends them
if the buyer's address is the approved test mailbox. Messages to other addresses
are refused, not redirected. In that mode, a recovery link without its original
captured message is not sent, and the care pass counts it under
`messages.failed` in its output. The default `capture` mode still sends nothing.

Migration: No database step is required. Before you use test mode, review the
open payment cases, because the care pass now tries to send their messages. If
you customized `host/order-mail.ts`, `host/paid-mail.ts`,
`host/post-purchase-mail.ts` or `host/lifecycle-notices.ts`, reconcile them with
the updated starter.

The starter's operator panel and the buyer's account now show when an order is
already paid but its subscription is not active or lacks its renewal terms. The
buyer sees "Already paid. Do not pay again." The operator is told not to collect
again and to check the order with `./lifecycle activation-gaps`. The
**Exceptions** list includes orders that lack only their renewal terms. The
payment retry view shows the original order and amount, and no longer keeps a
queued retry on screen after the payment settled. Nothing is repaired or charged
automatically.

`node host/capabilities.ts <configuration> --json --proposal` in the starter
reads a planned cart from standard input and checks it against the declared
rules before you build a client. For display, quote, purchase, operator edit,
renewal and recovery it reports separately whether the rules allow the operation,
the reason, a missing binding and the next step. It works offline, writes nothing
and cannot confirm an active code, a price or stock.

Administrators of a tax-inclusive starter can now take a product from draft to
sale without writing JSON:

- create, find and reopen product drafts
- publish a draft, set its first price and activate the sale
- add a second size, correct its warehouse reference, and withdraw or restore
  a size
- allow or stop new subscriptions for a size
- preview and confirm a price change for new sales

When recent orders block a price, the panel explains what to check. A new
subscription to a size that you allowed here can block price changes for up to
24 hours. Existing
orders and subscriptions keep their terms. The storefront reads current prices
again when a buyer returns to the product list.

Migration: The product form needs the size choices in `owned/catalogue.ts`. If
your copy has none, the form refuses with
`starter_catalogue_declaration_required`. Merge the sizes from the new starter
copy, or keep using the full JSON editor. The upgrade also preserves
`owned/client/`. To refresh prices in the owned React storefront, replace
pristine copies of `main.tsx` and `storefront-views.tsx` under
`owned/client/src/` from the updated template, or merge the catalogue refresh.

Administrators can schedule or withdraw the installed first-subscription offer
and one one-time order code under **Promotions**. The panel shows a sample price
before confirmation. All dates are in UTC. It is available in standalone
tax-inclusive stores that do not use purchase selection version 2.

The panel manages one code per store. After the first save, you can change its
percentage, limit and dates, but not its text. It cannot take over a code that
was added to the database another way, or reuse the text of such a code. A
paid order with the code can block price changes for 24 hours, for example if it
was paid through a live provider or refunded.

Migration: Apply the platform migrations before the updated host. Existing
promotions stay unchanged until you schedule them. If the reply to **Apply** is
lost, choose **Retry confirmation** on the same page before you reload it. After
a change, buyers need a fresh quote. Afterwards, do not edit a scheduled
promotion in the database, because checkout then refuses it.

The starter's `ownership.json` now records which provider seams its host calls
and which it refuses, under `providerSeams`. `openlup recipe plan`, `add` and
`doctor` read this record before they tell you where to connect a recipe.

Migration: The managed upgrade replaces `ownership.json`. If you changed that
file, keep your changes and add the new `providerSeams` entry.

New starter accounts include retained shipping in the next renewal estimate
and label pending tax. A claimed renewal shows its fixed amount before a
payment is prepared. A missing starter graduation item makes only that
agreement’s estimate unavailable. If you own the account view, show
`frozen_claim` as a fixed renewal and reserve the pending payment label
for `frozen_obligation`.

The starter can check essential store actions during local verification
and before admitting an external storefront proof. A missing registration
identifies the action and the file to repair.

Migration: To opt in after upgrading the managed starter, add distinct
`store.*` names to `host.requiredOperations` in `owned/storefront-proof.json`.
Keep the same declaration in the trusted proof runner. Omitting the list
preserves the existing checks. No database or policy change is required.

The starter's operator panel guides staff through more order and return work:

- **Returns** shows the paid items, receipt, refund state and finance case.
- **Orders** explains whether a shipment was requested before staff try again.
- **Diagnostics** shows which actions the signed-in administrator can use.
- The stock view shows protected stock and waiting renewals for each SKU.

Three optional host connections add actions. All are off by default:

- `decideReturnStock` in `composeNativeBindings` records a stock decision for
  each received item. Your warehouse system must apply a repeated command once.
- `returnRefunds: { pool, scope }` in `composeNativeBindings` lets staff request
  the refund for an approved full return. The return must be received, cover
  every item of the order, and the order must have no earlier refund. It does
  not cover renewals. The order must use purchase selection version 2 and have a
  verified provider payment without a dispute. The payment adapter must support
  creating and observing refunds. `scope` must match its provider, account and
  mode, otherwise the action stays off.
- `extensions.retrieveLabel` in `mountAdminWorkspace` retrieves existing
  shipping labels. It must not create labels or dispatch parcels.

Migration: No change is required to keep these actions off. If you already
supply your own `issueReturnRefund`, the starter now calls it only for an
approved, received full return of the whole order, with no earlier refund,
recorded dispute or renewal. It does not check the purchase selection version or
verify the provider payment for you. Other requests for an approved return,
including any with an explicit amount, are refused with
`return_refund_review_required`. Handle those refunds through your payment
provider and finance process.

Your binding must never pay twice for the same return. If a reply is lost before
OpenLup has recorded the refund, the starter can call it again. After that, a
repeated request is refused with the same code, unless your binding also sets
`supportsReturnRefundReplay: true`. Set it only if your `issueReturnRefund`
recognises the original return and answers a repeat with `replayed: true`.

A separate tax-inclusive starter store can sell boxes whose contents buyers
choose. Administrators create a version, set its choices, limits and price,
preview it and activate it. Only one version of a box can be active, so withdraw
the current one first. Orders and subscriptions keep the version they bought.

Migration: Existing stores require no changes. To try it, copy
`templates/selectable-box.ts` to `owned/selectable-box.ts` in a new store before
its first installation and follow the instructions in that file. The profile
turns off the first-subscription offer.

New full starter extractions verify installed release inputs before creating a
thin storefront. Finish any pending upgrade, remove duplicate OpenLup packages
and run `npm ci` in the parent. Check `./lifecycle origin` in the new skeleton.
If an older skeleton reports a null version, retain it and port your changes
into a fresh extraction of the matching release.

New starters check the owned modules before writing a thin storefront skeleton.
If `starter_skeleton_port_required` names a customized file, keep your application
and transfer the changes to a sibling scaffold from a clean full extraction.

The starter's storefront rendering test copies the files and directories in
`owned/`, except the client in `owned/client`. It follows links and skips a
dangling link, a pipe or a socket. Before, the store's test suite failed when a
file that the host loads, such as `owned/quote-shipping.ts`, imported an
installed recipe or another added file.

The local starter checks Docker before startup, names a missing Buildx after a
failed build, and reports startup stages on stderr.

`./lifecycle up` now finds the installer report when Docker Compose prints text
of its own. If the installer succeeded but its report cannot be read, the refusal
is `starter_installation_report_unreadable` and shows what was printed.

The upgrade keeps the volumes of a 1.16.0 store, running or stopped, without a
manual step. Accept `compose.yaml` and the lifecycle files together. Keep the
`volumes` entries unchanged, because Compose offers to delete and recreate a
volume whose settings differ.

One limit of 1.16.0 remains. If a Compose override names another database volume,
the application still uses the original one. After the upgrade, it may then run
on a database without the new migrations, or fail to start. Check this under
"Keep local stores separate" in the starter guide before you change the override.

In a starter store that sells only subscriptions, the cart now starts as a
subscription. Product cards showed "This product is unavailable for the selected
purchase mode", and a product could not be bought from its page. A subscription-only product in a store
that sells both modes now shows its price and can start the cart too.

Migration: The managed upgrade preserves `owned/client/`. If you own a client,
replace an unchanged `owned/client/src/storefront-views.tsx` from the updated
template, or merge the `UnitPrice` purchase mode into your copy, and rebuild.
Otherwise its cards can show no price for a subscription-only product. A store without an owned client needs no action.

The starter's **Exceptions** list can show who owns a case and when it is due.
With native assignment enabled, staff can claim, transfer and accept cases.
Without it, keep using your external ticket system.

Buyers can request help with one upcoming shipment from their account. Staff see
the request on the customer record and can suggest a date, which the buyer must
confirm. Staff can also open the payment case for an overdue renewal.

Increasing a product's quantity in the package editor now requires fresh
available stock. Otherwise the edit is refused with
`subscription_edit_inventory_unavailable`. Keeping or reducing a quantity does
not need a stock check.

Migration: Apply the platform migrations before the updated host and care
worker. Native assignment stays off until the database owner adds a roster row.

The operator's **Exceptions** list opens and pages when case ownership cannot
be read, for example because the assignment migration is missing or the duty
lead is no longer an active administrator. Every case then shows **Ownership
unknown**, and cases sort by their source target. **Overdue only** needs readable
ownership and returns `support_queue_unavailable` until it is restored.

Migration: No action is required. An integration that pages
`operator.exceptionsList` must pass the returned `next` back unchanged as
`after`, because it can now contain `order`.

`./lifecycle up` reports a missing Docker Compose plugin instead of a failed
database. A price seed conflict explains what a currency change needs, and the
guide covers a new country. With captured email, the host log says when no sign-in code was issued.

The storefront no longer says that the first-subscription offer is
unavailable. The checkout quote decides that offer.

The starter host refuses to start with a database when a fulfillment, email or invoicing
provider is mounted on a seam that the host never calls. The refusals
`starter_fulfillment_provider_unused`, `starter_email_provider_unused` and
`starter_invoice_provider_unused` name the files to change.

Behavior change: 1.16.0 accepted such a provider and started, but the host
never called it, so no shipment, email or invoice reached it through that seam.
A store that also calls the adapter from its own code, or reads it from
`ownedSeams`, worked before and now stops too.

Migration: If a store mounts `fulfillmentAdapters`, `emailTransport` or
`invoiceProvider` under `providerBindings` in `owned/host-mount.ts`, or returns
`mode: 'provider'` from the matching factory in `owned/`, remove it before the
upgrade. The factory must return its default when the host calls it without
options. To keep using the adapter, import it directly in your own store
operation or store job. Stores with the default seams need no change.

## [1.16.0]

- Publishable on the npm `latest` dist-tag as `1.16.0`, from tag
  `openlup-core-v1.16.0`.

Checkout observations can retain a validated box and renewal groups.
When reading observed lines, check for a bundle before reading its SKU.
Existing single-schedule SKU observations require no changes.

- Fix `buildLineBreakdown` (`@openlup/core/pricing`) so subscription prices resolved via shared fallback entries emit a `mode_discount` component with `reason_code: "subscription_price_fallback"` when charged below the one-time anchor.
- Add `currentReadiness: "unverified"`, optional `client`, and optional `recheck` summary fields to the bounded `openlup-context mcp --checkout-report` tool output (`@openlup/core`).

Migration: When inspecting a v2 line, replace unconditional reads of
`line.sku` with `line.bundle ? line.bundle.code : line.sku` for display.
Keep the full bundle choices when reporting a validated selection. Older
SKU-only goals and observations require no changes.
