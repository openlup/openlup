# Changelog

Notable changes to this public-source workspace package are recorded here.
“Unreleased” means no npm version carries the change yet; immutable OpenLup
source previews may already ship some changes, and their release notes say
which. Stable APIs follow SemVer from 1.0.0; experimental symbols and test-support
subpaths retain their declared limits. This file keeps the current release and the two previous ones;
earlier releases are recorded verbatim in `CHANGELOG-HISTORY.md`
in the source repository.

## [Unreleased]

## [1.18.0]

- Publishable on the npm `latest` dist-tag as `1.18.0`, from tag
  `openlup-core-v1.18.0`.

`checkReadiness` keeps incomplete loader inventory unknown and blocking.
It reports observed conflicts separately. Supply the full loader inventory
before treating an unobserved package or contribution as missing.
Schema probes now require a single valid matching package record and a
compatible selection, including for whole-package contributions.

The refusal-code reference now lists every code that the managed
subscription self-service functions raise, with its meaning and what to do.

Migration: None. No code, database or configuration change.

`StorefrontReadinessObservation` in `@openlup/core/readiness` has a new optional
field, `purchaseModes`. It names the purchase modes that each configuration
sells. A configuration that sells only subscriptions then proves its usable
quote as `consent_required`. Without the field, nothing changes.

The starter now runs its recurring jobs by itself. `./lifecycle up`, the `start` package script and the production image start one background worker beside the host. It writes order mail, posts pending tax sales in a job of their own, runs subscription care and checkout recovery, and renews due subscriptions. Two hosts on one database never charge a renewal twice, and a worker that crashes starts again. The output of the host, for example `docker logs`, shows one line when the result of a job changes, when the worker stops and when a pass does not end. `./lifecycle up` says whether a worker runs. The host needs a direct database connection or a pooler in session mode, because the jobs hold session locks.

If the worker's process ends before the store saved the reference of a renewal payment, that renewal is not charged again. The next runs ask the payment provider for the result and finish it. Until then the operator panel shows it under Exceptions.

Renewals stay off by default, because a renewal charges a customer who is not present. While they are off, `./lifecycle up` says that no subscription is charged again and names the file with the switch. To switch them on, set `enabled: true` there and start the store again. From that start the worker charges due subscriptions without a further command.

An existing application gets the worker when its start command passes `--worker` to `host/server.ts`. `./lifecycle up` passes it after the upgrade. Stop your own scheduler for `renewal`, `care` and `checkout-recovery` then, or keep it and start the host without the option.

A starter store now tells a buyer that a product is short, or that a US postal
code is impossible, before an order exists. Before, checkout accepted both. A
shortage left a cancelled order behind, and a wrong postal code an unpaid order.

- `offer.validate` adds `stock` when a product is short, with the units wanted
  and left. The price does not change.
- `checkout.create` refuses a new order for more units than are left with
  `quantity_invalid`. The issue names the cart line, the SKU and the units left.
- The quote and a new order name a product that is no longer sold in the wanted
  purchase mode. They answer `purchase_mode_unavailable`, where the quote answered
  `starter_quote_unavailable`. A product that is no longer sold at all is named with
  `unknown_sku`. A store that adds tax at checkout may still leave the name out.
- A store with the market country `US` accepts five digits, or nine with an
  optional hyphen. The quote and a new order refuse other codes with
  `starter_input_invalid`.
- The built-in checkout asks for a price with the buyer's details when the form is
  complete, not after each field. After that, each changed field asks again. A
  refused price request now says in how many minutes to try again.
- In a store that adds tax at checkout, price requests without a complete address
  no longer count against the small limit that protects the tax service. They
  have the larger limit of other stores. Before, a buyer who opened a few long
  product lists got no price in the cart or at checkout for up to three minutes.
- The built-in product page asks for the price at the smallest quantity that the
  store sells. Before, a store with a minimum product amount could show no price.
- In a store that adds tax at checkout, the main button and the offers in the
  page data use only a plan that the market permits. Before, the button could open a cart
  that the store refused.

Migration: run `./lifecycle upgrade`. No data changes. The checkout of an existing
store then refuses a short product and says how many are left. The built-in cart
and checkout also show the notice before that. A store with its own client in
`owned/client/src` adds the earlier notice itself;
`templates/owned-client/unit/src` shows it:

- In `cart.tsx`, `onAnswer` of `createStarterQuoteSession` gives the products
  that are short, and `shortageText` from `@starter/shared/cart-draft` the sentence
  next to the quantity.
- In `checkout.tsx`, the summary shows `quote.stock`, and an unavailable total
  shows `review.explanation`.

A client that adds up its own refusal texts gets three new issue codes:
`insufficient_stock`, `postal_code_invalid` and `product_not_sold`. An unpaid US order with an
impossible postal code from before the upgrade keeps its payment link, but the
form cannot send it again.

Subscription terms, renewal estimates, subscription changes and the confirmation
email in a tax-inclusive store say "including any tax", so the text is also true
in a store that adds none.
Checkout says that the order is saved instead of "Done." while it still waits
for payment, and the order summary has no discount line without a discount. In a
store from a brief, the settings commands name the brief for delivery prices, the
subscription discount and intervals, and the market. They show the text that the
brief takes ("5.00" is stored as 500) and say which values the first start fixes.
In a new thin skeleton, they name the merged file and its section.
The capability report names the brief for the support contact, and the preview of
a shipping threshold refuses such a store and names the field in the brief.

Migration: No change is required. A buyer who has a subscription checkout open
during the upgrade must reload the page before ordering. Until then the page says
that no current price is available and sends no order. The store-owned
`owned/fragments.ts`, `owned/copy.ts` and `owned/settings-host.ts` are not
replaced; copy the changes to adopt the summary, the texts and the search. An
existing thin skeleton keeps the earlier file names in its settings commands.

The starter's built-in cart withdraws its quote as soon as a buyer edits a
quantity, the purchase mode or the delivery interval, also from the keyboard.
Checkout opens again when the quote for the new selection arrives, and a late
answer for an earlier selection is ignored. Before, a cart from an earlier
starter version could show the old total and still continue to checkout with the
new quantity.

Accept the managed `client/pages/storefront.ts`. An owned client is not affected.

The starter no longer acts on the store of another directory.

If you use the recipe "Reset an interrupted first install" from the starter guide,
take the current one. The former recipe went on after `./lifecycle down` had
refused, and deleted the volumes of the project that it named. That project could
belong to another store, with its orders. The recipe now stops at the refusal, and
it has no default project name.

Two store directories could use one Compose project, for example when the shell
still exported the `COMPOSE_PROJECT_NAME` of another store. `./lifecycle operator`
then created the first operator of the other store, `./lifecycle down` stopped it,
and `./lifecycle up` in a copy of a store replaced its application.

`up`, `down`, `operator` and `sign-in-code` now refuse with
`starter_runtime_project_other_store` while the project runs the store of another
directory that still exists. The refusal names that directory and says how to
continue the store in a new one without losing data.

`up` also refuses with `starter_compose_storage_unsupported` when a Compose
override or `COMPOSE_FILE` gives the database another data volume. Before, the
installer updated that volume and the application used the original one. Do not
remove the entry before you know which volume holds your orders. The starter
guide describes both cases, under "Keep local stores separate".

A starter store's product pages and their structured data now show what a new
buyer can buy at that moment, and the public `storefront.catalogue` action
returns the current price. Before, they kept the price and stock from `owned/store.config.ts` after an
operator changed the price or the goods ran out, and a link could open a cart
below the store's minimum order. The quote and the order already used the
current price.

- A product page asks the quote for each purchase mode of the product that it
  shows. It publishes the price that the quote charges a new buyer.
- The link opens the smallest cart that the quote accepts, on the default plan or
  else on another plan of the product. When that cart has more than one unit, for
  example to reach the store's minimum product amount, the page says from how many.
- The first-order discount appears only while the quote gives it to a new buyer. Its
  percentage is what the cart takes off the subscription price beside it. Before, the
  page showed the percentage of `owned/quote.config.ts`, also after an operator had
  withdrawn the offer. A preview without a database does not show it.
- An offer is left out when the quote refuses it, for example after an operator
  stops new subscriptions or when an introductory offer is outside its dates.
- `InStock` means that checkout can reserve the linked quantity.
- When the stock cannot be read, the page keeps its price and publishes no offer.
  When the quote of one purchase mode cannot be read, only that offer is left out.
  The host log then says `starter_dependency_unavailable: storefront.catalogue, offers`.
- The catalogue of a tax-exclusive store keeps its configured prices.

Migration: run `./lifecycle upgrade --to <version>`, then `./lifecycle up`. No
database step is required. Five changes are in the
store's own `owned/client/src`, so an existing store adds them itself;
`templates/owned-client/unit/src` shows them. Until then its product page keeps the
percentage of the configuration, also when no buyer gets that discount any more:

- In `storefront-views.tsx`, the main button on the home and catalogue pages takes
  its link from `purchaseHref` in `@starter/shared/cart-draft`.
- In `storefront-views.tsx`, the product page disables its button when every offer
  is `OutOfStock`.
- In `storefront-views.tsx`, the product page takes the first-order discount from
  `firstOrderPercent` of the subscription offer, and not from `config.quote.acquisition`.
- In `storefront-views.tsx`, the product page shows `units` of an offer, and `UnitPrice`
  takes the price of the page's offer. Without an offer it asks the quote as before.
- In `main.tsx`, a product link and the browser's Back to a product load the page
  from the host, which reads the price and the stock at that moment.

Check your own code if it reads `availability` from `offersBySku`. Only a product
page publishes offers, and only those of the product that it shows. Every other
offer in the page state, such as those on the home and catalogue pages, keeps its
price and link and has no `availability`, although the type `ProductOfferFacts`
promises one. The starter's type `PageOffer` adds the optional `units` and
`firstOrderPercent`.

On those other pages the configuration decides which plan an offer shows. A
product that has only another plan than the one its introductory offer continues
on has no subscription entry there, also after an operator ended that offer. A
client that still opens a product without loading its page then shows no
subscription price; the change to `main.tsx` above avoids that.

A signed-in customer who opens the starter's payment page without the payment
link while the payment settles no longer sees the payment form again. The page
says that the payment is being confirmed and then shows the paid order. A payment
read that is refused while the buyer's payment action is running no longer
discards the answer of that action.

Migration: Upgrading replaces the managed starter files. If you customized
`shared/checkout-flow.ts`, reconcile it. No database, policy or installation
step is required.

A store that adds tax on top now writes to the customer once when a renewal payment is declined. Before, the delivery stopped without a word, and the account said "Contact the store", although an operator cannot settle it. The mail and the account now say what helps. After a temporary refusal the customer can pause, and the next delivery after the pause is charged to the same card. In every other case, such as an expired card, the customer cancels and orders again with another card, at the price of that day. After the upgrade, only declines of the last 72 hours get the mail.

A buyer now starts with empty contact fields. The starter's checkout, sign-in,
partner and acquisition forms no longer arrive filled in with a demo name, a
Polish phone number, an example address and, in the United States, the state of
New York. The fixture preview still fills in those fictional values.

On a database host, a store with separate sales tax now calculates tax only for
the buyer's own address. Until street, city, state and postal code are all
given, `offer.validate` returns the same estimate as without a state: no tax
amount, a `quoteAcceptance` of `null`, and `tax_calculated_at_address` in `quoteView`.
The checkout page then says that tax follows the address. Before, a state alone
was enough, and the host filled the missing parts with an example address in
New York. The buyer gets no new field or step.

Migration: Existing stores need no change to `owned/` files. A browser test that
submits one of these pages on a database host must now type the buyer's details,
as a buyer does. A client that asked `offer.validate` for tax with a state only
must now send the whole address.

The confirmation of a new subscription now names the charge that the store will make: the next amount with its delivery cost and planned date, and for a starter pack the amount from the third delivery. Before, it could name a regular amount that no longer applied, and "0" when the start of the subscription was not complete. The confirmation now waits for the renewal terms, and `./lifecycle care` counts the waiting ones in `messages.waitingForTerms`. When there is no certain amount, for example while the subscription is paused, the mail points to the account instead.

A confirmation that was refused before the provider got it, for example because the test recipient was not approved, is now corrected and sent when its facts change. Confirmations that were already sent are not corrected. If you had test buyers, tell them the right amount yourself.

A guest whose payment settles while the starter's payment page is checking its
status now sees the paid order. The page used to say that the recovery link was
unavailable until the buyer reloaded it. While a captured payment waits for its
order, the page says that the payment is being confirmed and that the order
confirmation follows by e-mail.

Migration: Upgrading replaces the managed starter files. If you customized
`shared/checkout-flow.ts`, `shared/checkout-browser.ts`, `shared/limits.ts` or
`client/pages/checkout-completion-page.ts`, reconcile them. An owned client
created earlier keeps working. To show the new text there, render the
`confirming` attempt view as the `payment-status.tsx` template now does.
No database, policy or installation step is required.

The starter's invoice page shows the type of a correction or a replacement, a
separate document number, the date and the total of each invoice document. A
date in the ISO form, which PostgreSQL writes by default, appears in the language of
the page. Any other date text is shown as received, and so is every date in a store
with `demoDiagnostics: true`. Existing stores need no change to `owned/` files.

The recurring jobs of the starter now act only for their own store. Both demos accepted the same database, so the worker or a command of one demo could charge the subscriptions of the other one, sign its order mail and post its sales. Now `renewal`, `care` and `checkout-recovery` leave the subscriptions, mail and tax posting of another demo to that demo's own worker, and do their own work as before. The ownership notes of the starter list what two demos in one database still share.

`./lifecycle up` now refuses to add a second demo to a database, before the migrations, and names the installed one. If you started your store with `--configuration`, pass it at each start. A database that already has both demos still upgrades. A host works for one demo, so run the jobs of the other one with its `--configuration`, or start a host for it.

A database with one store works as before. Receipts that the wrong demo already signed are not sent again. For a new second demo, use a separate directory with its own project name and port.

The starter can hold its recurring jobs after a restore. A restored database does not know what happened after its backup, so its jobs could charge a renewal that was already paid, or a customer who had cancelled. While the jobs are held, no renewal, automatic resume, reminder, order mail or recurring tax posting runs. The jobs of the worker, the commands and an authenticated `/api/cron/<instanceKey>` call answer `starter_jobs_held`, except a checkout recovery that the configuration switches off. The shop still sells and takes payment events.

`./lifecycle jobs` shows what waits and what the release would charge. `./lifecycle jobs release <held-since>` releases the jobs. It refuses while a database that a restore put aside shows that a customer could be charged wrongly here, or was erased. A subscription that you cancel, or pause without an end, no longer stops it. See “Release held recurring jobs” in the background jobs guide.

No store is held after an upgrade, and a store that was never restored works as before. The first `./lifecycle up` after the upgrade replaces the database container once, with the same data, because its login rules changed.

A starter store now keeps the stock count that an operator records before a
product's first order. Before, the first checkout of a product that the installer
had not recorded wrote the quantity of `owned/store.config.ts` over that count. The
store then refused goods that were on the shelf, or sold goods that were gone.

- `purchase.stock.quantities` is only a first value. Checkout and
  `./lifecycle up` record it for a product that has no stock row yet, and never
  write over a row.
- `./lifecycle up` now records every product in `purchase.stock.quantities`,
  also one that is not in `subscriptionEditing.catalogue`.
- A changed `purchase.stock` no longer stops checkout with
  `starter_command_conflict` after a product's first order. The store sells what the
  stock row says, and **Record stock** changes that.
- `./lifecycle up` still refuses the change for a product that it installed, if the
  first stock record came from this setting: keep the old values there. It ignores
  the change for every other product with a stock row.

Migration: run `./lifecycle upgrade --to <version>`, then `./lifecycle up`, which
records the configured quantity of each product without a stock row. No database step
is required. If an operator counted a product before its first order, record its stock
again once after that, because the old count may be lost.

A stock count can still be lost in one case: a product was activated with
`./lifecycle catalogue apply` or as an advanced draft, nobody counted it, no
`./lifecycle up` has run since it was added to `purchase.stock.quantities`, and the
count is saved at the very moment of its first order.

A paid starter subscription that starts after its first renewal date is no
longer charged again at once. This could happen after a very late payment event
or a late `repair-activation`. The first renewal now counts from the day the
subscription starts, also when its date is less than an hour ahead. The starter
checks this just before it saves the start. If the save does not follow within a
minute, the database cancels that start and it can be tried again. A later date
does not move, and a repeated payment event does not move the date of a running
subscription. In an order with several delivery intervals, only the
subscriptions with such a date move.

Known limit: if the database itself hangs for about an hour while it commits the
start, the renewal date can pass in that time. The next renewal run can then
charge the buyer at once. A check of the date just before the charge will close
this in a following change.

The 1.17.0 upgrade guide says not to deliver a payment event again after the
first renewal date. With this version you can, while the payment method is valid.

The `subscription.activated` event keeps the original date in its payload. Read
the date from the subscription.

Migration: No database step is required. `./lifecycle upgrade --to <version>`
delivers the changed `host/` files. If your application calls `activateNativePurchaseWithRenewal`
or `activateNativePurchaseGroups` itself, it is not changed: check the first
renewal date in your own host.

One buyer whose subscription mail always fails no longer holds back the mail of the other buyers. A notice that could not leave the store, for example because the test recipient was not approved, is no longer dropped after six tries in about 30 minutes: the store tries it once a day for up to 30 days, as long as it is still true. A mail that the provider may already have is not sent again.

An open order in the starter now keeps its original contact in the database. The
language, the shop address and the address of the buyer's checkout were known only
to a private file in the container, so every new container, for example after a
changed setting and `./lifecycle up`, lost them. Reminders in `test` mode then
failed again and again, reminders in `capture` mode could name the default local
address instead of the shop's own, and a buyer with an expired order got no new
price. The order now stores the language, the shop address and a digest of the
buyer's address, never the address itself.

A mail with a payment link goes only to the address of the original checkout. If
that address is unknown or has changed, the mail is not sent, and the message
history shows `starter_checkout_mail_contact_missing` or
`starter_checkout_mail_contact_changed`. The same rule holds in `test` and in
`capture` mode. A mailed link that a buyer or an operator requests is refused with
the same code before it ends the earlier links. An operator can still copy a link
while the order is unpaid and not expired. For an expired order that can get no new
price, a copied link is refused too.
Order mail without a link, renewal receipts and subscription notices are sent as
before, with one exception. For an erased customer all order mail is now held, also
when the address did not change.

A signed-in customer whose account address contains capital letters now also gets
reminders and a new price. Both were always refused.

Migration: No database step is required. `./lifecycle upgrade --to <version>`
delivers the changed files. The upgrade replaces the container, so an unpaid order
from before the upgrade loses its private file one last time, unless the store keeps
that folder on a volume. Such an order gets no reminder afterwards. An operator can
copy a link for it until it expires. After that the buyer places a new order. A store with its own personal
data registry adds `createOrderContactPrivacyContributor()` from
`host/order-mail.ts`, so that an erasure also removes the digest.

A new starter store now gives the operator and the customer a working panel
right after `./lifecycle up`. `./lifecycle operator <e-mail>` creates the first
administrator together with the roster entries for order notes, holds and support
reads. `./lifecycle sign-in-code <e-mail>` shows the newest valid sign-in code or
token from the private demonstration mailbox. The operator page shows one
sign-in form, and its tools appear only after sign-in.

The operator can record a stock count in **Settings** and while putting a new
product on sale; the new `operator.stockCount` operation writes it. Before, a new
product could not go on sale without a warehouse sync. The package editor can
raise a quantity when the current package is below the minimum. The reschedule
dialog names the dates the store accepts. A signed-out account page explains
how to sign in instead of showing failed reads. Orders come before the
subscription, and each order links to its details and delivery. The first order
mail names the account page. Guests still buy without signing in.

When a request fails unexpectedly, the host now writes the operation, the kind
of error and its code to its log, beside the 503 `starter_dependency_unavailable`
answer. The line leaves out free text, which can quote customer data.

Migration: none for a new store. An existing extraction receives the changes
with the managed files. Its owned `owned/copy.ts` keeps its own sign-in text;
replace the mailbox command there with `./lifecycle sign-in-code <e-mail>`.

A starter operator can now prepare the first parcel of a paid order, also of a
renewal, and record its delivery without a carrier integration. When a subscription renewal waits
for an order that will never be sent, the operator can release it with a
recorded reason. A repeated request returns its first answer and does not
release a renewal that is held later. Before, a starter store with delivery alignment could not
clear either wait. A prepared parcel of a subscription order cannot be
cancelled, because the starter cannot replace it.

Migration: The local installer registers the fulfillment port
`starter-manual` on the next `./lifecycle up`. A store that sets
`purchase.deliveryAlignment` to `auto_align` now sells new subscriptions only
while `public.fulfillment_ports` has a routable port. In a database that the
local installer does not manage, register the port of your own fulfillment
before the upgrade.

A declined subscription renewal is now tried again when the starter uses a real payment provider. Before, the renewal job sent no second payment, and the payment link in the customer's message refused every customer. Only a temporary refusal is tried again by itself, while the customer's permission for renewal charges stands, and a store that adds sales tax on top does not try the payment again.

Before each retry the job cancels every earlier payment of that renewal at the provider and reads it back. It sends a new payment only if each earlier one is cancelled with nothing collected, in the same account and mode, for the same amount. If not, the renewal waits, and `renewal --diagnostics` shows the reason and the next step. The customer can also confirm the mailed link, and the next run then charges the saved card. The link now lives as long as the retry that it can start, and an older page says that a newer link was sent.

New optional setting: `renewal.retryMaxAgeHours` (72 when it is absent). A payment provider charges no retry that is later than this.

To cancel a payment that the card issuer declined in the direct reply, the starter now keeps the ID of that payment from the provider's error. For this reason two tests of the provider connection expect one more field. The ID must have the form of a payment ID, it is stored only with the payment attempt, and nothing else of the error is kept.

If a reply is lost after a retry was sent, the provider's signed event or the store's own question to the provider ends the renewal once. Until then the operator panel shows the renewal under Exceptions, and the background worker counts it. For a retry that is too late, or whose confirmation ended, an operator can send a new payment link.

If the renewal job stops right after it recorded a decline, the next run now opens the missing recovery case, and the customer gets the one message. If the job starts again only after the payment link of that message would have ended, no message goes out, and an operator sends a new link.

A renewal with an expired card now counts as declined, so the customer gets the message. Before, the starter knew only two codes of the provider and kept every other refusal as an unknown result. It now accepts each code that its own list of issuer declines names. A code outside that list still stays unknown.

The starter still supplies no card replacement. If your store connected its own (`ownedCardSetup`), the customer can now also replace the card while a declined renewal waits for its next payment. That payment and all later renewals then use the new card. The payment link says when the saved card was refused for good, instead of offering to confirm it again.

A customer whose card was refused for good now reads in the messages, on the payment page and in the account what works in every store: cancel the subscription and place a new order with another card.

An operator can now send another payment link after the customer confirmed the first one and the payment was declined again. While a confirmation waits for the next run, the panel says so and offers no new link. An operator can now also send a new payment link to a buyer who never signed in. This needs the new migration of `@openlup/platform`.

Not covered yet: paying the open renewal with another card in a store without card replacement, renewals that were declined before this upgrade, and payment adapters that cannot cancel a payment. See the limits page of the guide. If you changed `runScheduledRenewal` or the recovery handler in your store, compare your copy with the new files.

`./lifecycle up` now accepts a starter store that lists a product in
`offer.products` after publishing it. The installer leaves the published product
as it is, with its price and any recorded stock. Before, it stopped with
`starter_installation_failed`, because the SKU already existed.

Migration: No database step is required. `./lifecycle upgrade --to <version>`
delivers the changed file.

The starter checkout records a quote acceptance only when the purchase needs
one and the host verified it. In a store with tax-inclusive prices,
`checkout.create` ignores `quoteAcceptance` on a purchase that needs none, also
when the request is repeated.

Migration: No action is required. Update the starter host. Existing orders stay
unchanged.

The starter quotes prices, boxes, discounts and subscription changes at the
database time. When the application clock differed from PostgreSQL, a newly
priced product could not be bought. An ended or not yet started automatic
discount could be charged. A subscription change could keep a price that was
not in effect.

The tax date of a new quote is the earlier of the database and application
times, so tax can be posted after payment when the application clock is behind.
`observedAt` and `validUntil` of an introductory offer still follow the
application clock in the host answer. Do not compare them with the start or end of the offer.

The cart and the checkout now give an offer its own lifetime on the buyer's device,
also when the clock of that device is wrong. Before, a clock that was ahead made a
fresh offer unusable, and a clock that was behind showed an ended offer as valid.
A slow answer does not make an offer live longer. Tax-exclusive offers with a time
limit now also return `observedAt`, the database time that judges their end.

Accept the managed host, `shared` and client files together. A client that uses the
starter's `shared/transport.ts` gets `validUntil` already converted and must not convert
it again. If your client sends its own requests, follow the `observedAt` rule in
"Quote prices". No installed policy change is required.
A quote now fails when PostgreSQL cannot return its time. Subscription changes
saved while the clocks differed keep their stored price. Review them if a
planned price or discount changed during that time.

A starter can now send order mail through a ready test sender with one owned
setting and no adapter code. Set `testEmailProvider` in
`owned/email-transport.ts` to the import of a `@openlup/platform/communications/`
entry that exports `createTestEmailSender`. The existing `OPENLUP_EMAIL_*`
settings supply the sender address, the one approved recipient and the key.

A missing sender address or key keeps the codes `invalid_sender` and
`missing_credential`, and queued mail waits. Two codes are new:
`provider_settings_invalid` names a setting that the sender refuses, and
`provider_unavailable` means that the setting loads no ready sender.

An owned file from an earlier release keeps working. Add the setting to it to use
a ready sender. Test mode still reaches only the approved recipient, there is no
live mode, and the sender has not been qualified against a real provider account.

**Record stock** in the starter makes the new count valid for sales. Units that
leave the stock now stay out of the sale budget until a count that covers them is
confirmed. The form did not confirm it, so a product stayed sold out after its last
unit left, whatever the operator entered.

- The count is recorded and confirmed in one transaction.
- The form shows the last count, what may still be sold of it, and when units last
  left. If units leave or another operator records a count before the save,
  `operator_stock_count_outdated` asks for a new count and changes nothing.
- A repeat of the same request confirms nothing that left later.
- `operator.catalogStockList` returns `basis`, `movedAt` and `allocation.sellable`
  for each SKU. `operator.stockCount` accepts that `basis`. A caller without it can
  record a count only while no unit of the SKU has left the stock.

Migration: run `./lifecycle upgrade --to <version>`, then `./lifecycle up`. Code of
your own that calls `operator.stockCount` must send the `basis` it read.

The buyer now gets one mail for every refund that settled. Before, a refund through the payment simulator and a refund of a part of an order sent none. The mail is queued together with the refund: for the simulator at once, for a payment provider when its signed event arrives, also when you refund in the provider's dashboard. A refund of a part names its own amount. The one that completes the order names the total. A pending or refused refund and one that was only recorded send nothing, and refunds from before the upgrade get no mail.

If your own adapter calls `enqueuePartialRefund`, you can keep the call. It returns the event that the store has already queued for that refund. It does not recognize several refunds that one provider event confirmed together.

A renewal payment in the starter now ends by itself, without a second charge. When no event comes, when the run stops, or when the store lost the payment's reference, the renewal job asks the payment provider. It asks after one minute at first and at most six hours apart, and it records the answer.

- Paid: the renewal is paid, also when the store had recorded a refusal. The waiting retry and the open payment links end.
- Refused: the same case, message and retry rule as after the provider's event, also when the provider names no cause. Only a temporary refusal gets a retry date. A refusal code that the starter does not know is no answer: the renewal waits for the signed event or a person.
- Never received: the provider's complete list of the customer's payments does not have it. Only then the next retry charges.
- Collected twice: one payment is booked, and the other goes back to the customer once. The operator panel shows it until the money is back. A refund or dispute of that payment changes nothing about the paid order.
- Not known: the store cannot prove that a collected payment is a second one, for example because the payment adapter cannot list payments. The store then returns nothing, and the panel asks an operator to check whether the customer paid twice.

A renewal with sales tax on top keeps its rule: after a refusal it is never tried again, and the customer gets the one message about it. That now also happens when the store learns the refusal from the provider later.

After a restore, the store asks the provider about its open payments also while the recurring jobs are held. `./lifecycle jobs` lists them as `paymentsWithoutResult`, and the release waits for their results with `starter_jobs_release_payments_open`. A payment that was declined after the backup gets no automatic retry after the release. The guide needs no step at the provider for it any more. A held or switched-off store also answers that it is held or off when its payment connection cannot start.

The bank adapter cannot list or return payments. When the store lost the reference and no event came for 72 hours, the customer gets a message with a payment link. It says not to pay again if the bank shows the earlier payment. If both arrive, the operator panel shows the second one, and a person returns it at the bank. A renewal with sales tax on top gets no such message. It stays open in the panel until its event comes or the provider gives an answer.

`./lifecycle renewal-result` stays for a person who does not want to wait. It reads one payment at the provider and never charges. The amount, the currency and the account must match, and the provider must name the store's payment ID, unless the store saved this reference already.

A refund, a cancellation or a tax call that failed once can now be sent again by the same worker. Before, its connection refused every repeat until a restart. A charge is still never sent again.

If your store has its own copy of `host/provider-transport.ts`, add `listCustomerPaymentIntents` to its client. Without it, a payment whose reference was lost waits for its event or for the 72 hours. Take over the new rule for repeated calls too. Without it, a refund that failed once waits for a restart of the worker.

A starter store starts again after its operator changed the price of a product
that the store was installed with. Before, the next `./lifecycle up` refused
with `starter_price_seed_conflict` and the store stayed down. The installer now
follows the price-change receipts from the installed price to the current one.
It never restores an earlier price, and it still refuses a price row that was
closed or altered without a receipt.

**Prices** on the operator page lists the products in the storefront for a price
change, including the installed products that have no product draft.

Migration: none. A store that already refuses to start needs only the managed
files of this release and another `./lifecycle up`.

A signed money event with a saved method but without the store's `intentRef`
failed on a table that does not exist. It now fails with
`starter_payment_intent_missing`, and the provider repeats it. An event with
the `intentRef` works as before.

Migration: No database step is required. `./lifecycle upgrade --to <version>`
delivers the changed files.

A starter store that sells only subscriptions, or only one-time purchases, now
starts its fixture preview, and its fixture and PostgreSQL storefront proofs use
only carts the store can sell. A store that sells only subscriptions runs every
scenario on its subscription cart. A store that sells only one-time purchases
leaves out the subscription scenarios, and the proof report names them.

The managed `browser/fixture-mode.spec.ts` now runs its detailed scenarios on the
demonstration store, so your products and prices no longer change their result.
It still opens every fixture address and reads a quote for both purchase modes in
your own store. Where your store does not sell a mode, it expects the documented
refusal. We ran this file in created stores that sell both modes, only
subscriptions, and only one-time purchases. The default selection links list only the
purchase modes the store sells, and use several products when the minimum order
is larger than one cart line allows. The cart that
the fixture preview restores after an empty or unsellable selection now also
reaches that minimum.

A store with
`purchase.deliveryAlignment` shows its configured products in the fixture preview;
before, every buyer page there was empty. When no cart of the configured products can
reach the minimum order, the fixture preview now refuses with
`starter_fixture_minimum_unreachable`. Before, it opened a store where every cart
was refused. Stores with `purchaseSelectionVersion: 2` or bundles are not
checked. The store itself starts as before.

Migration: If the fixture preview reports `starter_fixture_minimum_unreachable`,
lower `offer.minUnits` or the subscription minimum, raise `offer.maxUnits`, or
permit more products or quantities. Other stores need no action. In a store that
sells one purchase mode, you can remove the other mode from
`routes.selectionEntry` in `owned/storefront-proof.json`.

`./lifecycle up --brief brief.json` starts a store from one JSON file: its own
brand, products, prices, delivery intervals and mode, on its own database with
only its own products. A wrong brief is refused before anything is written, and
the same brief again changes nothing. The store gets exactly the images that were
checked, and equal images are stored once. A brand name on two lines becomes one
line in a mail subject.

Migration: No change is required. The option needs `owned/brief.ts`,
`owned/brief-store.ts` and the matching `owned/store.config.ts` of a new
extraction. A managed upgrade keeps your owned files and does not add them, so
the option is refused there with `starter_brief_owned_files_missing`. If you
merge the new `owned/copy.ts`, `owned/market.config.ts` or
`owned/store.config.ts` into your store, also add the first two files, because
the new versions import them, and `public/media/product.svg`, the picture of a
product or brand without an image.

A starter configuration now names its `mode`: `demo` or `test_store`. The
database carries the same fact, and the host, the scheduled and operator
commands, connected settings and the installer refuse a database of another
store before they write. A test store shows "Test store. No real payment is
taken." on each page and in each e-mail, and asks search engines not to index it.
A store with `mode` uses the payment simulator only. `mode: 'live'` is reserved
and refused.

Migration: No change is required. The managed upgrade leaves
`owned/store.config.ts` untouched, and a configuration with
`legal.demoOnly: true` keeps working. It is warned, not protected, until it sets
`mode`. The warning is one line on stderr that starts with `warning:` and names
`store_marker_missing` or `payment_test_key_required`. With `./lifecycle up`, it is
in the log of the application container.

Replace `legal.demoOnly: true` with `mode: 'demo'` only when the local installer
created the database and no payment adapter is mounted. An unmarked or foreign
database, a mounted adapter and `paymentRailMode: 'live'` then stop the store
instead of a warning. A configuration with both fields is refused with
`starter_configuration_invalid`. There is no supported move for other stores, and
no route from a demo database to a test store. Start a test store with its own
configuration and database.

Before you use `mode: 'test_store'`, replace the first paragraph under
"This application" in `AGENTS.md` with the text of the updated template, or add:
"The owner may deploy this store. Use only test keys. Send e-mail only to
approved test recipients. Never change `mode`. Never point the store at another
database by editing an address. Do not edit the database comment. The mode gives
no permission of its own: deploying still needs the owner's request."

A starter store that adds tax at checkout now tells the buyer in the cart when the
price of a subscription changed. Before, the cart showed the new total without a
word. The buyer refreshes the quote once, reviews it and goes on to checkout. As
before, the order is refused when its total differs from the reviewed one.

`./lifecycle proof postgres --checkout` now passes `price_changed` and
`disclosures_and_consent` in such a store. Before, it asked for a renewal notice in
the cart, which the store can give only after the address. It still requires the
notice before the order. If one of its purchase checks in the cart stops it, the
output now names the check, or says that it was a check of the page.

Migration: run `./lifecycle upgrade`. No data changes. A store with its own client
in `owned/client/src` gets the new state too. While it is shown, an earlier
`cart.tsx` calls the estimate "Total" and leaves out that tax comes later. To keep
both, pass `taxPendingAddress` from `onAnswer` to `QuoteBreakdown`, as
`templates/owned-client/unit/src/cart.tsx` does.

A starter behind a reverse proxy can count checkout, price, intake and sign-in
attempts per buyer. Before, all buyers behind the proxy shared one limit, so one
of them could stop the purchases of all. In a Compose store, set
`OPENLUP_STARTER_TRUSTED_PROXY` in `.env` to the IP address from which the proxy
connects, or to `gateway` for a proxy on the same machine. A direct host takes
`--trusted-proxy <address>`. The host then reads the last address of
`X-Forwarded-For`, and only from that proxy.

`providerBindings.requesterKey` in `owned/host-mount.ts` names the requester with
the store's own rule, also for the sign-in limits.

Migration: No change is required. Without the option the header stays ignored and
the limits count as before. The managed upgrade replaces `compose.yaml`; a store
that keeps its own copy adds `OPENLUP_STARTER_TRUSTED_PROXY` to the environment
of the `application` service before it uses the option. Before you turn it on,
let the proxy set or append `X-Forwarded-For` and keep the port on `127.0.0.1`.

The managed starter takes United States formats for saved addresses (ZIP code
and ten-digit phone) and its account page states them. A renewal's regular
price in a tax-inclusive store reads as including tax. A first-order discount
says that it applies to a first subscription only.

Migration: Upgrading replaces the managed starter files; reconcile customized
`client/pages/storefront.ts`, `client/pages/checkout-form-page.ts`,
`client/quote-acceptance.ts`, `client/live-quote.ts` and
`shared/account-client.ts`. The store-owned `owned/acquisition-policy.ts` and
`owned/copy.ts` are not replaced, so an existing store keeps its own formats and
text, and its unit tests keep passing. The managed browser journeys expect the
new formats: copy both changes to adopt them. After adopting them, a stored
phone or address in the former format must be replaced when the buyer next saves
it. No database step is required.

Pass a verified failure class to `nextRetryAttemptAt` and `shouldScheduleRetry`.
Only `soft_retryable` and `soft_retry_delayed` schedule an automatic charge.
Reconcile an uncertain outcome first. For a confirmed refusal, use
`failureClassDecision` to check customer action and method replacement.
A generic suggestion to retry cannot override a specific restriction.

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
