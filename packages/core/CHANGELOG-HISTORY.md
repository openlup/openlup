# Changelog history

Status: historical record, 2026-11-11.

Releases moved verbatim out of the packed `CHANGELOG.md`, which keeps the current release and the two previous ones.

## [1.26.0]

- Publishable on the npm `latest` dist-tag as `1.26.0`, from tag
  `openlup-core-v1.26.0`.

- Run one starter image with separate installer, web and worker roles on external PostgreSQL 16. The combined role stays the default. Configure trusted proxies, public origin and persistent storage for your host. External backup and restore support a webhook fence during recovery.
- Honor shipping fees and free delivery on US tax-exclusive quotes. Apply theme colors and expose unit prices in newly scaffolded clients. Wire staff invitations and revocation when the host uses direct PostgreSQL.
- Explain lockfile refresh after upgrade and the sandbox's initial decline. Retain failed browser runs in readiness checks, isolate scaffold tests and report suppressed codes in local capture mode.
- Keep the starter’s storefront HTTP trial opt-in. The normal host leaves it off. Use it only with a disposable local demo store and simulated payments.

Migration: Keep owned files. Plan and rehearse the upgrade before applying it, then run `./lifecycle upgrade --survival` to refresh the lockfile. Leave renewals disabled during the transition. Start separate services only after installing the database with a qualified administrator. Use a restricted login at runtime.

## [1.25.0]

- Publishable on the npm `latest` dist-tag as `1.25.0`, from tag
  `openlup-core-v1.25.0`.

- The starter worker schedules sandbox invoice issuance when enabled and skips it when an external invoice provider is mounted.
- Operators can decide return stock without a custom binding when the store explicitly declares manual stock ownership. Provider-owned stock stays with the provider.
- The first manual parcel records delivery details for later replacements on eligible orders without an existing delivery selection. Confirm replacement delivery only after the customer receives it.

- Add an optional US tax-exclusive test renewal check to the starter job. Collection stays manual unless the owner supplies the exact test rail, exclusive collection policy and current fiscal evidence.

Migration: Apply the sale and dispatch forwards and update the worker, payment ingress and tax processor together before considering opt-in. For pristine starters use the candidate `owned/settings-host.ts` and `owned/renewal.config.ts`. For customized starters keep your files and copy the `renewal.usSaleRetry` entry from the candidate settings host. Omit `usSaleRetry` or set it to false in your renewal configuration. Verify the file value with `openlup settings --app ./owned/settings-host.ts show renewal.usSaleRetry --json`. No installed policy write is required. Existing startup refusals for invalid renewal settings and missing provider bindings still apply. A missing test owner, unsupported database or absent evidence leaves declined renewals manual. Never enable this during upgrade.

## [1.24.0]

- Publishable on the npm `latest` dist-tag as `1.24.0`, from tag
  `openlup-core-v1.24.0`.

Extend `StorefrontReadinessObservation` in `@openlup/core/readiness` with optional `providers` and `readinessMeta` fields so hosts can report requested vs effective providers, recurring work, target qualification, commercial profile exclusions, digest-bound proof metadata, and sellable stock observations.

Migration: no action required; all added fields on `StorefrontReadinessObservation` are optional.

Preserve `1.23.0` brief-store `owned/` files (`owned/brief.ts`, `owned/brief-store.ts`, `owned/store.config.ts`, `owned/settings-host.ts`) across upgrades without overwriting store-owned edits. Existing `1.23.0` briefs continue to typecheck, reapply, and enforce unbound external provider refusals automatically in both full-starter and thin-skeleton (`_managed/`) layouts.

For the full starter, keep your local files during managed apply. Before running the 1.24.0 suite or using the new defaults, compare each of `owned/acquisition-policy.ts` (US EIN), `owned/brief-store.ts` (purchase modes and tax) and `owned/store.config.ts` (briefs without demo supplements) against clean 1.23.0 and 1.24.0 starters. Take the new version only for unchanged defaults. For local edits, use 1.23.0 as the three-way merge base. Resolve all conflicts and review policy and theme changes before saving any file. Keep your brief and settings. Run the starter tests and typecheck after installing the new set.

Existing brief fields remain supported. If you adopt newer brief fields (`offer.leadingMode: "subscription"`, per-product `oneTime: false`, `tax.mode: "us_exclusive_test_table"`, custom `returns`, or `operator.email`), update `storeFromBrief()` in `owned/brief-store.ts` (full starter) or the merged `storeFromBrief()` / `store.config.ts` configuration in `owned/store.config.ts` alongside `owned/policies.ts` and root `owned/brief.ts` (thin skeleton) to project them onto `StoreConfig`. To manage policies directly in PostgreSQL with `openlup settings apply`, set `policyAuthority: 'database'` in `owned/store.config.ts` and (in full-starter layouts) forward `policyAuthority: resolvePolicyAuthority(config)` from `owned/settings-host.ts`.

### Starter application (examples/neutral-store)

Unify the managed `AGENTS.md` rules block across `@openlup/core`, the adopter kit, the starter template, and the thin skeleton extractor; add a one-page goal-to-command map (`docs/guide/start/goal-to-command-map.md`) and bundled store configuration skill (`skills/openlup-configure-store/SKILL.md`); emit `.mcp.json` on starter extraction with the three read-only MCP servers (`openlup-context`, `openlup-settings`, `openlup-recipe`); print the absolute target path when `extract.mjs` writes outside the working directory; and report unmounted `storeJobs` clearly in `openlup jobs doctor`.

## [1.23.0]

- Publishable on the npm `latest` dist-tag as `1.23.0`, from tag
  `openlup-core-v1.23.0`.

### Starter application (examples/neutral-store)

Before retrying a renewal, the starter now waits if a payment adapter reports that an earlier payment can still succeed, even when the attempt failed. It also waits if the adapter returns conflicting payment, order intent, account or amount details. The same checks apply to payments discovered just before the new charge.

The starter now requires `createOwnedFulfillmentRegistry()` in `owned/fulfillment-adapter.ts` to declare `stockAuthority: 'manual'` before `operator.stockCount` can write a count or call `public.inventory_confirm_stock_count` to reopen sales. When `owned/fulfillment-adapter.ts` is absent, leaves stock ownership unmarked, or declares `stockAuthority: 'provider'`, `operator.stockCount` refuses with `operator_stock_count_authority_required` and leaves `sale_ceiling` unchanged.

First-checkout stock seeding in `host/purchase-composition.ts` now acquires the per-SKU `starter-stock:<sku>` transaction lock and re-reads `public.fulfillment_stock_current` before writing `purchase.stock.quantities[sku]`. This corrects the earlier 1.18.0 upgrade note claim that the first-checkout overwrite had already been eliminated: before this fix, a racing first checkout could still overwrite a concurrent manual `0` count (including when `sale_ceiling` was `NULL`).

Migration: If an upgraded starter store uses manual operator stock counts and keeps an older or customized `owned/fulfillment-adapter.ts`, update `createOwnedFulfillmentRegistry()` to return `{ mode: 'sandbox', registry: null, stockAuthority: 'manual' }`. If an external warehouse sync owns stock, set `stockAuthority: 'provider'` and confirm counts through that sync instead.

## [1.22.0]

- Publishable on the npm `latest` dist-tag as `1.22.0`, from tag
  `openlup-core-v1.22.0`.
- The Core runtime, contracts, and exports are unchanged from `1.21.0`. Updated bundled reader guide, `v1-22-0.md` upgrade notes, and release index.

## [1.21.0]

- Publishable on the npm `latest` dist-tag as `1.21.0`, from tag
  `openlup-core-v1.21.0`.
- The Core runtime, contracts, and exports are unchanged from `1.20.0`. Updated bundled reader guide, `v1-21-0.md` upgrade notes, and release index.

## [1.20.0]

- Publishable on the npm `latest` dist-tag as `1.20.0`, from tag
  `openlup-core-v1.20.0`.

## [1.19.0]

- Publishable on the npm `latest` dist-tag as `1.19.0`, from tag
  `openlup-core-v1.19.0`.

### Raise minimum Node.js runtime to >=24.22.1 (security-hardening)

- Raise the minimum supported Node.js runtime in `@openlup/core` `engines.node` to `>=24.22.1` under `SECURITY.md`'s `security-hardening` exception, update the starter container image pin to `node:24.24.0-bookworm-slim` (bundling npm `11.21.3`), and enforce full `major.minor.patch` `engines.node` minimums in `openlup-context doctor`.

Migration: Previously `@openlup/core` declared `engines.node: ">=24"` (admitting Node `24.0.0` through `24.22.0`). This release narrows `engines.node` to `>=24.22.1` under `SECURITY.md` (`security-hardening`) and rejects earlier Node `24.x` runtimes in `openlup-context doctor`. Before installing or upgrading to this release, upgrade local, CI, and production Node.js runtimes to `>=24.22.1` (`24.24.0` recommended).

### Inspect and change delivery protection in the local starter

Upgrade the managed lifecycle and installation files together. For a pristine
`owned/settings-host.ts`, take the target copy. For a customized file, retain
your declarations and copy the command hint into the effect of
`purchase.deliveryAlignment` if registered. Older help text still works.
In the upgraded starter, run the settings script with `check` and rebuild with `./lifecycle up`. No new
startup refusal or database change is required. Inspect the running store
with `./lifecycle delivery --configuration supplements`, substituting your
configuration ID. Preview and explicitly apply only an intended mode change.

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

## [1.15.0]

- Publishable on the npm `latest` dist-tag as `1.15.0`, from tag
  `openlup-core-v1.15.0`.

Installed context search recognizes more English and Polish terms for
renewal intervals, payment retries, late deliveries, acquisition offers,
sandbox activation recovery and refund reconciliation.

## [1.14.0]

- Publishable on the npm `latest` dist-tag as `1.14.0`, from tag
  `openlup-core-v1.14.0`.

Add the Background jobs how-to guide and generated Jobs catalogue in `@openlup/core` (`docs/guide/how-to/operate/background-jobs.md` and `jobs-catalogue.md`), covering domain builders, `composeStoreJobs`, `self_fenced` vs `outer_lease` ownership, `outbox-dispatch` `requiredEffects`, clock quantization, SQL readiness windows, and `openlup jobs` CLI discovery. Existing guides and templates keep their existing anchors while adding cross-links.

Run `openlup-context mcp --checkout-report checkout-report.json` to read the
requirements, limitations and findings from a checkout verification saved in
the application root. The
optional tool reads the snapshot once. Refresh it after changes. Existing MCP
clients keep their original tools unless the flag is supplied.

- Extend `@openlup/core/platform-runtime` additively with `@experimental` `PlatformJobClaim` runtime configuration metadata (`runtimeConfig`, `configRevision`, `overrideExpiresAt`) and `PlatformJobClaimOptions` (`overridePause`) on `JobLeasePort.claimJobRun` while leaving all existing 1.x signatures unchanged.

Document cross-device saved carts (`offer.savedCartDays` / `account.cart`) and opt-in independent renewal intervals (`offer.independentRenewals` / `renewalSchedule.groups`) in the reader guide, update single-plan mixed-cart prose, and expand `openlup-context` Polish/English search vocabulary for background jobs, renewal groups, and saved carts.

Migration: None required.

### Starter application (examples/neutral-store)

### Save a selection across devices

The managed starter cart can compare, save and load a signed-in customer's
selection.

Migration: Existing installations stay local by default. To enable it, follow
“Save a cart across devices” in the starter customization guide. Install
the separate host table, supply `providerBindings.savedCartPool` and set
`offer.savedCartDays`. Upgrades preserve owned files. Copy the
`offer.savedCartDays` entry from a clean starter into your
settings host in the owned directory. Owned clients need their own comparison and
session handling. Set the value to zero to disable the feature. Payment
continuation still uses the original order.

The native sandbox starter can collect one payment for products with
different renewal intervals. Each interval has its own subscription after
the first shared delivery.

Migration: Follow “Offer separate renewal intervals” in the starter
customization guide. Apply the three purchase group migrations before
upgrading hosts and workers. Copy the new setting descriptor into the
owned settings host and update any owned cart and review components
before enabling `offer.independentRenewals`. The default remains one plan.

### Review renewal terms before placing a subscription

Fresh subscription orders require the reviewed notice even without a promotion.
The database host refuses missing or changed disclosures before creating the order.
Keep the original submission and key when recovering an existing order.
A v1 cart still has a single purchase mode. Remove per-line plan, mode, cadence
or bundle fields before asking for a new quote.

Upgrade the managed host, shared client and clean templates together. A managed
store picks up the new review automatically. For a copied client, generate a
clean client in a separate candidate installation with `./lifecycle scaffold client`.
Compare its `owned/client/src` with your own. Replace unchanged copies and merge
local changes to `main`, `entry-server`, `storefront-views`, `cart`, `configurator`,
`checkout` and `payment-status` manually. Keep your brand, cart storage and
purchase keys. The upgrade preserves existing owned files. An old view can
still start but fail when it tries to place a new subscription.

Follow [Present a subscription](docs/guide/how-to/build/own-the-client.md#present-a-subscription-before-placing-the-order).
Run the starter’s `typecheck` and `test` scripts and both storefront proofs. Check the first,
second and regular payments in your own locale. If the order is paid and
activation is pending, continue reading that order. After an interruption
the operator can [repair a paid sandbox subscription](docs/guide/concepts/checkout.md#repair-a-paid-sandbox-subscription).
Never resubmit the payment. Expired v2 orders require a new checkout review
after confirming that payment did not settle.
No new installation policy is required.

### Test a mixed purchase locally

The opt-in starter offer setting `purchaseSelectionVersion: 2` accepts
keyed lines with independent purchase modes and one plan for the recurring
items. Apply the purchase selection migration before opting in. Use a fresh
tax-inclusive sandbox without an introductory campaign for the mixed demo.
Removing the setting closes new v2 purchases while preserving accepted
orders and recurring terms. See [Try two purchase modes](docs/guide/concepts/checkout.md#try-two-purchase-modes-in-one-sandbox-order).

### Offer fixed or configurable boxes

Enable v2 selections and add `offer.bundleOffers` to a tax-inclusive sandbox
after upgrading the host and workers. A copied React client can compare
`cart.tsx` and `storefront-views.tsx` with a clean client scaffold.
When upgrading an existing store, compare the new entry for
`offer.bundleSales` in a clean `owned/settings-host.ts` with your own.
The managed editor supports a confirmed change to the next eligible box.
Keep the cards and set `offer.bundleSales` to `false` to stop new sales.
See [Sell a virtual bundle](docs/guide/how-to/build/bundles.md#sell-a-virtual-bundle).

## [1.13.0]

- Publishable on the npm `latest` dist-tag as `1.13.0`, from tag
  `openlup-core-v1.13.0`.
- Updated the reader guide and starter documentation (`migrate-to-storefront-skeleton.md`, `customize-the-starter.md`, `concepts/subscriptions.md`, `upgrade/database-migrations.md`, and `upgrade/v1-13-0.md`, plus monorepo `docs/platform/` guides) for the thin storefront skeleton layout and `renewal.enabled` starter settings discovery. No `@openlup/core` runtime export or SQL schema change.

### Starter application (examples/neutral-store)

- Added the thin storefront skeleton layout (`./lifecycle scaffold skeleton`) with 8 consolidated `owned/` modules, pre-scaffolded React + Vite + SSR `owned/client/`, `_managed/` runtime isolation, complete typed operations, and wired ESLint guardrails in `verify`, plus buyer-flow, quote/consent, tax-pending, ROSCA disclosure server verification, `providerBindings`, and `--serve-single-port` fixes (`FE-FIX-R`).
- Added the `examples/neutral-store/release-inputs/openlup-core-v1.12.0/` carrier pair (retained alongside `1.7.0–1.11.0`) and enforced prior-pair retention in `bumpSet`.
- Expose the starter's existing sandbox renewal switch as `renewal.enabled`
  through its owned settings bindings and the starter settings catalogue.
  New and upgraded stores retain their existing renewal default and policy.

Migration: In an upgraded starter, copy the `renewal.enabled` entry from the
matching starter's `owned/settings-host.ts` into the `entries` registry, beside
`renewal.retryBackoffHours`. Apply just the new entry to a customized host and
keep a compatible entry you already own. Verify it through the starter settings catalogue. A missing entry returns
`commerce_setting_unknown`. A non-boolean value fails the settings check.
The binding reads the existing `owned/renewal.config.ts` value. No installed
policy or provider changes are required. No `@openlup/core` code changes required.

## [1.12.0]

- Publishable on the npm `latest` dist-tag as `1.12.0`, from tag
  `openlup-core-v1.12.0`.

- Updated the reader guide (`configure-settings.md`, `settings-catalogue.md`, `cli.md`, `maturity.md`, `adopt-from-npm.md`, `customize-the-starter.md`, `resume-checkout-in-the-browser.md`) for `openlup settings diff`, CLI-only `openlup settings apply`, `defineAppSetting`/`bindInstalledSettings`, promoted `@openlup/platform/storefront` and `@openlup/platform/marketing` exports, and the starter's `owned` `package.json` and host provider-slot layout. No `@openlup/core` runtime export or schema change.

Migration: None for `@openlup/core` imports. Starters upgraded from `1.11.0` move `package.json` to `owned` ownership and gain the host provider slot and installed-settings bindings (`examples/neutral-store/owned/settings-host.ts`).

## [1.11.0]

- Publishable on the npm `latest` dist-tag as `1.11.0`, from tag
  `openlup-core-v1.11.0`.

- The reader guide's managed-SQL restore runbook
  (`how-to/operate/run-managed-sql-on-plain-postgresql.md`) now drives the
  restore through libpq service names (`SOURCE_SERVICE`, `TARGET_SERVICE`)
  instead of connection URLs, runs as one fail-closed Bash script, and adds a
  pre-fence database property check, a writer fence, a source Auth ledger
  admission checked against the pinned Auth image's `migrationVersions`, a
  discard rule for failures after the first target write, and the procedures
  "Qualify an Auth image" and "Rehearse a collation version change". A restore
  may declare one ordered `COLLATION_VERSION_DELTA` and target-provided
  extensions; both are admitted by the repository's restore checks, which are
  not shipped in the npm packages. The runbook also documents how the fenced
  restore treats provider settings and routine bodies: the source profile pins
  provider settings by role, scope, name and value, and a pinned row is dropped
  or translated to an exact replacement (including the legacy `"$user"`
  search path); a restored setting outside the setting value grammar refuses unless the
  adopter role map lists it in `deferredSettings`, which are applied after
  verify and checked with an acceptance query; `routineExceptions` waive named
  rules for one routine pinned by its definition digest; the routine scanner
  admits `DO` only as an `ON CONFLICT` action and `set_config` only with a
  custom placeholder name; and every refusal names its object and rule, and for
  a routine its definition digest, without printing a setting value. The
  runbook also states how the fenced restore classifies provider-side objects
  by exact source-profile pins (excluded extension roots and members,
  bootstrap-owned `pg_trgm`, event-trigger handlers, grants to excluded
  provider roles, the provider-owner translation of a schema, provider role
  attributes and memberships), translates a `BYPASSRLS` role only when the
  source profile says so and creates the exact `openlup_bypass_<role>`
  policy itself on a table the provider owner owns while refusing on a table
  an adopter role owns, admits composite types, view `WITH (...)` options and
  constraint triggers in the form `pg_dump` 17 writes, and states the
  `cloudsql` grantor and metadata rules. It adds the bypass check to run after
  every Auth upgrade on the target.
- The reader guide documents the account timeline anchors and fixture states
  (`reference/storefront-scenarios.md`, anchor label tables in
  `how-to/build/resume-checkout-in-the-browser.md`) and lists the new
  experimental storefront symbols in `reference/maturity.md`.
- Starter application (`examples/neutral-store`): serves owned account, sign-in,
  repair and terms views, keeps managed account sub-routes intact, preserves the
  `noindex` header on account sub-routes, scopes fixture save-offer and timeline
  events to the timeline query, treats home and account paths as exact across
  locales, aligns the scaffold's auth and order hooks with support for
  multiple subscriptions, renders localized subscription offer prices on the
  server-rendered product page and in the browser product view consistently with
  `evaluateOffer` (the home and catalogue server renders carry the same offers
  in the hydration state), renders a buyer-clean checkout summary and payment status (localized product names and a human-readable order reference instead of raw SKUs and attempt payloads, and no internal codes shown to the buyer while `data-refusal-code` keeps the semantic diagnostic), adds a fixture-preview state navigation bar, and hardens the `#root` hydration injection. `how-to/build/own-the-client.md` now lists the scaffolded
  storefront modules and which routes are server-rendered.

Migration: None for installed packages. An operator following the restore
runbook should create `pg_service.conf` entries for the source and the target
and follow the updated steps; the earlier URL-based commands are replaced. A
starter application takes the changed files through the usual managed-file
upgrade described in the starter ownership guide.

## [1.10.0]

- Publishable on the npm `latest` dist-tag as `1.10.0`, from tag
  `openlup-core-v1.10.0`.

### Added

- OpenLup source checkouts can use `openlup-context repo` to locate current repository code, tests, SQL and documentation. Experimental hybrid lookup uses an explicitly prepared local cache.

## [1.9.0]

- Publishable on the npm `latest` dist-tag as `1.9.0`, from tag
  `openlup-core-v1.9.0`.
- `@openlup/core/payment`: fail closed with `amount_mismatch` on amountless
  `payment.refunded` events (`amountMinor === undefined`).
- `openlup-context`: improved guide ranking, exact public symbol lookup, and
  opt-in navigation from guide sections to installed source (`--package-code`).
- Reader guide: document the 3-tier provider recipe architecture, `--registry
  official` verification, and `openlup recipe` CLI/MCP workflow in
  `docs/guide/how-to/extend/provider-recipes.md`, and fold browser checkout-flow
  guidance into `docs/guide/how-to/build/resume-checkout-in-the-browser.md`.

### Starter application (examples/neutral-store)

Wire `ownedPaymentAdapters` into native composition, strengthen recovery lineage
and action fences (including enforcing the replacement `attemptRef` redirect
guard regardless of `methodKey`), honor all `paidStatuses` (`paid`,
`fulfillment_pending`, `fulfilled`) across `checkout-flow.ts`,
`storefront-bindings.ts`, `purchase-composition.ts`, and `checkout-recovery.ts`,
add the default buyer UI stylesheet (`src/style.css`) with review terms/subscription
disclosure and `SafeOrder` totals across payment status and recovery views,
and move maintainer source-extraction notes out of the extracted starter README.

## [1.8.0]

- Publishable on the npm `latest` dist-tag as `1.8.0`, from tag
  `openlup-core-v1.8.0`.

### Starter application (examples/neutral-store)

The starter validates the input and serialized success contracts for all managed actions at their existing authority, policy and replay boundaries. Existing store mounts can keep `parseInput`. A store can also define a mount with synchronous Zod `input` and `result` schemas. The upgrade installs the managed schema files and preserves the owned mount, operation type declarations and client files. A partial schema pair or a pair combined with `parseInput` refuses startup until the mount uses one complete form.

## [1.7.0]

- Publishable on the npm `latest` dist-tag as `1.7.0`, from tag
  `openlup-core-v1.7.0`.

### Starter application (examples/neutral-store)

The starter validates account, subscription, return and catalogue action contracts declared in `shared/operation-types.ts`. If a binding returns an invalid success, keep the command key and reread the affected state before repeating an action that can write.

- A manually declared React/Vite starter client can build, type-check and run from the single npm installation at the application root. Set `host.client.dependencyMode` to `"application"` and use the Vite commands documented in the starter guide.

Migration: Upgrade replaces pristine managed client dispatch, development scripts and the application package manifest. Reconcile customized copies with the target files and install the new root lock with `npm ci`. Keep existing owned declarations, source and isolated npm files. Application mode refuses local npm recipes or installs, missing root lock entries or installed packages, and unsupported build or development commands. Run `npm install` at the application root and commit the lockfile if a required lock entry is missing. No installed-policy step.

The starter documents quote, checkout, payment and sign-in contracts in `shared/operation-types.ts`. If an installed binding returns an invalid success, the action answers `starter_response_invalid` and the purchase client can reread authoritative state with the original command identity.

- Copy checkout, payment status and recovery with `./lifecycle scaffold client` after the application root install. The command activates the copied client for an absent or byte-pristine proof declaration. Live fixture preview labels owned checkout with the same simulated-order message as built preview.

Migration: Upgrade replaces the pristine managed scaffold, template, host and development files and removes the managed template’s npm recipe. Reconcile customized managed files with the target and retain existing owned proof, client source and isolated npm files. New copies use the root install. For edited proof files merge the printed host declaration. If activation stops after copying, follow the reported recovery paths and run fixture proof before removing them. No installed-policy step.

## [1.6.0]

- Publishable on the npm `latest` dist-tag as `1.6.0`, from tag
  `openlup-core-v1.6.0`.

`openlup-context` improves CLI argument handling and subcommand ergonomics:
`openlup-context search` now accepts `--root <dir>` and the `--` end-of-options
separator for queries starting with `-`, option parsing rejects missing or
flag-like values with actionable errors, and every subcommand provides dedicated
`--help` / `-h` output.

`@openlup/core/platform-runtime` adds optional private object-storage operations
to `BlobStoragePort`: `read?(key)`, `signedReadUrl?(key, { expiresInSeconds })`
and `signedUploadUrl?(key, { expiresInSeconds, contentType })`. Signed URL
expiry values outside `1` to `604800` seconds refuse with
`blob_signed_url_expiry_invalid`.

`BlobStoragePort.signedUploadUrl` accepts optional `noOverwrite` and
`contentLengthBytes` for atomic create-only uploads and exact PUT body length.
Adapters that offer constrained grants refuse unsupported requests before
returning a URL. Omitting both options preserves existing grants.

- `@openlup/core/readiness` adds the optional `ReadinessInput.storefront` field and its `StorefrontReadinessObservation` type. Both are experimental.
- Storefront observations can report a proof-file refusal. A retained verdict refusal identifies the scenario, tier, configuration, channel and width, since a run ID can appear in several slots.

Clarify the storefront recipes' 1.5.0 starter file floor. The fixture proof,
state-list and `mark-disposable` commands first ship in the 1.6.0 starter. If you
use an older starter, including 1.5.1, upgrade the starter first. Fixture runs
require an owned proof file. The checkout guide now refuses a local verdict
that mismatches the gate's evidence requirements and preserves an existing
purchase when its saved continuation cannot be read.

### Starter application (examples/neutral-store)

The managed checkout and account address forms mark their existing region controls with `storefrontAnchor.field.address_region`.

Migration: Run the packaged starter upgrade plan and apply steps. Pristine managed `client/pages/checkout.ts` and `client/pages/account.ts` files are replaced automatically. For customized files, reconcile the region anchor with the target files, preserve local changes separately and rerun plan and apply; conflicting managed bytes refuse the upgrade without writes. Startup refuses incomplete managed upgrades until reconciliation and apply finish. No installed policy change is required.

The managed starter shows the frozen order total and currency at embedded card confirmation. Checkout keeps unresolved purchases recoverable when a lookup finds no order or tab storage refuses writes. A fresh purchase submits its own reviewed price. Older dispatched keys keep their original request body and time-bounded restart behavior. The same-order payment control stays available if a card handoff lacks a valid total.

Migration: Run the packaged starter upgrade plan and apply steps. Pristine managed checkout, quote, and host files are replaced automatically. For customized checkout files, reconcile the amount display, continuation safety, create header and reviewed-total behavior with the target files, preserve local changes separately, then rerun plan and apply. Upgrade the client transport and native host together. Recheck create, resume and terminal start-over in the browser. The installed policy requires no changes.

- Managed browser import checks cover JS and TS module variants and follow local imports into shared code. The owned-client check reports unsupported component source and inline scripts, with repair guidance.
- Declared clients pick up the current `StoreOperationTypes` augmentation through `@starter/shared/transport`. Sandbox recovery simulation values pass the typed recovery guard. Direct startup prints mount repair guidance for collisions, invalid definitions and invalid operation namespaces.

Migration: Upgrade replaces pristine managed boundary checks, client declaration tooling, operation schemas and mount code. Reconcile local changes to those files with the installed “Own the client” guide, moving store logic into the owned client or mount. Keep `owned/client/`, `owned/operation-types.ts` and `owned/host-mount.ts` as store-owned files. Move unsupported component source into inspectable JS or TS modules and use external module scripts and explicit imports. Run the import-boundary test and root typecheck. If startup refuses a mount, apply the reported repair and rerun the starter’s `start` script. Use unique `store.*` names and an admission of `public`, `customer`, or `operator`. No installed-policy step.

- A starter client declared in `owned/storefront-proof.json` can use its own build, TypeScript project, and dependencies. The host can serve it alongside the managed storefront. Both proof tiers report which build served each observed path, and the host accepts extra resource origins through `owned/host-policy.json`.

Migration: Upgrade replaces pristine host, build, and proof scripts and installs the managed unit reader and declaration project. Reconcile customized managed scripts with those copies and keep any existing client, proof, and host policy files. A previously supplied static root may continue using its startup flag. To use the declaration, install the unit with `npm --prefix owned/client ci` and remove the static-root flag. Startup refuses missing builds, managed asset collisions, inline entry scripts, and unsupported policy directives. No installed-policy step.

`./lifecycle scaffold client` copies unstyled React checkout, payment-status and recovery views into the store, with their fixture-proof declaration and localized route prefixes.

Migration: Upgrade the managed starter files, then run `./lifecycle scaffold client` if the store has no `owned/client/`. Merge the printed declaration into any existing proof file, install the unit dependencies, and run the starter's `proof:fixture` script from the application root.

The missing checkout submit anchor control exits 1 and saves a `failed` verdict with the default adapter's `adapter_anchor_missing` finding. The run earns no proof or readiness credit.

The scaffold sends the reviewed buyer details and scope with checkout, retains a submitted card attempt across reloads, and honors the host’s existing payment action and eligible expired-link recovery. If you already copied a development version, compare your owned views with the current blocks and port the changes you need. The managed upgrade preserves your copy.

### Run the storefront proof with a supplied PostgreSQL database

- The starter can mark an empty disposable database and run the storefront
  proof against it without starting Docker. The proof checks the marker
  before issuing any other SQL and refuses a marked database with user
  relations. The proof passes a private runtime URL file to the host with
  `--database-url-file`, gives the browser proof a private owner URL file
  and can pass a prebuilt client with `--static-root`.

Migration: Upgrade replaces the pristine lifecycle, host, host argument parser,
installer, proof kit, runner, tests and proof notes. Preserve customized managed files before
restoring the predecessor bytes and retrying an upgrade that reports a
conflict. Reconcile local changes with the new proof options after applying.
Marking a database is needed only for a newly supplied disposable proof target.

- Start the Neutral Store with `--data-mode fixture` and a tax-exclusive profile
  to preview `checkout.tax_added`. Builder, cart and checkout show the quoted tax
  and payable amount. Card forms show the order's retained amounts on reload and
  retry. The preview uses a fictional 7.5 percent rate with no database or tax
  provider setup.

Migration: Run the packaged starter upgrade plan and apply steps. Apply replaces
pristine managed fixture host, quote, checkout, state-sheet and operation-map
files. If a managed file such as `shared/operation-types.ts` has local edits,
save them separately, restore the predecessor bytes, rerun plan and apply, then
reconcile your changes with the upgraded files. Keep the owned client, catalogue
and proof routes. Startup refuses an incomplete managed upgrade until apply
finishes. For `checkout.tax_added`, select an exclusive configuration listed in
the proof file and supply its one-time selection entry. An inclusive configuration
can use another fixture state. If your customized `checkoutSummary` renames or
restructures the total row, put `data-quote-payable` on the element that renders
`quote.totalMinor`. Keep the labelled tax and the quoted total visible at both
state-sheet widths, 320 and 1280 pixels. Restart with `--data-mode fixture` and recheck
the cart, checkout and state sheet. No installed policy change is required.

- Fresh fixture checkout requires the payable `expectedTotal` from the quote in either purchase mode. Invalid or stale totals are refused before an order is created. Exact retries retain their original order.

Migration: Apply the managed starter upgrade to receive the shared total check and both updated host compositions. If you customized `host/fixture-actions.ts`, save the local change, restore the predecessor bytes, then apply the upgrade and reconcile your customization with the fresh-checkout guard. Custom clients must pass the quote's displayed amount and currency. If a fixture refuses the request, use its response to correct the input or ask the buyer to accept the refreshed quote, then retry with the same checkout key. Existing database setup needs no changes.

- The starter host can open scripted checkout states and scenarios with `--data-mode fixture`. Fixture sessions use a cookie, have a subject ledger, and identify responses and pages as a fixture preview. Startup refuses credential options and accidental non-loopback exposure. The `checkout.tax_added` state requires a tax-exclusive configuration.
- Pass `--static-root <directory>` to serve another client build in fixture mode. The host inserts the fixture banner after the opening body tag. Pages where the host cannot find an opening body tag receive HTTP 500 with `starter_fixture_banner_unplaceable`.
- In every data mode the host now serves only files whose real path stays inside the static root, so a symlink that leads out of the build gets HTTP 403. Startup refuses a static root that contains the quote acceptance key, the catalogue publication password or the mounted runtime credential (`starter_host_credential_file_exposed`). `--database-url-file` must contain a PostgreSQL URL. Lifecycle commands that start the host internally do not accept `--database-url-file`. `proof postgres` accepts `--static-root` and passes it to the host it starts.
- In every data mode, `/checkout` reads the `line` and `mode` selection query parameters. When a recovery link expires, the page offers a sign-in link. For an expired order, the page links back to the cart to start over.

Migration: pristine managed files are replaced and new fixture host files are installed. If apply reports local edits, reconcile the startup and checkout changes while preserving local composition. Keep the owned storefront proof file and ensure it names the active configuration, its surface routes and the selection entries used by the scenarios. Pass `--data-mode fixture` to the starter host without credential options. Include an explicit body tag in each HTML page in a supplied client build. Replace symlinks in a client build that point outside it with the files themselves, and keep credential files outside the static root. No installed-policy step.

- Use the starter’s `proof:fixture` script (`./lifecycle proof fixture`) to prove storefront scenarios. List the fixture state catalogue with `./lifecycle preview --states --json`.
- Start the preview host on loopback with `--port 0` to let the OS choose a free port. The host prints the assigned origin and uses it for origin checks unless you supply `--public-origin`. Fixture mode also accepts `--static-root` for a built client and inserts the preview banner even when the page's `<body>` has attributes. The scripted recovery status check can advance to the order and attempt reads after an inspection finds no recoverable action.

Migration: The upgrade replaces pristine managed proof, browser and lifecycle files. If apply finds local edits, reconcile them with the updated fixture project and retain the store’s routes and selections. Keep the owned storefront proof file or add it before starting a fixture proof. Use a tax-inclusive configuration and start without database credential options. Install Chromium for this proof. No installed-policy step.

- Fixture previews price carts from the owned catalogue using the managed `host/fixture-quote.ts`. `offer.validate` returns the display amounts, a quote estimate in `quote`, `expectedTotal` with the amount and currency, and `quoteAcceptance: null`.
- Fixture quotes apply the seeded one-time bundle, honor the minimum product payable and the subscription offer's effective window, and display included VAT using the installed quote's rounding. The fixture estimate retains per-component VAT evidence.
- The full `proof:postgres` run prices both quotes at the same instant and compares line amounts, delivery amounts, discounts, included VAT and totals with currency for both purchase modes without buyer history.
- Fixture mode accepts repeated `--public-origin` options. Set `--fixture-frame-ancestor` once to embed the fixture preview. Credential-free preview mode accepts a single `--public-origin`. Startup refuses duplicate origin authorities (`starter_public_origin_authority_duplicate`), an invalid frame ancestor (`starter_fixture_frame_ancestor_invalid`), framing without HTTPS on every admitted origin (`starter_fixture_frame_https_required`), and either option with a database target (`starter_host_origin_options_database_forbidden`).

Migration: Run the packaged starter upgrade plan and apply steps. Apply installs or replaces the pristine fixture quote and updates the managed quote configuration and installation seed. If locally customized files conflict, preserve those changes separately, restore the predecessor files, rerun plan and apply, and reconcile local customizations with the upgraded files. Startup refuses incomplete managed upgrades until reconciliation and apply finish. Keep the owned catalogue, demonstration seed and storefront proof selections. An embedded fixture preview needs HTTPS public origins and a single frame ancestor. Database hosts use the configured origin. No installed policy change is required.

- Upgrade replaces pristine managed storefront verification and proof files through the starter upgrade command. Review any conflicts in customized managed files and retain the owned proof declaration.
- Run the matching storefront proof again when verify reports missing or ambiguous run context. New runs record their tier and configuration. Existing verdicts remain available for diagnosis, and an unreadable proof declaration still requires correction before verification can run.

- Starter upgrades now plan and apply from digest-verified carriers in tagged source, with documented backfills for older origins. Rehearsal exercises the store's owned client and buyer journeys in a temporary copy.

Migration: Reconcile changed lifecycle and storefront proof files with the target extraction and install the managed .gitattributes. Keep store rules outside the marked AGENTS.md block. Add new owned files separately before applying the managed snapshots. Rehearsal and survival require fresh judged verdicts for every requested tier, and PostgreSQL proof uses the store's Vite configuration. Run the file plan before adopting the new carrier, then run survival proof after applying. Read the starter upgrade guide for bootstrapping earlier extractions and resuming an interrupted apply.

- The shared subscription care configuration accepts the managed 61-day pause preset `2_months`. The shipped default and option order are preserved. Native pause controls continue to present their supported presets.

Migration: Replace pristine managed starter files with the packaged copies. For a customized `owned/settings-host.ts`, merge the supplied `renewal.subscriptionCare.pausePresets` descriptor and retention pause preset schema into the local binding, preserving the local configuration selector and defaults. Keep the existing preset list unless the managed host has installed its retention migration and chooses to expose the new preset. Startup continues to refuse empty or duplicate options and a default outside the options. No settings rows require changes.

- The native starter account now offers the deployed pause presets, including the 61-day `2_months` option when configured. The settings descriptor explains that native pause save offers still use the three supported save-offer presets.

Migration: Upgrade the managed starter files from the packaged copy. Replace the pristine `renewal.subscriptionCare.pausePresets` descriptor in `owned/settings-host.ts` with its packaged copy. Reconcile a customized descriptor with the packaged copy and preserve the local configuration selector, allowed choices and default. This also applies to starters that already applied the managed pause-preset migration. Startup still refuses empty or duplicate choices, a default outside the list, and a configured retention preset outside the allowed choices. Apply the native subscription-retention database forward before enabling `2_months` on a native host. No settings rows require changes.

- Starter proof records where an owned checkout sent each create. Rejected results stay failed when verification reads them. A selection entry can use an owned client while the cart stays managed.

Migration: Upgrade replaces pristine host admission, lifecycle, browser proof and verification files. Reconcile customized copies with the new files, keeping the store's proof declaration and client. Selection entries inherit the cart assignment. Set `host.selectionEntryClients.<mode>` when a declared selection entry uses a different client. Starting proof refuses unknown assignment keys and routes served by a different build from their assignment. An `owned` assignment requires `host.client`. Route buyers to the declared owned checkout and rerun fixture and PostgreSQL proof to replace retained verdicts without create provenance. No installed-policy step.

- The starter reserves `owned/client/` for a replacement storefront and documents the shared client imports, cart draft, host link paths and fixture loop.
- Owned-client tests, specs and build configs can use Node and proof utilities. Browser source can import the shared cart and route types with `import type`. The unit owns its TypeScript project and test runner.

Migration: Upgrade replaces pristine managed files and installs the shared cart draft and browser import check. Reconcile customized managed checks with the browser and tooling rules in the installed “Own the client” guide. Keep the existing cart format and `OfferQuote` compatibility alias. Leave `owned/client/` outside both snapshots and update local agent instructions using that guide. If the starter import test refuses an amount calculator or a value that calls one, use host-supplied amounts and keep other imports on the entry's named allow-list. Declare a client build with `index.html` in the storefront proof configuration, or pass its output directory to `--static-root` for a one-off preview. Include an explicit body for fixture preview. No installed-policy step.

Stores can register their own actions and type their browser calls in owned files. Store actions share host admission and can request a bounded quote through the managed quote path. Fixture answers and create-command matchers live with the store's proof inputs.

Migration: Upgrade replaces pristine managed host, transport and proof files and installs the managed store operation adapter. Reconcile local changes reported as conflicts before applying. Keep any existing `owned/host-mount.ts` and `owned/operation-types.ts` bytes. Copy the empty templates from the target starter when you want to add operations and the files are absent. Restart and check `application.status` for the bound operations. Startup refuses invalid definitions, duplicate names and names outside the `store.*` namespace, with the path to the mount. No installed-policy step.

- The starter can mount a store-owned payment form and retry a failed load. Provider callbacks report the buyer's action. The order status comes from the payment authority.
- The payment rail accepts `csp` as an object whose directive values are arrays
  of HTTPS hosts. Startup refuses other shapes with `starter_csp_source_invalid`.
  Omit `csp` to use the default policy.
- Fixture mode uses `createFixtureBindings().paymentElement` for embedded payment forms, including card retry on the existing attempt. It removes the `starter_fixture_card_element_required` refusal. The store replaces provider confirmation errors with its generic refusal text.
- `client_action_pending_reload_return` checks settlement of the existing attempt through `settled_after_element_return`. The scenario returns `not_run` if the harness omits that outcome from its capabilities.
- Run the starter's `build:fixture` script before starting the fixture host. The fixture
  payment module builds separately from `dist`. Fixture mode can serve the
  default client build or a built client directory supplied with `--static-root`.

Migration: replace a pristine `owned/payment-rail.ts` with the new template. A store without that file keeps working without an embedded payment form until it adds one. Keep custom rail composition and optionally add `ownedPaymentElement` with a same-origin `modulePath` and the provider's `csp` sources. That browser module exports `paymentElement`, a `PaymentElementBinding`. Replace global-based browser integrations with the module. Startup refuses invalid module paths or CSP sources. No database or installed-policy step.

The starter now manages `vite.config.ts`. A differing local file triggers an upgrade conflict before any write. Move the local file aside, rerun the upgrade plan and apply, then reconcile your settings with the installed configuration.

For custom checkout markup and tests, use the `submit_payment` and `reload_payment_form` actions and the `payment_form_unavailable`, `payment_form_loading`, `payment_form_ready` and `payment_form_failed` states from `storefrontAnchor`. Fixture addresses use the same state names with the `checkout.` prefix.
Add labels for these names to exhaustive label maps declared with `satisfies Labels<…>`.

- Upgrade the starter's managed `verification-input.ts` and `test/storefront-proof-kit.test.ts` to check saved claims with the current proof declaration and starter judge. The application-file upgrade installs or replaces pristine files. If it reports a customized managed file, preserve the edit in an owned file, restore the released bytes for a tracked predecessor or move a local add out of the managed path, then rerun the upgrade. Keep `owned/storefront-proof.json` and the existing verdict files. Run `./lifecycle verify` and follow any proof declaration or evidence refusal. Host startup and installed policy require no additional step.
- Verification displays every judge-rejected row as failed in its own slot. If the owned proof file is malformed, verification still reports application observations and names the file in a finding with a fix and recheck. If `owned/storefront-proof.json` cannot be read as a file, for example because the path is a directory, verification stops with exit code 74.

- A starter host that mounts a payment provider rail, in test or live mode, or selects a channel other than `sandbox` refuses every sandbox simulator write with `starter_sandbox_disabled`. This covers `payment.simulate`, `checkout.paymentSimulate`, `checkout.recoverySimulate`, both `action: "simulate"` forms, `checkout.tokenPay`, `checkout.inlineRetry` and expired-order recreation through `checkout.recovery`. The simulator writes are refused before any order read or write. Recreation is refused before any order write: the host first reads the order lineage so that replay of an existing replacement receipt stays available. On such a host an expired link with no valid pending receipt answers `starter_recovery_expired` for every order state, while a current link keeps its truthful refusal. A sandbox-only host is unchanged.
- An expired guest checkout link no longer discloses paid status or order references. `checkout.recovery` answers such a link with an eligible recreation, the receipt of a still-pending dispatched replacement, or `starter_recovery_expired`. Paid, cancelled, governed, subscription-activated, out-of-window and changed orders that cannot be recreated all receive that refusal. Paid presentation, order references and every order-state refusal need a link that a fresh read after the order reads finds current for the same order and client, so a link that expires mid-request also receives `starter_recovery_expired`. A replacement receipt is replayed only after a fresh read of its order and attempt, and the first recreation answer reports the attempt's state as read after its order.

Migration: Run the packaged starter upgrade plan and apply steps. Pristine managed `host/native-composition.ts`, `host/purchase-composition.ts`, `host/checkout-recovery.ts`, `test/checkout-recovery.test.ts` and `browser/acquisition.spec.ts` files are replaced automatically. For customized files, reconcile the sandbox decision and the expired-link answers with the target files, preserve local changes separately and rerun plan and apply. Conflicting managed bytes refuse the upgrade without writes, and startup refuses an incomplete managed upgrade until reconciliation and apply finish. A host that composes these owners directly passes `sandboxWrites: false` whenever a provider rail is mounted; omitting it keeps today's sandbox behaviour. No database or installed-policy step.

- The starter’s `states:sheet` script generates a fixture-mode contact sheet covering every named storefront state at 320 px and 1280 px (desktop). It reports coverage gaps as warnings and refuses hosts without the fixture marker.

Migration: If you customized `package.json`, add `"states:sheet": "node --experimental-strip-types browser/states-sheet.ts"` to `scripts`. The new managed file `browser/states-sheet.ts` arrives with the upgrade.

The managed fixture proof checks that a recovered payment offer is usable without clicking it. Its planted browser runs are kept outside the storefront proof manifest.

Migration: Run the packaged starter upgrade plan and apply steps. Apply replaces a pristine `browser/storefront-runner.spec.ts`. If customized bytes conflict, preserve them separately, restore the predecessor file, rerun plan and apply, and reconcile the customizations with the installed proof. Startup refuses incomplete managed upgrades until reconciliation and apply finish. No installed policy change is required.

- `./lifecycle verify` reads local purchase continuation verdicts and reports host wiring, build freshness and sell status. Use `--app` to read a custom host composition.

- The neutral starter provides Zod input and result schemas for its buy path, sign-in and account read, actionable host admission responses, and a signed-in account fixture.

Migration: Upgrade installs the managed `shared/operation-types.ts` and replaces pristine client transport, admission and fixture files. Reconcile local changes to those files with the new overload, refusal fields and fixture binding. Keep client source in `owned/client/`, import the operation map from the shared path and restart with the upgraded package set before opening `account.signed_in`. Use the HTTP refusal's fix when a custom client fails admission. No installed-policy step.

## [1.5.1]

- Publishable on the npm `latest` dist-tag as `1.5.1`, from tag
  `openlup-core-v1.5.1`.

- The package README now opens with what Core gives a subscription-first store, summarizes what is new in 1.5.0, and has a sharper npm description and keywords. The adoption and starter guides no longer pin the demo store to an older release. No code, API or schema changes.

## [1.5.0]

- Publishable on the npm `latest` dist-tag as `1.5.0`, from tag
  `openlup-core-v1.5.0`.

- `openlup-context search` no longer reports a word that a declaration file mentions only in a comment as a declaration occurrence. A query such as `PostgreSQL enqueue transaction` now ranks the matching guide and package documentation above comment prose in unrelated declarations.

- The reader guide adds generated reference pages for storefront scenarios, the storefront verdict with each finding code's cause, fix and part at fault, and storefront capabilities.

- The reader guide adds a page on resuming one purchase across reloads and lost responses in your own browser UI: the identity roles, the controller's bindings, the answer classifiers, the snapshot in TypeScript and React, the anchor names, and how to prove the page and repair a red storefront verdict. The troubleshooting page lists the storefront proof codes.

- Filter `sqlAndSettingsDelta.portableAdvisories` in `openlup-context impact` to advisories whose `introducedIn` falls within the traversed upgrade window, and report `hiddenDormantSubpathsCount` when dormant new-domain subpaths are hidden.

- Add offline upgrade impact analysis (`openlup-context impact`), capability-aware upgrade verification (`openlup-context doctor`), idempotent `AGENTS.md` managed-block sync (`openlup-context agents-sync`), the `impact_openlup_upgrade` MCP tool, and the bundled upgrade skill at `skills/openlup-upgrade/SKILL.md`.

- `release-gates.json` gains `pack.upgrade`: versioned upgrade pages (`docs/guide/upgrade/v<version>.md`) form their own pack class with packed-byte, file and per-page caps, and no longer count toward `pack.guide`. The change is additive; the tarball totals still count every file.

### Starter application (examples/neutral-store)

- Each release set now commits its starter snapshot, and after publication its manifest and lock, under `examples/neutral-store/release-inputs/openlup-core-v<version>/` on the default branch. The adoption and starter guide pages name that directory.

- `./lifecycle origin` prints as JSON the starter version a store was extracted from, read from `.starter-origin.json`; a store without a readable record gets a refusal with its fix.

Migration: Upgrade replaces pristine `lifecycle.mjs`, `lifecycle-refusals.mjs` and `test/lifecycle.test.ts`. No installed-policy step.

- The starter's payment-status page shows a signed-in buyer's pending payment attempt as awaiting the payment authority when the page holds no recovery token and no continuation that admits the attempt, and keeps reading it within the existing re-read limits, so a later capture is shown without a reload. The page offers no control on that attempt, also when a continuation that showed the sandbox controls lapses while the page reads. `checkout.payment` `inspect` answers the order's own client in that case, for an initial checkout order only, with exactly the order reference, the attempt reference, its state, whether payment is blocked and `readerAuthority: 'customer'`. Every refusal on that path is the answer the caller got before. Settling still requires the token or the continuation, and a continuation refused for its order keeps its refusal.

Migration: pristine managed files are replaced. If apply reports local edits to `host/checkout-recovery.ts` or `client/pages/checkout.ts`, reconcile the signed-in client's attempt read and its view. No installed-policy step.

- The starter's payment-status page shows any pending payment attempt as awaiting the payment authority, with only the sandbox controls that settle that attempt and never a control that begins another one. Every status read of the page, the first load included, starts in the status re-read state machine: while an attempt is pending, the page reads again 4 seconds after each read finishes, at most 60 times, and stops when the order reaches a final status, when the host refuses a read, when the buyer hides or leaves the page, or when client navigation replaces it. When a re-read of a pending attempt already shown finds the payment read refused, the page shows the refusal and stops instead of offering the payment form. A new sandbox payment that the host refuses because an earlier attempt has no known outcome yet is shown as waiting for the payment outcome. After 60 readings or a refusal, a sandbox action on the same attempt is answered by one read and starts no new loop. The storefront proof's sandbox driver declares `pending` and `settled_after_pending`, settling the pending attempt through the existing `checkout.paymentSimulate`, so `reload_pending_attempt` is expected to pass. The pending-attempt browser journeys run in two groups of their own in `browser-groups.mjs`, so each group fits its command time limit and the checkout attempt quota.

Migration: pristine managed files are replaced. If apply reports local edits to `client/pages/checkout.ts` or `client/purchase.ts`, reconcile the view and re-read change; for `browser-groups.mjs`, keep your selections and add the two pending-attempt patterns before the remainder. No installed-policy step.

### Starter browser specs keep their first-request stubs installed

The starter's browser specs stub the first matching request through
`browser/route-stub.ts`, a route that stays installed and lets later requests
through, instead of an expiring `{ times }` route. Playwright can lose the
events of a request sent while an expiring route turns interception off, which
made a payment-status case time out intermittently. No product behaviour
changes.

Migration: Upgrade adds `examples/neutral-store/browser/route-stub.ts` and
replaces pristine copies of
`examples/neutral-store/browser/checkout-controller.spec.ts`,
`examples/neutral-store/browser/storefront-anchors.spec.ts`,
`examples/neutral-store/browser/native-operator.proof.ts` and
`examples/neutral-store/ownership.json`. A customised copy of any of these
files conflicts and is reconciled; a customised spec that still passes
`{ times }` keeps running unchanged. No installed-policy step.

- The starter gains the managed module `client/status-reread.ts`, one state machine that owns every status read of a page that polls a pending status: one read at a time, each bounded to 3 seconds, the next one 4 seconds after the previous read finished, at most 60 readings, and a stop on a final answer, a host refusal or disposal. It makes no request while the document is hidden: a `pageshow` that arrives while the document is still hidden starts nothing, and an owed read starts when the document becomes visible. `PageContext` gains `onDispose(callback)`, and the client router runs the outgoing page's disposers before it builds the next page. No page uses the module yet.

Migration: pristine managed files are replaced, and `client/status-reread.ts` and `test/status-reread.test.ts` are added. An owned page built on `PageContext` needs no change; a test or owned code that constructs a `PageContext` itself adds `onDispose`. If apply reports local edits to `client/main.ts` or `client/context.ts`, reconcile the disposer change. No installed-policy step.

- The starter gains the `proof:postgres` script (`./lifecycle proof postgres`), which proves the managed storefront pages against one disposable PostgreSQL database, and a managed runner spec `browser/storefront-runner.spec.ts`. The database browser recipe has eight groups: the storefront proof is group 6, installs only the proof file's configuration, and the remainder moves to group 7.

Migration: pristine managed files are replaced and the runner spec is added. Specs under `owned/browser/` now run in the database configuration. If apply reports local edits to `playwright.database.config.ts` or `browser-groups.mjs`, keep them aside, restore the installed files, rerun apply and reconcile. No installed-policy step.

- The starter gains the optional owned file `owned/storefront-proof.json`
  (configuration, width and routes of its storefront proof) and the managed
  proof kit `browser/storefront-proof-kit.ts`. Sandbox simulate buttons carry
  `data-starter-sandbox-outcome` and post the new operations
  `checkout.paymentSimulate` and `checkout.recoverySimulate`; the
  `action: "simulate"` form of `checkout.payment` and `checkout.recovery`
  still works in this release and retires later.

Migration: Pristine managed starter files are replaced, and the kit,
`shared/action-path.ts` and `test/storefront-proof-kit.test.ts` are added; upgrade never creates
`owned/storefront-proof.json`, and a store without it is proven with the
shipped values. If apply reports local edits to a managed file, keep them
aside, restore the file from the installed starter version, rerun apply and
reconcile. A customized payment page keeps the decline proof only if its
sandbox buttons carry the marker. The kit refuses, with four parts, a proof
file it cannot read (`starter_storefront_proof_file_unreadable`, including a
dangling link), with more than one or an unknown configuration, with an
adapter module, or with a shape the package parser refuses; host start is
unaffected. No
installed-policy step.

## [1.4.0]

- Publishable on the npm `latest` dist-tag as `1.4.0`, from tag
  `openlup-core-v1.4.0`.

- @openlup/core size growth: The packed reader guide adds the 1.4.0 upgrade guide and catalogue and checkout guidance, alongside new catalogue and commerce money contracts.

### Use governed catalogue lifecycle on a new native lineage

Install the complete native catalogue and compose the v4 draft handler and
store for a new product. Withdraw through a publication to close fresh sales
while retaining SKU facts and offer membership. Restore the product and
explicitly restore and enable each SKU intended for fresh sales. Use
`readbackV3` for exact governed facts and the publication receipt reader for
the original versioned receipt. Older lineages require explicit adoption.

### Declare fixed-day subscription profiles

`@openlup/core/subscription` adds versioned cadence choices.
`@openlup/core/catalog` validates profile declarations, returns field-specific
remedies and provides canonical JSON for a SHA-256 declaration digest.
Fixed-day declarations and their optional cap use whole days from 1 to 3660.

### Record the catalogue revision accepted by commerce

The experimental `@openlup/core/catalog` accepted-reference types describe
the immutable SKU identity recorded with a purchase or subscription agreement.

The catalogue extension guide and offline samples use version 3 drafts. The
limits reference describes the starter's operator publication API, the catalogue
tax-class check and how the Core evaluator handles stored promotion targets.

Adds an experimental decimal-percent validator to the pricing entry. It shares
the catalogue money calculator's rate grammar.

- Add the experimental `planCatalogueMoneyV2` and `calculateCatalogueMoneyV2` exports to `@openlup/core/pricing` for basis-aware catalogue amounts, adjustments, delivery, fees and tax. The API documents local rounding and provider evidence. Supply provider tax states in plan order for each component and a payable that includes fees.

Ships a runnable TypeScript catalogue pack and nine installed recipes for checking
owned definitions and fixtures. The static JSON sample remains available.

Migration: Follow [Convert the owned module from 1.3.0](docs/guide/upgrade/v1-4-0.md#convert-the-owned-module-from-130),
then run the starter's `catalogue:check:source` npm script from your application
root. Correct invalid registry definitions before starting the host. Retain the
unit factor migration and follow the starter's installed-rules procedure if
you opt into rule installation. The conversion requires no database upgrade.

### Share original quote and order money

- Use experimental `CommerceMoneyBodyV2` from `@openlup/core/pricing` for the
  shared money facts that a quote commits and an order retains.

Adds JSDoc `@deprecated` notices to legacy 1.x
fulfillment UI label helpers (`stepLabelKey`, `timelineLabelForStep`) and the
legacy `PaymentMethodCaptureHandoff` union, pointing adopters to their existing
1.x replacements (`FULFILLMENT_STATUS_EFFECTS` and `toCoreCaptureHandoff` /
`fromCoreCaptureHandoff`) ahead of 2.0.0.

Migration: no runtime or type changes in 1.x. Adopters can migrate incrementally
to `FULFILLMENT_STATUS_EFFECTS`, application-owned i18n, and
`toCoreCaptureHandoff` / `fromCoreCaptureHandoff` before 2.0.0.

### Report maturity and deprecation in `openlup-context` symbol hits

- `openlup-context` export hits for a symbol now carry `maturity` (`stable`, `experimental` or `testing`) in `--json` output and in the MCP tool's structured hits, and `deprecated: true` for a symbol tagged `@deprecated`. Text output ends the hit with `; maturity <value>` and `; deprecated`.
- A symbol tagged `@experimental` in its own declaration comment, or under a tagged re-export statement, reports `experimental`. Any other symbol reports its subpath's maturity from `release-gates.json`. A hit has no `maturity` when the declaration was not found inside the package, or when no subpath maturity is known and no `@experimental` tag applies; in either case, read the declaration.
- The maturity reference lists, for each package, the symbols whose maturity differs from their subpath's or that are deprecated.

### Expand settings guidance, qualification tests and adoption checkpoints

`configure-settings.md` now defines the five qualification tests for settings,
documents the installed-policy end-to-end flow (including accessing the
demonstration PostgreSQL container over Compose), and provides a command/exit-code
table. Adoption, starter customization, upgrade, configuration reference, and
adopter-kit templates now link directly to `settings list` and `settings check`.
This documentation change requires no installed-policy step.

### Starter browser code imports platform values from browser-safe entries

The starter's `client/quote-acceptance.ts` and `shared/offer-estimate.ts` now take
`acquisitionTermsSchema` and `deriveSubscriptionUnitPrice` from
`@openlup/platform/pricing/browser`, and `ACQUISITION_TERMS_CAPABILITY` from
`@openlup/platform/pricing/contracts`, instead of the Node-oriented
`@openlup/platform/pricing` entry. Behaviour is unchanged. In your own
`client/` or `shared/` code, import runtime values only from a browser entry
(`…/contracts`, `account-support/read-contracts`, `pricing/browser`, `commerce`,
`marketing`, `operations`, `storefront`), use `import type` for types, and keep
host-only modules under `host/`.

Migration: Upgrade replaces pristine copies of both files. If apply reports that
a managed file has local edits, keep your edits separately, restore the file
from the installed starter version, rerun apply and reconcile your edits with
the replacement. A customised copy that still imports from
`@openlup/platform/pricing` keeps working; change those imports to the browser
entries when convenient. This upgrade requires no installed-policy step.

### Rebuild starter catalogue packs after applying managed files

- The demonstration installer publishes one verified rules build per adopter pack version. Save and Prepare require that build for the exact declared type. Offline conformance keeps using owned declarations.
  Migration: Restore required exact versions and their rules under `owned/`, follow the owned-module migration in “Consolidate starter catalogue declarations before demonstration installation”, apply managed files and run `./lifecycle up --json`. Repeat the same draft action.
- The demonstration installer requires each pack identity to fit one UTF-8 filename, including the version and suffix. A build publication failure can follow a committed SQL transaction.
  Migration: Check the pack filenames and the installer volume's write access. Restore matching inputs and replay to recreate a missing link. Use new pack and affected type versions for intentional changes.
- Text `up` adds a Fix line to outer refusals and recognizes registered codes and explicit compatibility cases.
  Migration: Keep text checks on the first line, or use `./lifecycle up --json`, `findings[].code` and the process exit status. Check the upgraded application with a missing rules bundle and a failed launcher.
- The managed-file upgrade installs the refusal module and the lifecycle and host changes.
  Migration: Reconcile divergent managed files against the exact predecessor and target snapshots. Keep owned bytes through apply, then rebuild and check the reported type in the operator form.

### Find catalogue tasks and owned files in the starter

The extracted agent guide maps catalogue tasks to application-owned inputs and
installed recipes. Managed files point to the owned extension point. The
extracted ownership guide lists managed JSON paths under **Managed JSON files**.

Migration: Replace a pristine `AGENTS.md` with the target extraction's copy.
For a customized guide, explicitly reconcile the catalogue task section and
preserve local instructions. Use the target extraction for managed files.
This change requires no startup or policy action.

### Apply an authored product on the demonstration starter

The starter can release a product, authorize its first gross base prices and
activate that same product. The optional copy step publishes presentation on
the retained product and SKU identities. Apply requires the marked demo and a
human administrator who confirms each publication in an interactive terminal.

Upgrade replaces pristine managed lifecycle, operator, installer and action
files together and installs the starter's local media verifier. If
`upgrade apply` reports a conflict, save local modifications, restore the predecessor files
and run upgrade again. Reconcile your saved changes
against the new files before startup. Partial upgrades refuse with
`incomplete_application_upgrade`. Keep your declarations in `owned/catalogue.ts`.
Upgrading requires no sign-in, price write or installed-policy step.

### Consolidate starter catalogue declarations before demonstration installation

Move any still-used declarations and fixtures from `owned/catalogue.json` to
`catalogueConformance.packs` in `owned/catalogue.ts` and run
the starter’s `catalogue:check:source` npm script from your application root.
Upgrade leaves the old owned JSON bytes in place. After verifying the migration, remove a pristine copy manually and archive
or remove a customized copy. Independent inert JSON fixtures can use
`openlup catalogue check --packs` directly.

#### Convert the owned module from 1.3.0

The 1.3.0 starter exports only `catalogDraftRegistry`. Applying the upgrade
preserves the owned TypeScript and JSON files. Before starting the demo, edit
`owned/catalogue.ts` in your application. Keep your existing `types` array and
its validators. Add the `CatalogPackInput` type import from
`@openlup/platform/catalog`. Replace the single eager registry export with the
target starter's pack declaration, `catalogueConformance` export and lazy
registry block. Have the fixture pack use your retained `types` array. Move
any still-used drafts into their pack entries and keep their type references.
Run the source check and start the demo. Archive the retained JSON after
verifying the conversion.

Upgrade replaces a pristine `package.json` and removes the old
`catalogue:check` script. For a customized manifest, use the upgrade-conflict
workflow to reconcile the manifest, then switch local and CI calls to the
`catalogue:check:source` npm script.

Demo installation now uses each non-starter entry in declaration order. Use an
application-owned ID and namespace, update references together, and supply and
test `owned/catalogue-rules.cjs`. Give intentional changes to immutable pack,
type or profile definitions new versions. Run the source check, then run
`./lifecycle up` to rebuild the image and activate demo definition installation.
Applying application files alone performs no catalogue installation. See the
Platform release notes under “Handle typed catalogue definition install refusals”
for the experimental install and binding error changes.

- The starter publication guide shows where Prepare reports missing or ineffective price lists and how to correct the affected draft operation before publishing.

### Publish saved catalogue drafts in the starter

The demonstration installer provisions the restricted publication connection on
`./lifecycle up`. Use the installed starter guide to approve, publish, recover
a receipt and read exact catalogue facts. The extracted `AGENTS.md` points to
this workflow. Use the target extraction for a pristine guide or copy the new
catalogue pointer into a customized guide. If startup reports
`starter_catalogue_publication_password_missing` or
`starter_catalogue_publication_login_invalid`, rerun the demonstration installer
and verify its private credential is mounted before serving the application.

### Keep fresh governed purchases unavailable in the starter

Install the complete native catalogue before starting the updated host. A
pristine extraction includes the updated checkout and recovery bindings. In
a customized extraction, preserve local policy and apply the host binding
changes together. Checkout authenticates the original request before reusing a
draft. Recovery verifies the original lineage, draft receipt and payment
receipt before offering a replacement. An eligible tokenless legacy checkout
can still be recreated.

The experimental catalogue acceptance type can carry private owner evidence.
Historical acceptance without that evidence remains readable.

### Change a live base price in the demonstration starter

After Activation, an active administrator can edit `basePrices` in
`owned/catalogue.ts` and run the starter's `catalogue:apply` script with
`--reprice`.
Approval covers gross base amounts. Each receipt reports the effective
subscription figure and policy revision after the write. Default apply verifies
the publication receipts and live prices after Activation.

Upgrade replaces the pristine managed lifecycle, refusal and operator files
together. If upgrade reports a conflict, save your changes, restore the
predecessor files, apply the upgrade and reconcile your changes with the updated
files before startup. If a starter command refuses after applying only some
managed changes, compare the managed files with the target upgrade and complete
the upgrade before retrying. Keep declarations in `owned/catalogue.ts`.
The upgrade requires no price write or installed policy step.

### The starter's checkout transport and bookkeeping move to `shared/`

The neutral starter gains `shared/storefront-bindings.ts`, which binds
`createPurchaseContinuation` from `@openlup/platform/storefront` to the
starter's checkout actions. It keeps the existing tab record
(`neutral-store:checkout-continuation:v1:<configuration>`), uses the stored
continuation value as the `checkout.create` key, and classifies the starter's
answers. A record written by an earlier starter page is reused: call
`adoptFingerprint` before the first submit and the purchase continues under
the same key. The action transport `act` and `uncertainAction` move from
`client/api.ts` to `shared/transport.ts`; `client/api.ts` re-exports both, and
`act` takes an optional request deadline. The checkout page's create
bookkeeping moves into the new module. A store-owned client can import both
modules instead of rewriting the wire. The bindings send a create only after
its dispatch time reads back from the record, and their finality rule assumes
per-tab storage (`sessionStorage`) and the shared `act`'s request timeout.

The managed pages are unchanged, with one correction: "no order under this
key" now counts as final strictly after the request timeout plus the late-create
bound, 1 ms later than before, matching the host's own strict stale rule.
Behaviour is otherwise unchanged.

Migration: Upgrade replaces pristine copies of `client/api.ts`,
`client/purchase.ts` and `test/checkout-continuation.test.ts`, and adds
`shared/transport.ts`, `shared/storefront-bindings.ts` and
`test/storefront-bindings.test.ts`. If apply reports that a managed file has
local edits, keep your edits separately, restore the file from the installed
starter version, rerun apply and reconcile your edits with the replacement. A
customised `client/api.ts` that still defines `act` itself keeps working. This
upgrade requires no installed-policy step.

### The starter checkout page keeps one checkout key per purchase

The neutral starter's managed checkout page now keeps one `checkout.create`
key for each purchase in the browser tab. It stores the key in tab storage
under `neutral-store:checkout-continuation:v1:<configuration>` before the first
request leaves the browser. After a lost response, a reload or a retry
continues the same order instead of creating a second order and a second stock
hold. The page starts a new key only after the host confirmed that the earlier
order is closed, or that no order exists and none can still arrive. "No order"
counts as final only 15 seconds after the last create settled; when the browser
lost that create in transport, only 35 seconds after it was sent. For a record
from an earlier page load, it counts as final no earlier than 15 seconds after
the reload and 35 seconds after the create was sent. A refusal that wrote
nothing keeps the key, and the panel does not appear on load after it.

Changed details, or a later purchase in the same tab while an unpaid order
exists, answer `starter_checkout_changed` and open a panel. The panel also
appears on load when the tab holds an earlier order or an uncertain create. It
offers "Complete payment for the earlier order", which shows the order's total
and then its payment link. It also offers "Cancel the earlier order and start
over", which cancels the unpaid order and releases its stock. After
`starter_checkout_not_abandonable` or `starter_checkout_expired` it also offers
"Start a different purchase". That choice leaves the earlier order open until
the store settles it; a payment already started for it may still complete. The
checkout form no longer has the "Start a new action" button; other forms keep
it. The completion page ends the key when it shows the order under it as paid,
cancelled or expired.

A browser that blocks tab storage sees `starter_storage_unavailable`. Its form
keeps the key in the page across retries and refused totals, until a reload or
changed details, or the buyer chooses "Start a new action". The page raises `starter_checkout_session_changed` when an
answer belongs to another sign-in state: sign in or out as when the order was
placed. If the host answered with an order of the current sign-in state, the
page also shows that order, and says when it was cancelled. It raises
`starter_checkout_in_progress` when an earlier create may still be running. An
order cancelled from the panel carries `checkout_started_over`.

Apply the application file upgrade to replace pristine managed files:
`client/forms.ts`, `client/purchase.ts`, `client/pages/checkout.ts`,
`client/quote-acceptance.ts`, `client/api.ts`, `shared/api.ts` and
`shared/limits.ts`. If it reports a
conflict, reconcile your customised files with the target starter. The buyer
texts of the panel and its answers are the managed `checkoutContinuationCopy`
export in `shared/limits.ts`; re-apply any customised text after the upgrade.

If your store owns its checkout page, follow the guide's rules: one random
version 4 key per purchase, stored before the first request; a new key only
after a confirmed end, never after a transport error; "no order" final only
after your request timeout plus 15 seconds; and the key treated as a
credential, never logged or reused. Changed details under the key answer
`starter_checkout_changed`, so the page need not compare details itself.

### The starter's checkout page runs on the purchase-continuation controller

The managed checkout page takes its key, replay, resume and start-over from
`createPurchaseContinuation` through `shared/storefront-bindings.ts`. Three
buyer-facing changes: changed details while an earlier order may exist send
nothing, and the page shows `starter_checkout_changed` itself; a create whose
answer was lost is repeated once under the same key; the payment-status page
keeps the record of an expired order. "Start a different purchase" is offered
whenever an answer names the earlier order as not payable, or a refusal leaves
an order possible. After a refusal that wrote no order, such as
`starter_checkout_request_stale`, corrected details are still sent.

Migration: Upgrade adds
`examples/neutral-store/browser/checkout-controller.spec.ts` and replaces
pristine copies of `examples/neutral-store/client/forms.ts`,
`examples/neutral-store/client/purchase.ts`,
`examples/neutral-store/client/pages/checkout.ts`,
`examples/neutral-store/shared/limits.ts`,
`examples/neutral-store/shared/storefront-bindings.ts`,
`examples/neutral-store/test/checkout-continuation.test.ts`,
`examples/neutral-store/test/checkout-anchors.test.ts`,
`examples/neutral-store/test/storefront-bindings.test.ts`,
`examples/neutral-store/browser/journey.spec.ts`,
`examples/neutral-store/browser/lost-response.spec.ts`,
`examples/neutral-store/browser/checkout-expected-total.spec.ts`,
`examples/neutral-store/browser/storefront-anchors.spec.ts`,
`examples/neutral-store/playwright.config.ts`,
`examples/neutral-store/playwright.database.config.ts`,
`examples/neutral-store/ownership.json`,
`examples/neutral-store/README.md` and
`examples/neutral-store/docs/ownership.md`. A customised copy of
`examples/neutral-store/test/checkout-continuation.test.ts` conflicts and is
reconciled. Owned page copies keep working. No installed-policy step.

- Copied starter checkout pages must send the reviewed `expectedTotal` amount
  and currency on every fresh submit in either purchase mode. Keep the exact
  payload and command key when retrying an uncertain response. On a definitive
  `starter_expected_total_required` or `starter_quote_price_changed` refusal,
  clear consent and fetch a new `offer.validate` review. Keep the key: the
  refusal created no order, and a reconfirmed create under the same key cannot
  create a second one. A page that retires the key after such a refusal accepts
  that an earlier create still in flight under the old key can place a second
  order. Managed checkout pages handle these steps.

### One checkout key addresses one starter order

In the neutral starter's host, a repeat of `checkout.create` with the same
`Idempotency-Key` and the same details returns the first order. While it is
unpaid, the repeat also returns a further continuation `token`, so a guest can
pay after a lost response. Earlier tokens stay valid and a repeat sends no mail.
A refreshed quote acceptance for the same stored terms is the same purchase.
Under a version 4 UUID key, changed details answer `starter_checkout_changed`,
`starter_checkout_paid` or `starter_checkout_not_payable` instead of
`starter_command_conflict`, and are never applied. Other key formats keep
`starter_command_conflict`. Under a version 4 key, a create whose draft receipt
was invalidated now answers `starter_checkout_not_payable` instead of
`commerce_order_draft_expired`.

The new `checkout.continuation` operation resumes or abandons the order under
a version 4 UUID key without its details, adding one starter operation. An abandoned order carries the reason `checkout_started_over`. An
order whose creation has not completed can be abandoned only once it is a
minute old; before that the answer is `starter_checkout_in_progress`. A
creation that is still running after that minute can leave a stray provisional
activation on the cancelled order, with no stock hold and no settlement intent,
so nothing is payable. A
fresh create that obtains its key lock more than 15 seconds after the host
received it answers `starter_checkout_request_stale` and writes nothing.

Each repeat and each continuation of a known key adds one attempt-ledger row.
It counts in a separate requester bucket and against `maxPerEmail` for that one
key, never against the buyer's email. A replaced quota callback receives these
calls with the idempotency key `<derived key>:replay:<uuid>` and the contact
`replay:<derived key>`, which is not an address. A fresh create now passes the
derived key, never the `Idempotency-Key` header value, as its idempotency key;
an attempt recorded before the upgrade is therefore counted once more if its
create is retried across the upgrade. A callback that throws refuses the
repeat, and the order is returned without a token. The host now stores the
derived key, `checkout:<64 hex>`, in `clients.metadata.checkout.lastIntentIdempotencyKey`.
`composeNativeBindings` accepts an optional `requesterKey` function that
replaces the socket-peer digest for every quota consumer. It must return a
lowercase 64-hex SHA-256 digest, or `undefined` when the requester is unknown.
A value that is not a function is refused at composition with
`OPENLUP_E_STARTER_REQUESTER_KEY_INVALID`. A returned value that is not such a
digest makes every request answer 503 `starter_dependency_unavailable`, and the
host logs that code to stderr.

Apply the application file upgrade to replace pristine managed files:
`host/purchase-composition.ts`, `host/checkout-attempts.ts`, `host/server.ts`,
`host/bindings.ts`, `host/native-composition.ts`, `host/quote-composition.ts`
and `shared/api.ts`. If it reports a conflict, reconcile your customised files
with the target starter before retrying. Apply the platform forward
`20261128230001_checkout_abandonment_safety_execute_grant.sql` before starting
the updated host: without it, `abandon` of an unpaid order answers
`starter_purchase_unavailable` and nothing is cancelled.

If you own your checkout client, your idempotency keys are now credentials for
unpaid guest orders: make them random version 4 UUIDs, never log them and never
reuse one for another operation. Keep one key for the whole purchase and treat
"no order under this key" as final only after your request timeout plus 15
seconds. A guest key does not survive sign-in or sign-out.

Guest orders created before the upgrade keep the raw key value in
`lastIntentIdempotencyKey` until a later checkout of that contact overwrites
it. Until those orders are paid or expire, that value could address them
through `checkout.continuation`. To remove it sooner, clear
`clients.metadata.checkout.lastIntentIdempotencyKey` for clients with unpaid
guest orders created before the upgrade.

### Authenticate the starter's runtime database login

The starter provisions an individual PostgreSQL runtime credential for each
Compose project. The runtime credential file must stay in owner-only
configuration. The starter validates it at start.

Migration: Stop the application, then run the updated `./lifecycle up` with the
existing Compose project, configuration, and listener port. [Starter guide](docs/guide/how-to/build/customize-the-starter.md#database-login)

- On marked starter demos, installation closes the exact obsolete subscription price rows and retains their history. Coffee and supplements keep their one-time bases and subscription amounts. One Light still quotes 4,200 XTS minor units. A one-time bundle gives 5% off at 12,000 minor units or more. Three Light go from 12,600 to 11,970 and one Dawn with two Noon goes from 12,900 to 12,255. The database-backed host runs the promotion claim sweep and watchdog in the background, with repair steps in the starter guide. On a fresh one-time checkout, the starter returns `starter_quote_price_changed` before creating an order if the submitted total differs from the server's re-quoted total.

### Native starter cancellation and save offers

The account offers direct cancellation and asks permission before showing an eligible save offer. Feedback is optional and follows committed cancellation. Omit `subscriptionCare.retention.offerPresentation` for ask-first behavior or set it to `off`. Direct cancel bypasses the legacy action lists and retains native payment and lifecycle fences. `defaultOffer` applies after Yes. The first admitted pause preset can replace the configured preselection.

Feedback transfers with the native full-store capture, and restores follow the [canonical `schema_conflict` remedy](https://github.com/openlup/openlup/blob/openlup-core-v1.4.0/docs/platform/migrations/compatible-data-transfer.md#compatible-data-transfer).

Migration: Apply the native Platform forwards before deploying the updated starter. Plan managed changes against both starter snapshots. Use candidate templates for untouched `owned/copy.ts` and `owned/settings-host.ts`. In customized versions, merge the seven permission and feedback strings in each active locale, remove `careGuidance` and `confirmCancel`, and update the retention and action descriptors while preserving local settings. If a managed account, host or shared file conflicts, reconcile the candidate logic into the local file and record its adopter ownership in both snapshots before retrying. Complete any interrupted apply with the same snapshots, then rerun to verify zero writes. Build and start the updated app and check the existing local markup and copy, the effective setting, direct cancel and optional feedback. A feedback setup refusal affects feedback alone. Preserve any intentional legacy `offerByReason` mapping; the startup validator refuses unsupported presentation modes.

### Keep default checkout attempt limits across starter restarts

Apply the checkout attempt ledger forward before upgrading application files or
starting the updated native starter. Use one PostgreSQL database per store and
the same limits in every process serving it. Older hosts can run with the
additive schema. The updated host starts counting in PostgreSQL without
importing old in-memory counters.

Apply the application file upgrade to replace pristine managed checkout hosts
and tests. If it reports a conflict, reconcile your customized checkout files
with the target starter before retrying. Keep custom quota callbacks and bind
the default callback to the held checkout session before the draft transaction.

In your owned settings host, update only the `purchase.attemptLimits` effect
description from the target starter and keep your bindings. In your owned copy,
apply the checkout quota wording in each locale and keep your other text.
If startup reports that the ledger is missing, apply the forward and restart.
If it reports missing EXECUTE, restore the runtime role's routine grant and
restart. For a failed readiness check, check connectivity and the runtime
credentials before restarting.

### Run the catalogue demonstration on a free local port

Export `OPENLUP_STARTER_PORT` before starting the demonstration and running
`catalogue:apply`. An unset or empty value uses 4319. Choose a decimal port
from 1024 to 65535. The default origin excludes ports blocked by Fetch. Startup
validates the port before Compose. Direct host startup accepts the full range.

The upgrade replaces pristine managed Compose, host, lifecycle and README files.
If upgrade refuses a locally edited managed file, save your edits and restore
the predecessor bytes before applying the upgrade. Move a local port edit to
`OPENLUP_STARTER_PORT` in your launch environment. Reconcile other edits with
the updated files before startup and keep unrelated owned overrides. If startup
refuses following an interrupted upgrade, complete the managed upgrade and use
the startup remedy before retrying. There is no installed business-policy step.

### Upgrade the starter catalogue document verifiers

The starter shares verification of the selected gram SKU across quote and
sized servicing. This upgrade prepares verification of mixed documents once
the installed reader can supply authenticated sibling evidence.

Upgrade replaces pristine copies of `host/editor-catalogue.ts`,
`host/editor-ports.ts` and `host/quote-composition.ts` together. If apply
reports a conflict, save the customized code, restore the predecessor files
and rerun apply. Reconcile the saved changes against the replacement group
before startup. A partial upgrade refuses startup with
`incomplete_application_upgrade`. This change requires no installed-policy
step.

### Find the invalid subscription offer member

`settings check` now reports the member and rule alongside
`starter_subscription_offer_invalid`. In
`subscriptionOffers.<mode>.days`, check `days` under `classic` or
`sized` in your owned store configuration. Correct the value and rerun
`settings check`.

Upgrade replaces a pristine `shared/subscription-offer.ts`. If apply
reports that the managed file has local edits, preserve those edits
separately, restore the file from the installed starter version, and rerun
apply. Reconcile your edits with the replacement before startup. This
upgrade requires no installed-policy step.

### Browse and quote published starter products

The native starter lists published SKUs, keeps exact sibling selections in
product URLs and checks SKU, quantity and currency in the server quote. Active
published products need a document schema distinct from the configured
application document schema and canonical draft JSON encoding.
The starter excludes SKUs without one-time sellability and reports
`starter_catalogue_one_time_required`. Enable one-time sellability through the
catalogue workflow to make the SKU eligible for listing.

Migration: Apply the managed starter upgrade. If you copied a storefront page
into application source, reconcile its SKU links, cart restoration and quote
checks with the candidate. Keep the existing owned card signature. For an
active schema collision, withdraw the colliding product through governed
catalogue commands and repeat the original quote.

- The neutral-store checkout keeps the reviewed acceptance and deadline across
  equivalent refreshes. Changes to the offer or an expired deadline require
  fresh review and consent.

### The starter cart opens with a selection from its address

The neutral starter's cart route now accepts a selection in its query string:
`line=<sku>:<quantity>` (repeated), `mode` (`one_time` or `subscription`) and
`cadence` (days, subscription only), for example
`/cart?mode=one_time&line=<sku>%3A2`. A buy link or a verification harness can
open checkout in a fresh browser without seeding browser storage. Build links
with `selectionEntryPath` from the new managed
`examples/neutral-store/shared/selection-entry.ts`.

- The cart validates the selection with `validateCart` against the storefront
  catalogue. It waits for the catalogue answer, and leaves the address unchanged
  when the catalogue answers with an error, the request fails or its answer
  cannot be applied.
- A valid selection replaces an empty cart. A cart that holds anything else
  shows a question, "Use the selection from the link" or "Keep my cart", and
  offers no other cart control or checkout until the buyer answers. The entry
  never merges lines.
- An invalid selection shows its own refusal with the cart's texts and writes
  nothing. It prints no raw link text: a SKU appears only when a product has it.
  A `+` is never valid in the address, encoded or not.
- Once decided, only `line`, `mode` and `cadence` leave the address, with one
  history replacement. Every other parameter stays with its bytes and has no
  effect; no price, amount or currency is ever read.
- The cart's checkout button carries
  `data-openlup-action="proceed_to_checkout"`, written from `storefrontAnchor`.
  The starter now imports that value from the experimental
  `@openlup/platform/storefront` entry.
- `PageContext` gains an optional `catalogueSettled` field, and `navigate`
  takes an optional `{ replace: true }` second argument.

A link over an emptied cart after an order was placed in the same tab cannot
create a second order: the next submit reuses the tab's checkout key and the
host refuses a changed payload under it with `starter_checkout_changed`,
`starter_checkout_paid` or `starter_checkout_not_payable`. That safety comes
from the host's refusal of a changed payload; a host that updated the order in
place would behave differently.

Migration: Upgrade adds `examples/neutral-store/shared/selection-entry.ts` and
`examples/neutral-store/test/selection-entry.test.ts`, and replaces pristine
copies of `examples/neutral-store/client/pages/storefront.ts`,
`examples/neutral-store/client/main.ts`,
`examples/neutral-store/client/context.ts`,
`examples/neutral-store/browser/journey.spec.ts`,
`examples/neutral-store/docs/customization.md` and
`examples/neutral-store/ownership.json`. If apply reports that a managed file
has local edits, keep your edits separately, restore the file from the
installed starter version, rerun apply and reconcile your edits with the
replacement. A store that owns its cart page or its `client/main.ts` keeps its
copy and gets neither the entry nor the anchor; to add them, import
`decideSelectionEntry`, `withoutSelectionEntry` and `settleCatalogueRequest`
from `shared/selection-entry.ts` in the application, and set
`catalogueSettled` from the catalogue request, or accept that the entry
validates before the catalogue answers. This upgrade requires no
installed-policy step.

### Declare 15 additional starter settings for discovery and check

`owned/settings-host.ts` now declares 15 existing starter configuration settings
(locale policy, guest contact defaults, return and hold reason subsets, checkout
initial payment window, recovery link policy, wave windows, subscription care
retention/actions/recovered window, renewal recovery and notice locales, sized
editing preferences, graduation cadence, and minimum product payable minor) with
Draft-7 Zod schemas and effect descriptions.

Upgrade replaces a pristine `owned/settings-host.ts`. For a customized copy,
merge the added declarations from the target starter. This change requires no
installed-policy step.

### Use the starter settings script to find and check configuration

The starter's agent guide shows how to find settings by goal, verify a value
edit and start the read-only settings server.

Migration: Before applying the next set's managed files, replace a pristine
`AGENTS.md` from the 1.3.0 starter with the target starter's `AGENTS.md`.
If the file has local edits, an explicit snapshot replacement refuses before
writing. Merge the target guidance into your copy, keep your edits and rerun
the managed upgrade without `AGENTS.md` in its snapshots. This documentation
change requires no installed-policy step and adds no startup refusal.

### Fix starter return reason, retry minimum and settings schemas

Starter store configurations now use `damaged` instead of `damaged_item` for
return requests so database return creation accepts every configured reason.
`renewal.retryBackoffHours` now requires positive whole hours (`>= 1`) matching
native SQL validation and documents the separate fixed 24/72/168-hour provider
failure ladder (`subscriptions.retrySchedule`). `subscriptionOffers.deliveryCycles`
and `purchase.attemptLimits` now expose strict Zod schemas and updated effect
guidance in `owned/settings-host.ts`.

Upgrade replaces a pristine `shared/renewal-config.ts`. For customized
`owned/store.config.ts` or `owned/settings-host.ts`, replace `damaged_item`
with `damaged` and ensure every retry backoff hour is at least `1`. This
change requires no installed-policy step.

### Move `shipping.rateResolver` to the packaged catalogue and report subscription policy file values

`shipping.rateResolver` is now a packaged `callback` entry in `@openlup/platform`
rather than a starter `code` declaration. `owned/settings-host.ts` removes its
local `shipping.rateResolver` descriptor and reports file values (without
descriptors) for `subscription_minimum_base_units` and
`subscription_sized_intro_phase`.

Upgrade replaces a pristine `owned/settings-host.ts`. For a customized copy,
remove any local `shipping.rateResolver` descriptor so `settings list` and
`settings check` do not refuse a duplicate packaged key. This change requires
no installed-policy step.

### The starter's checkout pages carry storefront anchors

The starter's checkout fields, submit and payment-status line carry
`storefrontAnchor` attributes. Behaviour and copy are unchanged.

Migration: Upgrade replaces pristine copies of
`examples/neutral-store/client/forms.ts` and
`examples/neutral-store/client/pages/checkout.ts`, and adds two tests. A
customised checkout page works without anchors. No installed-policy step.

### Declare seeded product physical facts

The starter takes a typed mass and a primary GTIN through its owned product
configuration. It retains the existing seed documents and identifiers when
the original physical facts are preserved.

Migration: For a pristine `owned/store.config.ts`, copy the candidate file.
For a customized file, convert each `physical` entry in place. Move the old
`netWeightG` to `netContent` with `dimension: 'mass'`, `unit: 'openlup:g'`,
`scale: 0` and the original whole grams as the decimal string `unscaled`.
Move `issuer` and `unitGtin` into `primaryUnitIdentifier` as `issuer` and
`value`, with `scheme: 'gs1:gtin'`. Keep all the original GTIN digits and the
issuer for all six demonstration entries, or carry over each corresponding
custom value. Preserve unrelated owned edits and apply the managed upgrade.
Restart and recheck `/api/config`. An unchanged seed replay requires no
installed-policy step.

If startup reports `OPENLUP_E_STARTER_PRODUCT_PHYSICAL_INVALID`, correct the
named entry from verified facts. If an issuer correction changes its retained
digest, follow “Reset an interrupted first install” for an owner-approved
rebuild of the disposable demonstration in the same Compose project.
That procedure removes all data in the demo volume. If startup reports
`OPENLUP_E_STARTER_SYNTHETIC_PHYSICAL_SIZE_INVALID`, correct the named SKU's
numeric `physicalSize` in `owned/subscription-editing.ts` to a verified whole
gram value from 1 through 2147483647. Restart and recheck `/api/config`.

## [1.3.0]

- Publishable on the npm `latest` dist-tag as `1.3.0`, from tag
  `openlup-core-v1.3.0`.

### Compatibility exception

This minor release tightens native payment settlement outside the SemVer promise.

- (a) Contract: success results of custom payment reconciliation readbacks, native renewal bindings and native webhook adapters. Action: return the provider-collected amount and currency (`amountMinor` and `currency` in readbacks, `observedMoney` in renewals) with `capturedAmountBasis: "provider_capture_v1"`; on webhook evidence, keep the basis outside the event fingerprint.
  Behaviour is specified by “records the exact amount and provenance of a %s readback before settling” and “makes replay fingerprints independent of receipt time and never invents provider occurrence time”.
- (b) Contract: amount selection in `@openlup/platform/payments/stripe` and `@openlup/platform/payments/tpay`. Action: before settling, retrying or invoicing, review readbacks flagged `provider_amount_mismatch` and webhooks answered with HTTP 409 and reason `provider_amount_mismatch`.
  Behaviour is specified by “keeps a provider success with zero collected money out of capture readback”, “records a provider success with conflicting %s without settling native payment”, “records and refuses a signed success with conflicting collected amount %s on each delivery” and “acknowledges a completed legacy receipt for $object”.
- (c) Contract: replay of completed 1.2.0 native reconciliations. Action: replay with the original key and evidence.
  Behaviour is specified by “records the exact amount and provenance of a %s readback before settling”.
- (d) Contract: native late captures on a cancelled intent or a cancelled or expired order. Action: find them with `captureReviewRequired` or `readCaptureReview`, and resolve the transaction with the provider before charging again.
  Behaviour is specified by “retains a %s order's late %s capture without paying it”.

If your legacy cart reminder job runs under its own database role, run this
grant as the database owner once after applying the reminder episode pin
migration. Replace `cart_runtime` with the role that runs the job.

```sql
GRANT EXECUTE ON FUNCTION public.commerce_enqueue_abandoned_cart_reminder_episodes(integer) TO cart_runtime;
```

The job reports `checkout_recovery_cart_runtime_grant_required` and supplies
the command for its role if the grant is missing. The built-in runtime role
already has the grant.

Apply the checkout recovery reminder guard and episode pin migrations before
using the target installer. Pinned episodes keep their timing and are exempt
from the schedule-change guard. An older pending checkout order with a wave
and no pin blocks a change regardless of age with
`checkout_recovery_schedule_change_blocked_open_episodes`.
The same refusal applies to an unpinned pending abandoned cart with a wave, a
valid draft receipt and no settlement intent. Keep the current schedule until
the blocking orders close or their carts stop qualifying.

Changed installs and reminder producers at `REPEATABLE READ` or `SERIALIZABLE`
refuse with `checkout_recovery_schedule_isolation_unsupported`. With an installed
schedule, a compacted checkout wave consumes both stages and the later stage
is skipped. With no schedule installed, historical hours identify its stage.

### Fixed

- Rank installed reader-guide recipes and upgrade narrative sections above generated `### \`packages/*/api/*.api.md\`` diff blocks in `openlup-context search`, cap repeated API-report diff matches to one per upgrade file unless `.api.md` is queried explicitly, match `PascalCase` and `UPPER_SNAKE_CASE` declaration symbols in multi-word queries, and raise the per-package declaration and source scan limit from 1,200 to 2,000 files.

Migration: This search-ranking change does not alter result shapes, CLI flags, package runtime or SQL. The declaration and source scans report `scans[].fileLimit` of `2000`.

- Improve `openlup-context search` to resolve exact exported symbols directly to their declared public package subpath via installed `package.json#exports` declaration entrypoints while keeping non-entrypoint declaration occurrences clearly marked unverified.
- Scope `@openlup/core` `.api.md` declaration snapshots to each subpath's own directory and explicit re-exports without changing any exported runtime or type symbol.

Migration: No application changes required. Snapshot scoping does not alter public exports. It removes cross-subpath duplicates from generated `.api.md` snapshots.

- Add machine-readable `FULFILLMENT_STATUS_EFFECTS` and `FulfillmentStatusEffect` to `@openlup/core/fulfillment` alongside the unchanged `FULFILLMENT_STATUS_MAP`, exposing domain stock, handover, notification, tracking, and off-track flags without UI prose or locale keys.

- Improve `openlup-context` search ergonomics and determinism:
  - Traverse declaration, application, and package-source directories in deterministic lexicographic order so bounded scans produce identical results across filesystems.
  - Add configurable result limits (`1..50`, default `8`) via `--limit <n>` / `--limit=<n>` on the CLI, `limit` on the MCP `search_openlup_context` tool, and an optional `SearchContextOptions` argument on `searchContext(...)`.

### Discover and check the starter's owned settings

Update the installed OpenLup packages together. Include the target's
`owned/settings-host.ts` as a creation in the upgrade snapshot if that path
is absent. If the file exists, preserve it and merge the following additions by hand.

Ensure the upgraded application manifest declares `"zod": "4.6.6"` in
dependencies and update its lockfile. In `owned/settings-host.ts`, add the Zod
import after the `pg` type import, extend the settings type import, annotate
`entries`, and replace the existing filter as follows:

```diff
 import type { Pool } from 'pg';
+import { z } from 'zod';
-import type { SettingsAppBindings } from '@openlup/platform/operations/server';
+import type { SettingsAppBindings, SettingsFileEntry } from '@openlup/platform/operations/server';
-  const entries = {
+  const entries: Record<string, SettingsFileEntry> = {
-      entries: Object.fromEntries(Object.entries(entries).filter(([, entry]) => entry.value !== undefined)),
+      entries: Object.fromEntries(Object.entries(entries).filter(([, entry]) => entry.descriptor !== undefined || entry.value !== undefined)),
```

Copy the six `descriptor` members with their native Zod schemas from the target
starter's `file.entries` into the existing entries for
`offer.freeShippingFromMinor`, `offer.subscriptionDiscountBps`,
`purchase.reservationMinutes`, `subscriptionCreation.editWindowHours`,
`subscriptionOffers.deliveryCycles` and `subscriptions.lifecycleNoticeRetryBudget`.
Keep your value expressions, file locations and app-specific entries.
The filter keeps declarations with missing values and omits undefined
value-only reports.
If your binding has no `file` member yet, merge the target's
`file: { configuration, entries, validate }` section using your selected
configuration and existing startup assertion. Keep the installed policy
entries value-only and preserve your connected readers and stock source.

From the app root, pass these arguments to the settings script in `AGENTS.md`:

- `list --goal "free shipping"`
- `show offer.freeShippingFromMinor --json`
- `check --json`

Confirm that the list includes the key, show reports the expected file value and
check includes the six declarations. For a value reported without a descriptor,
add the matching descriptor as above and rerun. These reads require no database
connection.

### Discover and preview settings with the package command

- Use the settings script from the extracted application root as shown in its `AGENTS.md`.
  The settings script calls the installed experimental `openlup settings`
  command. `show` and `explain` work offline. To preview, pass the proposal with
  `--value <json>` or `--value -` for stdin.
- Upgrade the managed `package.json` and `ownership.json` to the target
  extraction. Include `owned/settings-host.ts` as a creation in the target
  snapshot only if that file is absent in the application. Keep an existing
  owned file and its local bindings. Append the **Change a business setting**
  section from the target's `AGENTS.md` to the application's guide when absent.
- If the upgrade refuses because the planned host path became occupied, keep the
  local file and remove its creation from the target snapshot. Replan and apply
  the reconciled snapshots, then replay. The installed application upgrades with
  its local host bindings intact.
- After applying the snapshot, update the installed dependencies to match the
  target extraction. Use the settings script with
  `show checkout_recovery_reminders --database-url <read-capable-url> --json`
  against the intended store to verify the command and the owned binding: this
  key is read through the reader that `owned/settings-host.ts` supplies. A
  missing or unloadable binding module returns `commerce_setting_read_unavailable`
  with exit 74. A module that loads without that reader returns the same code
  with exit 1 and the hint that no connected reader exists for this key. Stock or
  reminder policy installation remains a separate deployment step.

### Use the installed renewal horizon in the starter editor

Take the target extraction's `host/editor-ports.ts` through the managed upgrade
plan and apply. If local edits cause a conflict, move them to an application-owned
file outside both snapshots and restore the exact predecessor bytes in
`host/editor-ports.ts`. Replan and apply with the same snapshots. Keep the app
stopped until the managed snapshot and installed OpenLup versions match.

The running editor reads the installed horizon on its next stock read. This
upgrade needs no separate policy write or runtime privilege.

### Preview renewal stock protection before deploying

- The settings host supplies the stock source for the selected owned
  configuration. Pass `preview --help` to the settings script to see
  the connected syntax. Preview requires a read-capable PostgreSQL connection.

### Starter catalogue unit factor

- For a pristine starter, take the target extraction's `owned/catalogue.ts`.
  It declares one `openlup:piece` per `starter:each`.
- For a customized starter, add the exact factors from `owned/catalogue.json`
  to the corresponding count units in `owned/catalogue.ts`. For a unit that
  represents one piece, use `{ canonicalUnit: 'openlup:piece', unscaled: '1', scale: 0 }`.

No database step is required.

### Show database hints during starter installation

Take the target extraction's `lifecycle.mjs` through the managed upgrade plan
and apply. If local edits cause a conflict, move the local launch behavior to
an application-owned launcher outside both snapshots that delegates to
`lifecycle.mjs`. Restore the exact predecessor bytes in `lifecycle.mjs`, then
replan and apply with the same snapshots. Keep the app stopped until the
managed snapshot and installed OpenLup versions match.

When the schedule guard refuses installation, the starter prints the existing
message first and the retry hint on the next stderr line. Other installer
errors with a database hint use the same format. Installation retains the same
exit status and refusal codes. This file upgrade requires no additional
settings write or database grant.

### Starter paid receipts and account dates

A pristine upgrade replaces the managed `host/paid-mail.ts`,
`client/pages/account.ts` and `browser/acquisition.spec.ts` with the target
extraction's files. Paid receipts use the order currency's minor-unit exponent.
The account page shows the next cycle date in the market time zone.

If apply refuses because one of those files has local edits, move the edits to
application-owned files, keeping any imports they need. Restore the pristine
predecessor at each modified managed path, then apply again. Apply installs
the target managed files and replay preserves the application-owned files.

### Starter catalogue rules

Keep your existing `owned/catalogue.ts` validator when you upgrade. The
upgrade leaves the new rules bundle and test absent. To switch to installed
rules, copy `owned/catalogue-rules.cjs` and `owned/catalogue-rules.test.cjs`
from a fresh extraction of the target starter and move your content checks
to the bundle's `validateContent`. Run `node --test owned/catalogue-rules.test.cjs`,
then `./lifecycle up` to use those rules in the operator form.

- Clarify in the starter ownership guide which extraction modes commit the installation lockfile and which local address callback results the platform accepts.

### Starter installation test

Use the target extraction's managed `test/installation.test.ts` when the
predecessor file is pristine. The test checks one idempotent write per setting
with the configured value inside a single install transaction.

For a customized test, move independent local test cases and their imports to
an application-owned test file. Restore the pristine predecessor at the managed
path, then apply the upgrade. Apply and replay keep the local file and use the
exact target bytes for the managed test. Startup refusals retain their existing
behavior.

### Find more starter settings by goal

New neutral-store extractions declare payment retry timing, checkout limits,
shipping and tax, subscription care, the displayed returns period, price
rounding, and market settings in `owned/settings-host.ts`. Use the app's
settings script with `list --goal "payment retry"` or `list --goal "flat shipping"`
to find the owned file to edit, then run `check --json` for the selected
configuration.

An upgrade preserves an existing `owned/settings-host.ts`. To add these
settings to an existing app's search, copy the new declarations from the target
starter into your binding and keep your app's values, locations and custom
entries. This step is optional. Existing bindings and app behavior continue to
work without it. The upgrade requires no installed-policy step. If the settings
check refuses after reconciliation, correct the named declaration or startup
validation error and rerun it.

## [1.2.0]

- Publishable on the npm `latest` dist-tag as `1.2.0`, from tag
  `openlup-core-v1.2.0`.

### Changed

- Document the source starter's owned language registry, configured default and named startup copy refusals. The current platform language set remains `en` and `pl`.

Migration: Existing source-starter adopters add `market.defaultLocale` and compose the owned `market` registry from `owned/market.config.ts`. Keep `locales: ['en', 'pl']` and `defaultLocale: 'en'` for the previous demonstration behavior. This documentation change adds no npm API or SQL migration.

### Starter applications from 1.1.0

Migration: Before applying this set's managed starter files, reconcile the
owned files below against a separate target extraction. Keep immutable managed
snapshots from both extractions. Add `owned/market.config.ts` **only to the
target snapshot**, using that extraction's exact bytes; it is a new owned file,
not a newly managed customization. The upgrade CLI then creates it with the
usual conflict refusal, interruption recovery and replay behavior. Leave every
other owned path out of both snapshots. After creation, keep the market file
application-owned and outside future managed snapshots.

For each uncustomized file in this table, take the target extraction's bytes
before applying managed files. For customized files, preserve local values and
apply the reconciliation described below. Do not overwrite a customized file
with the demonstration defaults.

| Owned path | Reconciliation |
| --- | --- |
| `AGENTS.md` | Merge the target's task routes, representation bounds and explicit inventory-policy installation guidance into local contributor instructions. |
| `owned/renewal.config.ts` | Add account actions and pause choices; use the configured default locale for notices. |
| `owned/store.config.ts` | Add subscription creation, the installed inventory policy and the checkout recovery reminder schedule to every configuration. Compose the locale registry. |
| `owned/acquisition-policy.ts` | Optionally adopt the local address callbacks; the existing callback-free policy remains valid. |
| `owned/copy.ts` | Keep all required application copy keys for each configured locale. |
| `owned/editor-copy.ts` | Keep all editor keys for each configured locale. |
| `owned/quote-copy.ts` | Keep quote and refusal keys for each configured locale and the explicit refusal allowlist. |
| `owned/renewal-copy.ts` | Keep all renewal notice keys, including nested paid-order text, for each configured locale. |
| `owned/demo-seed.ts` | Read product name and description with `config.market.defaultLocale` instead of `.en`. |

`AGENTS.md` is extracted from the source template. Its guidance changes have no
startup refusal of their own; preserve local authority and contribution rules
when reconciling it with the target.

#### Account actions and pause choices

In `demoSubscriptionCare()` in `owned/renewal.config.ts`, add
`subscriptionCare.actions` with all five keys. The target defaults are:

```text
actions: {
  active: ['skip', 'slide', 'order_now', 'pause', 'cancel'],
  paused: ['resume', 'cancel'],
  cancelled: ['reactivate'],
  whilePaymentBlocked: ['pause', 'cancel'],
  whilePaymentExpired: ['cancel', 'resume'],
}
```

Each value is an array without duplicates, containing only `skip`, `slide`,
`order_now`, `pause`, `cancel`, `resume` or `reactivate`; empty arrays disable
actions. Missing keys, unknown keys or invalid arrays refuse startup with
`starter_subscription_actions_invalid`. State admission applies to all actions.
The payment-state allowlists apply to actions other than `reactivate`.
To disable reactivation, remove `reactivate` from `actions.cancelled`.
Native command guards still apply.

Add `subscriptionCare.pausePresets` with
`{ allowed: ['2_weeks', '1_month', 'indefinite'], default: '2_weeks' }`.
The equivalent target helper is `choice('2_weeks', '2_weeks', '1_month', 'indefinite')`
from `shared/policy.ts`. The allowed array must be nonempty, unique and limited
to those three values, and must contain the default. Missing or invalid choices
refuse with `starter_pause_presets_invalid`.

The target also adds `subscriptionCare.retention.pausePreset: '1_month'`.
This member is optional: omission uses `pausePresets.default`. If present, it
must be one of the allowed presets or startup refuses with
`starter_retention_configuration_invalid`. Preserve the existing retention
reason mapping, local timing and three-rung retry ladder.

#### Subscription creation and representation bounds

In every configuration in `owned/store.config.ts`, add
`subscriptionCreation: { editWindowHours: 72 }`, or retain a deliberate local
whole-hour value from 1 through 720. Missing, fractional or out-of-range values
refuse startup with `starter_subscription_creation_invalid`. This is the
initial subscription snapshot's edit window; it does not rewrite existing
subscriptions or replace the separate editing policy.

No owned edit is needed for the target's existing representation defaults.
Check customized offers: `offer.maxUnits` is at most 100, each per-SKU
subscription quantity domain has maximum 99, and
`maximumBaseLines + maximumAddonLines` is at most 50. Violations refuse startup
with `starter_units_above_representation` or
`starter_lines_above_representation`, respectively. The target keeps
`maximumBaseLines: 6`, `maximumAddonLines: 12` and per-SKU quantities 1 through
99; the total `maximumUnits: 1782` is a separate commercial bound.

#### Install the renewal stock policy explicitly

In every configuration in `owned/store.config.ts`, add
`inventory: { renewalProtection: { revision: 'starter-1', renewalProtectionDays: 14 } }`.
A customized policy has exactly `revision` and `renewalProtectionDays`: a
nonblank revision and an integer day count from 1 through 3660. Missing or
invalid policy refuses startup with
`inventory_renewal_protection_policy_invalid`.

Apply the selected platform package's complete native catalogue, including
`20261123130000_inventory_renewal_protection_policy.sql`, using the database
migration procedure in this guide. Then, with a dedicated
write-capable installation connection, explicitly call
`installRenewalStockProtectionPolicy(connection, config.inventory.renewalProtection)`
from `@openlup/platform/inventory` for the configuration being installed.
Read it back with `readRenewalStockProtectionPolicy(connection)` and confirm
both revision and day count before restarting. In the disposable demonstration,
the explicit `./lifecycle up` installation step calls this installer before
the HTTP host starts; application startup itself only reads the installed
policy. Never use the demonstration seed to migrate a customer database.

An absent key reads as `{ revision: 'default', renewalProtectionDays: 14 }`;
even though the days match, it differs from `starter-1`. Startup refuses
`starter_installed_policy_drift` whenever either installed field differs from
the owned policy. Editing a file or applying file snapshots installs no policy.
For later changes, deliberately install the selected revision and days again
with installation authority, verify the readback, then restart.

#### Install the checkout recovery reminder schedule explicitly

In every configuration in a customized `owned/store.config.ts`, preserve local
values and add `checkoutRecoveryReminders` with exactly `revision`,
`abandonedCart` and `checkoutRecovery`. The target uses the historical waves.

```text
checkoutRecoveryReminders: {
  revision: 'starter-1',
  abandonedCart: [
    { stage: 'first', afterHours: 1 },
    { stage: 'gentle', afterHours: 24 },
    { stage: 'last', afterHours: 72 },
  ],
  checkoutRecovery: [
    { stage: 'first', afterHours: 1 },
    { stage: 'last', afterHours: 20 },
  ],
}
```

Use a nonblank revision and a nonempty array for each reminder kind. Each wave
has exactly `stage` and `afterHours`. Use strictly increasing integer hours
from 1 through 2147483647, with unique stages and `last` as the final stage in
each array. `abandonedCart` allows `first`, `gentle` and `last`.
`checkoutRecovery` allows `first` and `last`. Startup and installation refuse
a missing or invalid schedule with `checkout_recovery_reminder_schedule_invalid`.

Apply the target platform package's complete native catalogue, including
`20261123140000_checkout_recovery_reminder_schedule.sql`. Then run the
explicit installation step for the selected configuration. On a dedicated
write-capable installation connection, call
`installCheckoutRecoveryReminderSchedule(connection, config.checkoutRecoveryReminders)`
from `@openlup/platform/commerce/server`. Use
`readCheckoutRecoveryReminderSchedule(connection)` to confirm the revision and
both wave arrays before restarting. In the disposable demonstration,
`./lifecycle up` runs the installer before starting the HTTP host.

Database-backed startup reads the installed schedule and refuses with
`starter_installed_policy_drift` if the revision, stages or hours differ from
the owned configuration. An absent setting uses revision `default`, which
differs from `starter-1` even when the waves match. The managed
`host/paid-mail.ts` selects the recovery subject by stage and retains the
hour-based rule for legacy payloads that have no stage.

#### Locale registry and copy

The new `owned/market.config.ts` exports `market` with
`locales: ['en', 'pl']` and `defaultLocale: 'en'`. After its target-only creation,
a customized application may choose a nonempty unique subset of `en` and `pl`;
the default must be in that subset. Empty or duplicate locales refuse startup
with `starter_locales_invalid`, unsupported languages with
`starter_locale_unsupported`, and a missing or unconfigured default with
`starter_default_locale_invalid`.
Omitting the new file prevents module loading with `ERR_MODULE_NOT_FOUND`.

Import the owned `market` registry into `owned/store.config.ts` and
spread it into every `market` object, preserving local country, currency and
timezone. The target `owned/renewal.config.ts` sets `notices.locale` to
`market.defaultLocale`. A pristine file takes that change; a customized notice
locale may stay when it is in `market.locales`, otherwise notices fall back to
`market.defaultLocale`. Startup refuses unsupported notice locales or country keys
other than two uppercase letters with `starter_renewal_configuration_invalid`.
A country mapping to a platform-supported locale outside `market.locales`
passes startup validation. Notice delivery falls back to `market.defaultLocale`.
For example, mapping a country to `pl` in an English-only registry delivers notices
in English. Keep mappings within `market.locales` by removing or remapping
entries for dropped locales.

Change the two product text reads in
`owned/demo-seed.ts` to `name[config.market.defaultLocale]` and
`description[config.market.defaultLocale]`.

Preserve customized translations in the four copy files above. The target uses
`LocaleCopy` from `shared/locales.ts`; copy, editor and quote key types come
from `shared/copy-keys.ts`, and `RenewalNoticeText` comes from
`shared/renewal-config.ts`. Adopt those typed forms when adapting registries;
keep `CopyKey` exported from `owned/copy.ts` and use `quoteRefusalKeys` for
`isQuoteRefusalCode`, as in the target, so the refusal allowlist is independent
of a translation. Every configured locale must have nonblank strings for the
complete key inventory, including `renewalNoticeCopy`'s `paid` members. Extra
inactive translations may remain. The managed locale test checks coverage and
startup validation and accepts customized wording.

The same requirement applies to localized brand, store, media, product,
recovery message, return/hold choice and acquisition-address labels in owned
data, including `owned/catalogue.ts`, `owned/subscription-editing.ts` and
`owned/acquisition-addresses.ts`, even though those files need no default edit.
Missing or blank text refuses with `starter_locale_copy_missing`, naming its
path and locale. Malformed recovery state/message inventories still refuse
with `starter_recovery_configuration_invalid`.

#### Optional local address callbacks

The target's `savedAddressValidation()` in `owned/acquisition-policy.ts` adds
`local.normalizePostalCode`, `local.isValidPostalCode` and `local.normalizePhone`.
Its fictional defaults remove postal whitespace, accept two uppercase letters
and four digits, and normalize eight local phone digits to `+999` (also
accepting that prefixed form after removing whitespace, parentheses, plus and
hyphens). A customized policy may omit `local` to keep the existing fallback;
there is no new required owned member. If provided, all three callbacks must
be functions or construction refuses with `saved_address_policy_invalid`.
Use the application's own country formats. These callbacks run only when the
selected country resolves to the policy's configured country, including aliases.
Normalization can run more than once per parse. Keep the callbacks deterministic
and effect-free, without I/O, authorization checks or reads of mutable state.
The platform trims and collapses input whitespace and uppercases postal input
before normalization. Postal input and output are bounded to 24 characters and
phone input and local output to 64. Postal normalization must return a
nonempty string and `isValidPostalCode` must return literal `true` to accept;
any other result refuses the field. Return `null` to refuse a supplied phone.
A callback throw refuses the affected field with its configured policy message.

#### Managed tests that pin demonstration values

`test/e4-oms.test.ts` expects the demonstration postal and phone formats.
`test/renewal.test.ts` expects the demonstration account action lists, allowed
pause presets and both pause defaults. `test/address-outcomes.test.ts` matches
the demonstration wording for a change that applies from the next parcel.
`test/acquisition-quote.test.ts` requires the translations of three price
refusal codes to exceed 20 characters, although startup accepts any nonblank
translation. `browser/acquisition.spec.ts` ages a checkout by 21 hours and
expects two recovery reminder emails; a customized reminder schedule needs its
timing fixture and expected reminder count adapted.
`browser/acquisition.spec.ts` also uses the demonstration saved-address formats,
account actions and pause defaults. The browser specs (`browser/*.spec.ts`,
including `editor-components.spec.ts`, `e4.spec.ts`, `journey.spec.ts` and
`subscription-journeys.spec.ts`) locate controls by their demonstration labels,
such as "Back to account"; rewording owned copy requires updating those
locators. After extraction, these are application tests. If you keep the callback-free policy, narrow action lists, omit
`retention.pausePreset` or rewrite copy, adapt or replace the affected fixtures
and assertions in your application. Startup validation defines the configuration
contract.

`test/installation.test.ts` checks that installation writes the schedule from
the owned configuration and accepts valid customized waves.
`test/checkout-recovery-stage.test.ts` checks subject selection for explicit
stages and the historical hour rule for legacy payloads.

After reconciliation, apply the managed snapshots, install the target's exact
dependencies and run typechecking, build, application tests and startup checks.
Keep customized owned bytes outside the managed snapshots. Npm-only
applications have no starter-owned file migration.

## [1.1.0]

- Publishable on the npm `latest` dist-tag as `1.1.0`, from tag
  `openlup-core-v1.1.0`.

- docs: document the required owned-file migration from the 0.43.0 starter,
  using target-only snapshot entries and the existing installed upgrade CLI.
  The published 1.0.0 set did not pass exact-set qualification for starter
  upgrades and is superseded by 1.1.0; 1.1.0 qualification is recorded after
  publication. This migration guide changes no runtime or SQL.

Migration: Starter applications from 0.43.0 must add `owned/quote-shipping.ts`,
`owned/renewal-policy.ts` and `owned/catalogue.json` only to the target snapshot,
and migrate the contracts in `owned/store.config.ts`, `owned/quote-copy.ts`,
`owned/subscription-editing.ts` and `owned/catalogue.ts` before applying managed
files. Use the target extraction's bytes for pristine files; preserve local
values when adapting customized files. Follow the starter section in the
1.0.0 upgrade guide shipped with this set. Npm-only applications require no
owned-file migration. Starters targeting 1.1.0 also migrate
`owned/renewal.config.ts` with the required `subscriptionCare.retention`
mapping/default and the existing three-rung retry budget, as described in the
1.1.0 upgrade guide; this also applies when upgrading a 1.0.0 starter.

Align the current source starter and reader guidance with `MAX_CADENCE_DAYS`
(1..3660 whole days), removing the former starter database refusal above 90.
Applications continue to choose their offered cadences.

Migration: apply the matching platform package's complete native catalogue,
including `20261122190000_subscription_cadence_bound.sql`, before using longer
cadences. This change is unreleased. Checkout-command and saga-fallback replay
of stored cadence above 3660 can still quote before replay; that unreleased
development-data case remains a follow-up.

## [1.0.0]

- Preserve the experimental registry readiness code annotation in emitted declarations;
  the seven established readiness codes retain their stable contracts.

- Publishable on the npm `latest` dist-tag as `1.0.0`, from tag
  `openlup-core-v1.0.0`.
- Accept stable MAJOR.MINOR.PATCH package versions in readiness declarations;
  continue to refuse leading zeros and prerelease suffixes.

Label declaration occurrences as unverified public-import leads. Resolve the
selected application's reachable declared OpenLup packages and required Core
through Node's npm node_modules lookup, including workspace hoisting and linked
packages. Check selected versions against the owning npm lockfile and retain
application-only source scans. MCP reads accept only the selected package's
exact returned path and retain bounded ordinary-file and realpath checks.
Refuse Node package self-references instead of labelling checkout source as an
installed dependency.

Migration: no result fields or package exports change. Declaration hits do not
prove public imports; use the installed exports and examples. For hoisted npm
installs, use the installed-manifest executable recipe in the lookup README.

Add browser-safe exact catalogue quantities, canonical units, comparison and declared-unit conversion using decimal strings and BigInt. Inexact canonical values refuse without rounding.

Migration: additive exports on the existing catalog entry. Existing identifier schemas are unchanged. No database, subscription or capability change; target package set 0.44.0.

Add `cataloguePositionNetFromGross` and `allocateCatalogueDiscountedGrossTotals`
to the existing pricing subpath. They preserve the existing position arithmetic:
integer included-VAT net rounding and discount allocation by largest remainder,
with equal remainders resolved by input position.

Migration: These exports are additive and unbound. Existing quote arithmetic,
subscription agreements and independent invoice verification stay unchanged.
Callers explicitly compose the helpers with already validated position money
in one selected currency and preserve the original position order. The net
helper retains native integer-conversion errors; the allocator retains its
existing refusal messages. No data migration or activation is supplied.

- Mark unbound catalogue quantity, money and registry-observation symbols
  `@experimental`; retain the existing consumed quantity contract without the tag.

Migration: no runtime, signature or import change. The added TSDoc tags identify
experimental symbols for compatibility guidance.

Add opt-in catalogue definition/quantity/v1-draft checks, explicit refusal
fixtures and installed recipes with a copied stationery skeleton. Attribute/projection and combination fixtures reuse their owners; taxonomy, tax,
profile and promotion semantics remain explicitly pending.

Migration: Additive tooling for the next package set. Old imports and v1 canonical
bytes remain unchanged. The new Node-only `@openlup/platform/catalog/testing`
subpath and `openlup catalogue check --packs ./owned/catalogue.json --json` require
explicit JSON fixture text; the supplied file is never imported. No database migration, installation,
host wiring, publication or capability activation occurs. Upgrade all packages as
one exact set; an offline PASS is scoped evidence only.

Integrate attribute validation/projection and V2 combination owners into the
offline catalogue checker. Replace executable subjects with JSON text and the
copied executable skeleton with one static JSON fixture. Reference and refusal
observations are checked without invoking caller code; retained identities are
derived from fixture options and prove no persisted bytes or history.

Migration: For the unreleased 0.44.0 set, migrate module-based callers to
`await runCatalogExtensionConformance(JSON.stringify(subjectData))` and CLI files
to `openlup catalogue check --packs ./owned/catalogue.json --json`. Omit
`validateContent`; requested application content validation is unavailable (2).
Replace refusal callbacks with `observedCode` and `zeroEffects` records, reference
ports with resolution rows, and retained identity bytes with options. The single
entry retains report fields, deterministic ordering and the five CLI exits.
No SQL, publication, subscription changes or capability activation occurs.

Add optional inert catalogue registry observations to readiness, including the
`registry_missing_referenced_version` refusal for referenced type versions missing
from code or carrying a different digest.

Migration: additive `ReadinessInput.catalogRegistry` and `CatalogRegistryObservation`
exports on the existing readiness entry. Existing inputs keep their behaviour.
`complete: false` or a NULL installed definition digest yields existing `unknown`
readiness rather than treating hidden references as ready. The application owns observation and database identity; no boot hook, installer,
provider call or runtime activation is added. Target package set 0.44.0.

Document the unbound attribute owner beside the offline catalogue checker and
include its shared issue codes in the generated installed refusal-to-recipe links.
The recipe links include the per-slot UTF-8 text-index refusal
`attribute_projection_text_too_large`.
The checker retains its existing definitions, exact quantity and v1 draft scope;
attribute-value/projection integration remains pending.

Migration: documentation additions only. Existing APIs, strict v1 drafts and
checker exit/refusal behavior are unchanged. Owner availability and recipe links
grant no publication, serving or capability activation authority.

Declare per-subpath stable, experimental and test-support policies for the coherent 1.0.0 package set. Stable APIs follow SemVer with open unions and literal sets; symbols tagged `@experimental` remain outside the stable promise. Consumer evidence is explicitly first-party.

Migration: keep a default branch for unknown union and literal-set values. Check the generated maturity table for experimental and test-support subpaths before upgrading. No runtime behavior or package export changes.
- Allow intentional API snapshot updates with a new or modified package change fragment; retain changed `CHANGELOG.md` as a legacy route. Fragment contents are validated during release preparation.

Export `MAX_CADENCE_DAYS = 3660` from the existing browser-shareable
`@openlup/core/subscription` contract for fresh platform cadence admission.
The ten-year whole-day limit avoids the timestamp and settlement integer
overflows admitted by the former PostgreSQL integer maximum, with lateness margin.
Applications continue to own offered cadences.

Migration: fresh quotes, drafts and editor results above 3660 days now refuse.
Historical transport, stored data and completed receipts keep their integer
representation. Completed editor, native draft and renewal receipts replay before
current limits; replay above 3660 is not guaranteed on checkout-command or
saga-fallback paths that quote before replay. No released data can contain such
values: no published version admitted cadence above 120, and PR4a's widening is
unreleased. Existing SQL and starter guards still refuse above 90 pending a
separate migration.

## [0.43.0]

- Publishable on the npm `latest` dist-tag as `0.43.0`, from tag
  `openlup-core-v0.43.0`.

- Keep the shared fulfillment status facade and generated JSON neutral; provider dictionaries own translation. Canonical `packed` remains preferred and every historical display alias keeps its customer-step result.

Migration: shared status-map JSON no longer carries adapter trace columns. Consumers needing provider translation use adapter-owned dictionaries. Existing status tokens, ranks, effects and customer steps are unchanged.
## [0.42.0]

- Publishable on the npm `latest` dist-tag as `0.42.0`, from tag
  `openlup-core-v0.42.0`.

- Republish unchanged Core runtime, exports and SQL with the complete `0.42.0`
  package set. The reader guide adds the native payments upgrade notes.
## [0.41.0]

- Publishable on the npm `latest` dist-tag as `0.41.0`, from tag
  `openlup-core-v0.41.0`.

- Republish unchanged Core runtime, exports and SQL with the complete `0.41.0`
  package set. The reader guide lists Platform's new `./payments/testing` subpath.
## [0.40.0]

- Publishable on the npm `latest` dist-tag as `0.40.0`, from tag
  `openlup-core-v0.40.0`.

- @openlup/core size growth: The reader guide now ships under `docs/guide/` and is measured by its own `pack.guide` cap; the code and root documentation classes are unchanged.

- Register the platform-owned ecommerce-export and checkout-qualification event vocabulary. This adds no executor or handler and activates no provider; the host selects disjoint claim allowlists explicitly.

- Ship the reader guide under `docs/guide/`; start with `docs/guide/README.md`.
- Search the installed reader guide, package `AGENTS.md`, `README.md`, declarations and exports with `openlup-context` and its MCP tools. Upgrade questions also search `CHANGELOG.md`.
- Stop shipping the package-root `AGENT_CONTEXT.md` corpus. Result and JSON output shapes are unchanged; a hit's optional `owner` field is no longer set.
## [0.39.0]

- Publishable on the npm `latest` dist-tag as `0.39.0`, from tag
  `openlup-core-v0.39.0`.

- Republish unchanged Core runtime, exports and SQL with the complete `0.39.0`
  package set.
## [0.38.0]

- Publishable on the npm `latest` dist-tag as `0.38.0`, from tag
  `openlup-core-v0.38.0`.

Report bounded declaration and opt-in source scan coverage in `openlup-context` JSON, and show a notice when a scan reaches its file budget.

Migration: JSON consumers may receive an additive top-level `scans` array. Its conservative `limitReached` indicates the budget was reached, not that another eligible file exists; filters and other bounds still apply.

- Add opt-in `openlup-context mcp` stdio lookup for installed OpenLup context, with offline search and bounded installed-file reads. No kernel export or runtime dependency changes.

- Declare npm `keywords`, a `homepage` pointing at the package README in the
  source repository, and the issue tracker as `bugs`, so registry search and
  package pages lead to the documentation and to issue reports.

- Export `./package.json`, so tooling and agents can read the installed
  version and metadata with `import.meta.resolve("@openlup/core/package.json")` or
  a JSON import. It adds no code entry point.
## [0.37.0]

- Publishable on the npm `latest` dist-tag as `0.37.0`, from tag
  `openlup-core-v0.37.0`.

- Ship declaration maps that navigate to the packaged TypeScript sources,
  consumer-first installation guidance and release-tagged agent source citations.
- Allow Node `>=24` while
  retaining Node 24 for contributor verification. Pin exact package versions and
  upgrade the OpenLup set together.
- The tool-only installed context lookup accepts release citations only for its
  own package and installed version, and deduplicates shared canonical owners
  across the matching package set without fetching links.

- Recognize `commerce.settlement.settled`, already emitted by the platform settlement rail, in `PLATFORM_EVENT_VOCABULARY`. A known settlement fact without a registered consumer can remain pending without blocking a later paid receipt on the same order aggregate. This adds no handler, acknowledgement, delivery or SQL seed.

Migration:

Hosts using the complete vocabulary for readiness must supply an explicit owned `ignored` or `dormant` exemption for this type when they select no consumer. The claim allowlist still derives from handlers; readiness refusal for an unhandled, unexempted type is unchanged. No schema, grant or package-version change is needed in this source fix.
## [0.36.0]

- Publishable on the npm `latest` dist-tag as `0.36.0`, from tag
  `openlup-core-v0.36.0`.
## [0.35.0]

- Publishable on the npm `latest` dist-tag as `0.35.0`, from tag
  `openlup-core-v0.35.0`.
## [0.34.0]

- Publishable on the npm `latest` dist-tag as `0.34.0`, from tag
  `openlup-core-v0.34.0`.

- Republish with the complete `0.34.0` package set for Platform’s optional
  measurement consent policies. Core runtime, exports and SQL are unchanged.
## [0.33.0]

- Publishable on the npm `latest` dist-tag as `0.33.0`, from tag
  `openlup-core-v0.33.0`.

- Improve installed context results by separating nested Markdown sections,
  suppressing copied excerpts when their installed owner page is also found,
  and adding opt-in `--package-code` source search. The small generated context
  now includes migration, idempotency, provider-adapter and
  subscription/delivery owner routes.
## [0.32.0]

- Publishable on the npm `latest` dist-tag as `0.32.0`, from tag
  `openlup-core-v0.32.0`.

- Clarify that the payment retry-count helper enforces only its local numeric
  bound and does not establish retry permission or compliance; runtime behavior
  is unchanged.
- Add the Node-only `openlup-context` bin for offline lookup across installed
  package documentation. It returns source citations, supports JSON results and
  an optional bounded local code scan, and adds no runtime dependency. A root
  `AGENT_CONTEXT.md` packages excerpts of canonical guidance with source paths,
  line ranges and excerpt digests; check cited source before relying on them.
## [0.31.0]

- Publishable on the npm `latest` dist-tag as `0.31.0`, from tag
  `openlup-core-v0.31.0`.

## [0.30.0]

- Publishable on the npm `latest` dist-tag as `0.30.0`, from tag
  `openlup-core-v0.30.0`.

## [0.29.0]

- Publishable on the npm `latest` dist-tag as `0.29.0`, from tag
  `openlup-core-v0.29.0`.
## [0.28.0]

- Publishable on the npm `latest` dist-tag as `0.28.0`, from tag
  `openlup-core-v0.28.0`.

## [0.27.0]

- Publishable on the npm `latest` dist-tag as `0.27.0`, from tag
  `openlup-core-v0.27.0`.
## [0.26.0]

- Publishable on the npm `latest` dist-tag as `0.26.0`, from tag
  `openlup-core-v0.26.0`.
## [0.25.0]

- Publishable on the npm `latest` dist-tag as `0.25.0`, from tag
  `openlup-core-v0.25.0`.

- Keep active subscriptions unchanged when the retry ladder is exhausted; the compatibility function emits no pause event and retains historical paused-row recovery.

Migration notes: Exhaustion no longer changes an active subscription to paused. Existing paused records are not rewritten; explicit customer lifecycle commands and historical recovery remain separate.
## [0.24.0]

- Publishable on the npm `latest` dist-tag as `0.24.0`, from tag
  `openlup-core-v0.24.0`.

- Require Zod `^4.6.6` to fix GHSA-mrhx-c7xc-m3w5; oversized constrained
  collections fail before element validation accumulates errors. Public exports
  and accepted bounded inputs are unchanged.

- Republish the remaining APIs, runtime behavior and shipped SQL unchanged from `0.23.0`.

Migration: upgrade the complete set together for exact internal peers; core introduces no API or schema migration. The Zod floor above changes validation of oversized constrained collections.

### Known limitations

The fulfillment status map retains localized adopter labels; hosts still need injected labels or internationalization keys.
## [0.23.0]

- Publishable on the npm `latest` dist-tag as `0.23.0`, from tag
  `openlup-core-v0.23.0`.

- Republish unchanged APIs, runtime behavior and shipped SQL from `0.22.0` as part of the complete `0.23.0` package set.

Migration: upgrade the complete set together for exact internal peers; core introduces no API or schema migration.

### Known limitations

The fulfillment status map retains localized adopter labels; hosts still need injected labels or internationalization keys.
## [0.22.0]

- Publishable on the npm `latest` dist-tag as `0.22.0`, from tag
  `openlup-core-v0.22.0`.

- Add pure fulfillment status, tracking-progress, current-parcel and canonical
  fact-parser helpers to the existing `./fulfillment` subpath. Generic fact types
  retain their names; narrowed fact aliases use the `Canonical` prefix. New
  fulfillment re-exports carry the same `@beta` annotation as existing facts.

Migration: existing platform fulfillment imports remain compatible re-exports;
no application import or schema migration is required.

### Known limitations

- `FULFILLMENT_STATUS_MAP` carries localized adopter labels. Replace them with host-injected labels or internationalization keys before any stable-framework claim.
## [0.21.0]

- Publishable on the npm `latest` dist-tag as `0.21.0`, from tag
  `openlup-core-v0.21.0`.

- Republish unchanged APIs, runtime behavior and shipped SQL from `0.20.0` as part of the complete `0.21.0` package set.

Migration: upgrade the complete set together; core introduces no API or schema migration in this release.

## [0.20.0]

- Publishable on the npm `latest` dist-tag as `0.20.0`, from tag
  `openlup-core-v0.20.0`.

- Republish unchanged APIs, runtime behavior and shipped SQL from `0.19.0` as part of the complete `0.20.0` package set.

Migration: upgrade the complete set together; core introduces no API or schema migration in this release.
## [0.19.0]

- Publishable on the npm `latest` dist-tag as `0.19.0`, from tag
  `openlup-core-v0.19.0`.

- Republish unchanged APIs, runtime behavior and shipped SQL from `0.18.0` as part of the complete `0.19.0` package set.

Migration: upgrade the complete set together; core introduces no API or schema migration in this release.

## [0.18.0]

- Publishable on the npm `latest` dist-tag as `0.18.0`, from tag
  `openlup-core-v0.18.0`.

- Republish unchanged APIs, runtime behavior and shipped SQL from `0.17.0` as
  part of the complete `0.18.0` package set.

Migration: upgrade the complete set together; core introduces no API or schema
migration in this release.

## [0.17.0]

- Publishable on the npm `latest` dist-tag as `0.17.0`, from tag
  `openlup-core-v0.17.0`.

- Republish unchanged APIs, runtime behavior and shipped SQL as part of the
  complete `0.17.0` package set.

Baseline evidence (2026-10-20): published `0.16.0` tarball 161,232 packed bytes,
SHA256 `48abf4ea8ddc446b8d6e2c610801e2cfcbe5575743bd5a61fbb8b8b50a2b36a3`.
The initial `0.16.0` release-gates baseline is retained under S1 option B.

## [0.16.0]

- Publishable on the npm `latest` dist-tag as `0.16.0`, from tag
  `openlup-core-v0.16.0`.

- Add optional logical module selection, dependency/entry contracts, module-qualified bindings and module diagnostics to experimental `./readiness`. Each selected module retains an independent schema requirement within one artifact.

Migration: additive API; existing manifests and loaded packages that omit module fields keep byte-identical readiness reports and binding keys. To opt an artifact in, observe `LoadedPackage.modules` and supply exactly one manifest `module` per selected id, with its logical kind, provided entries and in-artifact dependencies. Bind ports, triggers and routes as `package/module:id`; keep artifact kind/version and environment keys unchanged. Mixed modes, missing dependencies/entries and duplicate module/event/schedule/route ownership refuse using existing codes. Empty selections need no contributions; disabled modules need no bindings or schema probe. Inspect optional issue `module` when diagnosing module/schema failures. No release, publication or activation is performed by this change.

## [0.15.0]

- Publishable on the npm `latest` dist-tag as `0.15.0`, from tag
  `openlup-core-v0.15.0`.

- Republished unchanged.

## [0.14.0]

- Publishable on the npm `latest` dist-tag as `0.14.0`, from tag
  `openlup-core-v0.14.0`.

- Add experimental `buildGroupedPostgresSchemaProbe`, `decodeGroupedPostgresSchemaRows` and `PostgresSchemaCatalogEntry` on `./readiness` for one ordered, parameterized PostgreSQL catalog read with table, column and exact function-overload shapes. The strict decoder refuses incomplete or malformed rows without exposing catalog bodies.

Migration: additive API; existing scalar probes, observations, readiness codes and deadlines remain unchanged. Catalog rows use jsonb text, definition-string/null aggregates and raw pg_policy values; the decoder accepts text only. Hosts retain connection, snapshot, identity, digest and admission ownership. This preparation targets the 0.14.0 MINOR set; merging it does not publish packages.

## [0.13.1]

- Publishable on the npm `latest` dist-tag as `0.13.1`, from tag
  `openlup-core-v0.13.1`.

- Republish the unchanged core API and implementation with the repaired outbox publication as the complete `0.13.1` package set.

## [0.13.0]

- Publishable on the npm `latest` dist-tag as `0.13.0`, from tag
  `openlup-core-v0.13.0`.

- Add experimental outbox envelope/handler descriptors, structural validation, job lease and candidate readiness contracts.
- Check package inventory, event ownership/coverage, actual bindings and qualified schema observations before admitting a new candidate.

Migration: existing exports remain; compose the selected rail and bind its schema probe before activation. Unknown observations refuse the new candidate and do not stop a serving version.


### Changed

- `AGENTS.md` gains a required "Using this package in an application" section: do not edit or
  patch the installed package, change behaviour through its seams, and upgrade every
  `@openlup/*` package together. `docs:check` refuses a guide without it.

## [0.12.0]

### Removed

- **API REMOVAL: the `./checkout` subpath.** It held only an
  `Idempotency-Key` header-shape helper that no checkout path used.

  Migration: replace

  ```ts
  import { validateCheckoutIdempotencyHeader } from "@openlup/core/checkout";
  ```

  with an application-owned validator, or delete the call if, like the
  reference checkout, your checkout carries its idempotency key in the
  request body.

### Changed

- **BEHAVIOUR CHANGE for the subscription status matrix.** `cancelled` is no
  longer terminal: `cancelled -> active` is now an allowed edge. This is the
  owner win-back that the managed SQL guard
  `public.subscription_guard_status_transition` already admits. Only the new
  `reactivateSubscription` takes that edge. `resumeSubscription` still leaves
  `paused` only and still refuses a cancelled subscription. `completed` stays
  terminal. A caller that treated `cancelled` as final must now expect a
  reactivated subscription to renew again.
- **BEHAVIOUR CHANGE: an exhausted retry ladder now has a modelled outcome.** A
  renewal whose refusals ran past the last rung may pause an active
  subscription through `pauseSubscriptionForExpiredDunning`, which is the
  sanctioned non-payment rule. It is the only engine path that suspends a live
  subscription for a reason the owner did not choose. A ladder cut short by a
  terminating refusal class, or a failure that still has a retry after it, is
  refused as `dunning_not_exhausted` and leaves the subscription active.
  `recordPaymentFailure` is unchanged and still never touches the subscription.
- `SubscriptionEngineErrorCode` gains `missing_payment_method` and
  `dunning_not_exhausted`. An exhaustive `switch` over the union must handle
  both.

- `release-gates.json` sets `packageRelease.versionRule` to `0.N.P`. Below
  1.0 every `@openlup/*` package carries one set version: a minor set for any
  API, behaviour or schema change, a patch set for a fix only.

  Migration: a tool that reads `versionRule` expects the set rule. Before:
  `"versionRule": "0.<n>.0"`. After: `"versionRule": "0.N.P"`.

- Publishable on the npm `latest` dist-tag as `0.12.0`, from tag
  `openlup-core-v0.12.0`.
- Publishable on the npm `preview` dist-tag as `0.11.0`, for source preview
  `openlup-source-preview/11`.
- Publishable on the npm `preview` dist-tag as `0.10.0`, for source preview
  `openlup-source-preview/10`.
- Publishable on the npm `preview` dist-tag as `0.9.0`, for source preview
  `openlup-source-preview/9`.
- Publishable on the npm `preview` dist-tag as `0.7.0`, for source preview
  `openlup-source-preview/7`.
- Publishable on the npm `preview` dist-tag as `0.6.0`, for source preview
  `openlup-source-preview/6`. Directory `npm publish` stays refused.

- **BREAKING for `slugSchema`'s accepted language.** The `./catalog` schema no
  longer trims its input, so a slug with leading or trailing whitespace is now
  rejected rather than normalised and accepted, which is what the published
  `catalogSlugFormat` it tests against always described. A caller that relied on
  that normalisation must trim before validating.
- **BREAKING for the retry ladder's semantics.** `nextRetryAttemptAt` now
  TERMINATES past the end of the ladder instead of capping at its last slot: an
  attempt beyond the configured backoff length answers `null`, which is the pause
  signal, rather than repeating the final interval forever. The stored schedule
  this kernel mirrors has always terminated, so the two rails now agree; the
  previous capping behaviour meant a caller asking for attempt 4 (or 9) was told
  a fourth charge was scheduled when none was. Callers that guarded with
  `attempt <= maxRetryAttempts()` before calling should drop the guard — asking
  for the next slot IS the decision, and a second copy of the budget check is how
  the two rails drifted apart in the first place.

### Added

- `AGENTS.md` ships in the tarball. It states the package's kind and each
  subpath's maturity, gives one wiring example that compiles in CI, points to
  the shipped sources and declarations, and lists the readiness codes the
  package raises (none yet).
- `release-gates.json` schema 5 declares the package kind (`"kind": "kernel"`)
  and splits the pack budget. Code files (dist JavaScript, declarations and
  shipped sources) and root documentation and metadata files each have their
  own caps on packed bytes and files; the tarball total stays as a backstop.

  Migration: a tool that reads `release-gates.json` checks `schemaVersion: 5`.
  Before: `"pack": { "maxPackedBytes": …, "maxFiles": … }`. After: `"pack": {
  "code": { "maxPackedBytes": …, "maxFiles": … }, "docs": { … },
  "maxPackedBytes": …, "maxFiles": … }`.
- Add neutral checkout recovery evidence, method, operation and action contracts
  to the existing payment surface. They describe guidance only and do not change
  payment admission, renewal classification or enabled payment methods.
- Export neutral lookup normalization from `./company-identity` for extensions.

- `SUBSCRIPTION_STATUS_TRANSITIONS`, the frozen status matrix, and
  `canTransitionSubscriptionStatus` on `./subscription`. The matrix mirrors the
  managed SQL guard over the engine's four statuses, and a contract test
  enumerates every ordered pair.
- `reactivateSubscription`, the win-back from `cancelled`. It needs a stored
  payment method and restarts the schedule `RESTART_LEAD_DAYS` (two) days out,
  never earlier than the stored `nextCycleAt`.
- `isDunningLadderExhausted(cycle, cadence?)` on the retry ladder. It holds when
  a cycle is `payment_failed`, has nothing scheduled, and its attempt is past
  `maxRetryAttempts(cadence)`.
- `pauseSubscriptionForExpiredDunning` and
  `resumeSubscriptionFromExpiredDunning`. The resume is the customer's recovery
  from the non-payment pause: it takes an optional replacement method, skips the
  uncollected cycle, and restarts the schedule like a win-back.
- `recordPaymentFailure` takes an optional `cadence`, so a deployment ladder
  reaches the schedule and the exhaustion check alike. Callers that pass none
  keep the shipped ladder.
- `recordPaymentFailure` accepts an optional neutral `failureClass` and passes it
  to the canonical retry-ladder decision. Existing callers remain
  source-compatible. The shipped terminating-class set is exactly
  `["hard_do_not_retry"]`: that refusal gets no later rung, while every other
  class keeps the existing 24h/72h/168h schedule.
- Class-aware retry termination on `./subscription`.
  `CycleRetryCadence` gains an optional `terminatingFailureClasses`, the new
  `ladderTerminatedByClass(failureClass, cadence?)` answers whether the REASON
  for a refusal ends the ladder, and `nextRetryAttemptAt` / `shouldScheduleRetry`
  take an optional trailing `failureClass`. `DEFAULT_CYCLE_RETRY_CADENCE` ships
  only `hard_do_not_retry`. The predicate fails open for an absent or unlisted
  class, for a listed class the taxonomy does not recognise, and for a listed
  class that `failureClassDecision` still permits. Only explicit membership plus
  the taxonomy's existing refusal can end the ladder early.
- Injectable retry cadence on `./subscription`: `CycleRetryCadence` and the
  frozen `DEFAULT_CYCLE_RETRY_CADENCE` (24h/72h/168h). `nextRetryAttemptAt`,
  `shouldScheduleRetry` and `maxRetryAttempts` each take an optional cadence and
  default to the shipped one, so a deployment can publish its own ladder without
  forking the kernel and nothing changes for a caller that passes none.

- Pack budgets raised (packed 98 KiB -> 106 KiB, unpacked 448 KiB -> 480 KiB;
  file count unchanged at 186): the new allocation kernel ships as one source file
  plus its two build artifacts, and its adopter-facing JSDoc — the floor-clamp
  rule, the two-line split rationale and the failure-versus-throw split — is most
  of the added bytes. The docs are the deliverable, so the budget moves rather
  than the docs. Measured, not estimated: clean base packs 98532/446519/183 and
  this change packs 106488/475826/186.
- Experimental bundle target-price allocation on `./pricing`:
  `allocateBundleTargetPrice`, the pure kernel that turns ONE operator-set price
  for a composed bundle into exact per-component money. Largest-remainder
  (Hamilton) split weighted by each component's own reference subtotal, all in
  BigInt, ties broken by component code so output never depends on input order.
  Two rules bound it — a component never allocates below its minimum payable per
  unit (and a component priced under that minimum is held to its own reference
  price, because no floor may lift a component above what it is worth), and never
  above its reference unit price. A quantity whose allocated subtotal does not
  divide evenly emits TWO lines rather than a rounded unit price, so the
  `unitPrice x quantity === lineSubtotal` identity every quote line refines still
  holds. The single asserted invariant is that the emitted lines sum to the target
  exactly. Three refusals stay data rather than exceptions: nothing to weigh
  against, a target above the sum of the parts, and a target that cannot cover
  every minimum payable. No clock, no randomness, no I/O.
- Line-scoped `bundle` component in the pricing breakdown vocabulary, with an
  optional `bundle_allocated_discount_minor` on the line input: positive on the
  way in, emitted as one negative component, absent or zero emits nothing. It is
  line-scoped rather than order-scoped because a bundle prices a subset of the
  cart, and refunding one line must return exactly what that line was charged.
- Pack budgets raised (packed 90 KiB -> 94 KiB, unpacked 416 KiB -> 432 KiB,
  files 180 -> 186): one new kernel module ships as a source file plus its build
  artifacts and their maps, and its adopter-facing JSDoc is most of the added
  bytes. The docs are the deliverable, so the budget moves rather than the docs.
- Experimental payment-method lifecycle vocabulary on `./payment`: the five
  transitions a rail may report about a method it holds on file
  (`method_registered`, `method_updated`, `method_revoked`, `method_expired`,
  `method_suspended`), the neutral event an adapter translates its own event
  names into, and the three published facts (`schemeLabel`, `lastDigits`,
  `expiresAt`) a transition may carry — never the instrument number. Plus two
  pure helpers: `endsStoredMethodUsability`, the single place that answers
  whether a transition means the method can no longer back a charge (a rotation
  is not a death), and `expiryInstantFromMonthYear`, which pins the convention
  that a month-and-year validity runs to the LAST instant of that month in UTC.
  No rail is named and no clock, network or storage is read.
- Pack budgets raised (packed 88 KiB -> 90 KiB, unpacked 400 KiB -> 416 KiB): the provider-capability contracts
  add ~0.9 KiB of shipped declarations and their adopter-facing JSDoc; the
  docs are the deliverable, so the budget moves rather than the docs.
- (formatting) the block-reason alias is declared single-line so the
  generated declaration snapshot carries no trailing whitespace.
- Experimental payment-provider capability contracts on `./payment`: a
  descriptor an adapter publishes so renewal and dunning can decide from
  CAPABILITIES — whether stored consent evidence must be read and whether it
  is chargeable unattended, which provider flow an unattended charge uses,
  what payer context the request needs, and what a stored method must satisfy
  before a charge — plus a registry contract keyed by provider kind. Types
  only, with no provider named and no runtime consumer yet; branching on
  provider identity is unchanged.
- Experimental payment-failure taxonomy on `./payment`: a pure classifier that
  resolves a refusal into one of seven neutral classes from optional evidence
  (scheme retry advice, adopter-asserted neutral hints, an opaque decline code
  read through an adopter-supplied hint table, and the internal reason key),
  with a documented precedence order, a frozen per-class retry decision record,
  and a scheme retry ceiling helper pinned at 15 attempts per 30 days. The
  kernel embeds no acquirer code tables and has no runtime consumer yet; retry
  scheduling is unchanged.
- Experimental provider-neutral payment-decline evidence on `./payment`, with
  a provider code (never free-form prose) and retryability hint that lets
  adopters classify synchronous PSP refusals without persisting customer data.
  Extended with optional `declineCode` and `adviceCode`, so a refusal keeps the
  finer bank reason and the provider's retry recommendation — both codes, never
  messages — for a later classification policy to read. Extended again with
  optional `neutralReasonHints`, so an adapter can carry its OWN reading of a
  refusal — already translated out of its code vocabulary — and a classifier
  never has to learn which adapter refused.
- `PAYMENT_FAILURE_CLASSIFICATION_SOURCES` on `./payment`: the classification
  sources published as a value as well as a type, so a boundary schema can
  validate `decidedBy` against the kernel's own vocabulary instead of restating
  it. The type is unchanged and still derives from the same four members.
- Additive `evaluatePromotionAdjustmentsV2` API in the existing candidate
  `./promo` subpath. It chooses one best product and shipping adjustment,
  interprets product percentages as target-effective basis points against a
  trusted reference subtotal, and requires an adopter-defined product floor.
  The legacy evaluator and DB-shaped types remain unchanged for compatibility;
  downstream applications can adopt the package boundary before any separately
  flagged runtime cutover.
- Experimental `./fulfillment` normalized-fact contract with explicit schema,
  strict N/N-1 parsing, adopter-supplied canonical-status validation,
  discriminated provenance, application-minted evidence references, comparable
  provider ordinals, deterministic fingerprint/dedupe, and self-contained
  transition-conflict diagnostics with strict stream/decision validation.
- The then-current package identity and extracted-root governance evidence;
  this is historical evidence, not authorization for a separate repository or
  release channel.
- Package-local documentation and governance material for the portability
  boundary.
- Candidate and experimental maturity metadata for the package surface.

### Changed

- Marked candidate/experimental declarations `@beta` and testing-only
  declarations `@internal`, without changing package exports or runtime shapes.
  Removed the private `./testing` neutrality matcher after moving all packaged
  leak classes into the packed-artifact audit.
- Reclassified all declaration snapshots as private package-surface drift proof;
  this changes no exports, runtime behavior, dependencies, or publish refusal.
- Raised the reviewed packed/unpacked artifact ceilings by 4/16 KiB to admit
  the additive promo v2 declarations and implementation.
- Replaced public-surface and freeze language with the private package-surface
  inventory: 16 current exports have package smoke evidence but no public
  stability claim.

### Removed

- Removed the unused `./external-effects` API, implementation, snapshot, and
  self-conformance fixture before any public release. The application
  one-writer cleanup left no runtime consumer, so external-effect retry
  semantics stay adopter-owned instead of becoming a fourth core concern.

### Security

- Recorded the private vulnerability-reporting contact for this proof package.

## Release Status

Versions up to `0.11.0` were published on the npm `preview` dist-tag without
sections of their own, so the `0.12.0` section also lists the changes they
carried. A release-preparation pull request turns the Unreleased section into
the next version's section; its release tag and npm record when it is
published. No version establishes a stable package API or supported upgrade
channel.
