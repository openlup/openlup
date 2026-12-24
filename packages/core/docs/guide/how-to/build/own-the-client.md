# Own the client

Requires starter 1.6.0 or later; check `.starter-origin.json`.

The owned-client build integration and the fixture proof and state-list
commands shown here first ship in the 1.6.0 starter. If you use an older
starter, including 1.5.1, upgrade the starter first.

Copying the client from the application root install with
`./lifecycle scaffold client` and `"dependencyMode": "application"` first ship
in the 1.7.0 starter.

`./lifecycle origin` reports extraction provenance. For an upgraded store,
follow the [starter upgrade procedure](../../upgrade/application-files.md)
to run `openlup upgrade plan`, reconcile conflicts and run `openlup upgrade apply`.
Run `./lifecycle ownership` and check the applied inventory for `ownedClient`.
Confirm that `lifecycle.mjs` dispatches both proof commands and `package.json`
lists both proof scripts. Run `./lifecycle preview --states --json` to check state
listing.

## Copy the checkout client

After `npm ci` at the application root, run `./lifecycle scaffold client`.
The command copies the React storefront modules (`main.tsx`, `entry-server.tsx`,
`storefront-views.tsx`, `cart.tsx`, `configurator.tsx`, `checkout.tsx`,
`payment-status.tsx`, `recovery.tsx`, `account.tsx`, `auth.tsx`,
`payment-repair.tsx`, `terms.tsx`, and `style.css`) into `owned/client/src/`
and declares them in `owned/storefront-proof.json` if it is absent or matches
the exact shipped bytes. The application builds both client assets (`dist/`) and the
data-in/HTML-out SSR entry (`dist-server/entry-server.js`) for `/`,
`/products`, `/products/:slug`, `/terms`, and `404`, while `/cart`,
`/build-your-box` (`/skomponuj-pakiet`), `/checkout`, `/account`, `/auth/*`,
`/account/payment/recover`, and managed `/admin` stay client-rendered or
host-isolated. Replace
`owned/client/src/style.css` to restyle the
copied UI while meeting keyboard, focus, `320px`/`200%` reflow and payment-term
readability rules described in the starter's customization guide. If you have edited the printed proof file, merge the printed
`host` entries. Use `./lifecycle scaffold client --list --json` to see the
available blocks and their anchors.

Run `npm run dev -- --data-mode fixture`, then open
`/api/fixtures/state/cart.with_selection` on the printed development origin.
Continue from the managed cart to the owned checkout. Fixture pages display
“Fixture preview. Orders and payments are simulated.” Run `npm run proof:fixture`
to check the built client against the installed fixture catalogue. The copied
client uses the application's root npm install.

### Recover a partial scaffold

Use exclusive access for in-place edits during scaffold and while resolving
retained directory entries. If scaffold stops after copying the client, keep
the copy and inspect the printed recovery directory under `owned/.scaffold-<id>/`.
From the application root, if `owned/storefront-proof.json` is absent and
`original-proof` is a regular file, restore it using the printed path.

```sh
node -e 'require("node:fs").linkSync(process.argv[1], "owned/storefront-proof.json")' -- 'owned/.scaffold-<id>/original-proof'
```

If the destination is absent and there is no original, use the same command
with the staged `proof.json`. The link fails if another save occupies the
destination. When a regular destination exists, keep it, reconcile any
retained edits and merge `host` from the staged proposal. Inspect a
nonregular entry without following it and resolve it under exclusive access
before publishing a regular proof file. Run `npm run proof:fixture` before
removing the recovery directory.

## Split checkout into contact, delivery and payment steps

Start with the [shipping threshold](customize-the-starter.md#change-the-free-shipping-threshold),
`owned/store.config.ts` and the theme for changes to prices or appearance.
Copy the client only for changes that need new views. On a starter whose
`CheckoutView` supports `layout`, use the [scaffold](#copy-the-checkout-client)
once. You maintain the files in `owned/client/` from then on.

On a clean starter with the recipe, run the browser example before
scaffolding. It builds the template in a temporary directory. Install
the starter's browser dependencies first.

```sh
npm run test:browser -- --project=fixture_preview browser/fixture-mode.spec.ts --grep "checkout recipe"
```

After scaffolding, run `npm run dev -- --data-mode fixture`. From the same
store try `/cart` and `/build-your-box`. Save a selection to the cart or
continue straight to checkout. Compare `/checkout` (one page) with
`/checkout?layout=steps` (three steps). To make the three steps the
default, replace the layout expression with `layout="steps"` on
`CheckoutView` in `owned/client/src/main.tsx`. Edit field groups in
`owned/client/src/checkout.tsx` and mobile spacing in `style.css`.
The same form and quote review stay mounted. Going back to edit the
delivery address requires a fresh review and consent. The final step
submits the order once and then hands off to payment. The preview
simulates pending address tax. Verify the destination rules separately
against your PostgreSQL profile before accepting orders.

When using this layout, keep the `enter_delivery` action on the button
after email, first name, last name and phone. Keep `review_order` on
the button after the address fields. The default proof clicks these
buttons before filling the next group and only ticks checkout consent
on the review screen. Keep `place_order` on the final submit button.
Check your default layout on a narrow screen after scaffolding.

```sh
npm run proof:fixture -- --scenario duplicate_submit --width 320
npm run proof:postgres -- --scenario duplicate_submit
```

## Quiz to cart without replacing the buyer's selection

Open `/build-your-box?quiz=1` in the generated client. Choose items and
a purchase mode. A quiz answer sends the SKU, quantity, mode and optional
cadence through the cart's selection entry. The cart checks the current
catalogue and asks before replacing a different selection. Keep the
existing cart or explicitly use the proposal. Leave prices and consent
out of the link. See [mixed cart limits](../../reference/limits.md#mixed-cart-with-a-subscription-and-a-one-time-product)
before offering different purchase modes together.

## Keep a mode per cart line

On a starter configured for a local [mixed cart](../../reference/limits.md#mixed-cart-with-a-subscription-and-a-one-time-product),
open `/cart`. Choose **Every delivery** or **This order only** for each
line. Use the plus button to buy a second unit of the same SKU in the
other mode. By default, one delivery interval applies to every recurring item;
with `offer.independentRenewals: true` in a migrated native PostgreSQL sandbox,
each recurring line can choose its own interval. Opening the configurator with
a saved version 2 cart reuses the line editor, so both entries survive a return
visit.

The managed client and the React scaffold share the editor operations in
`shared/cart-draft.ts`. Preserve each `lineKey` on quantity and mode
changes. A new line needs a fresh key. When two loose lines match by SKU
and mode, the editor combines their quantities. In host code, build links with
`selectionEntryPath(locale, selection)` in `shared/selection-entry.ts`.
Pass the same version 2 selection through quote review and checkout.
Verify each line and the renewal terms again when the selection changes.

If the source starter requires [automatic delivery alignment](customize-the-starter.md#require-automatic-delivery-alignment-for-new-purchases),
wait for the sale products from `storefront.catalogue` or the server-rendered
page. Keep the configured products for account and order history. An empty
sale list is valid. On failure, withhold new purchase controls and let the
buyer remove items or resume a pending payment.

Use `saleBundleCards(config, products)` for listings and pass the same products
as the fifth argument to `lineActions(config, cart, line, product, products)`.
Show only the returned options. A stale selection needs an explicit choice
before conversion. Hide its delivery interval and alternate add button.
Use `cartModes` for single-mode drafts and the configurator. Test a saved
bundle with alignment turned off and again after restoring it.

### Offer separate renewal intervals

When `offer.independentRenewals` is enabled alongside
`offer.purchaseSelectionVersion: 2`, a custom configurator can build grouped
selections with `withPlan` from `shared/cart-draft.ts`. Present **every**
group in `renewalSchedule.groups` (products, interval, shipping and total) before
collecting consent and reconfirm after any edit; the first interval alone cannot
describe the purchase. When a subscriber edits one group later, show both totals
including shipping so threshold changes stay visible.

### Save a cart across devices

When `offer.savedCartDays` is positive and the host binds `savedCartPool`, a
custom client can read, save and load cross-device selections through
`account.cart` (`{ action: 'read' }` returns the current `scope`, `revision` and
saved selection; `{ action: 'save', scope, revision, cart }` stores the current
v1 or enabled v2 cart). Keep imported selections in tab memory until saved,
check revisions before loading, and ask the buyer to review again after
`starter_cart_conflict` rather than merging or retrying automatically. Clear
imported choices on sign-out or session expiry.

## Supply your own client

Put your source under `owned/client/`. Build with your framework and include
`index.html`. To serve a one-off build, pass `--static-root <build-directory>`
to the starter's `start` npm script from the application root.
For a database-less fixture preview, provide the
[required proof file](resume-checkout-in-the-browser.md#preview-and-prove-without-a-database),
add `--data-mode fixture` and include an explicit `<body>` in each HTML page so
the host can insert the fixture banner.

### Declare a client build

Give `owned/client/` its own
`package.json`, npm lockfile, `tsconfig.json` and `typecheck` script. List the
browser framework and build tools in the unit package. Import OpenLup packages
from the application root. On macOS or Linux, install the unit's dependencies
with `npm --prefix owned/client ci`.

Add this object under `host` in `owned/storefront-proof.json`.

```json
{
  "client": {
    "directory": "owned/client",
    "buildCommand": "npm run build",
    "outputDirectory": "dist",
    "paths": ["/configure"]
  }
}
```

The starter's `build` script runs the declared build command and its
`typecheck` script runs the unit's typecheck script. The managed TypeScript
project and default test discovery exclude the unit. Run its tests with its own
runner. `./lifecycle up` installs the unit in the application image. Start the
host with the declared build configuration to serve its output. Include an
`index.html` with an explicit `<body>` and load scripts from external files.
This contract supports static client builds.

For a manually configured React/Vite unit that uses the starter's root
dependencies, set `"dependencyMode": "application"` alongside
`"buildCommand": "vite build"`. If you declare a development server, use
`"command": "vite"`. Keep `owned/client/tsconfig.json` and run `npm ci` at
the application root. Application mode requires the pinned root install and
its lock entries. If an entry is missing, run `npm install` at the application
root and commit the lockfile.
Remove the unit's package manifest, npm lock or shrinkwrap, and
`node_modules` in the unit or directly under `owned/` before using this mode.

A prefix owns that path and its descendants. Use `"paths": "all"` for the whole
storefront. For a prefix build, set the bundler's asset base to `/_owned-client/`
and link to managed pages using ordinary page navigation. The host refuses
prefixes that shadow managed assets. Keep both checkout pages managed when
adding a configurator. If you own checkout, call
`rememberCheckoutPurchase(sessionStorage, config.id, answer.value)` from the
shared checkout bindings after a successful checkout or resume. The managed
payment-status page and sandbox proof read that purchase record in the same tab.

For the unit's TypeScript paths, map `@starter/shared/*` and `@starter/owned/*`
to the `shared` and `owned` subdirectories of the generated client declarations.
Use the output directory from the starter's declaration-only TypeScript
configuration. In the bundler, map the same aliases to `../../shared` and
`../../owned` relative to the unit to bundle the corresponding modules.

Pass `--data-mode fixture` to the starter's `dev` npm script for the
database-less edit loop. To start your own development server alongside it,
set `host.client.development.origin` to a loopback address such as
`http://127.0.0.1:4321` and `host.client.development.command` to the shell
command that starts your server at that address. Proxy `/api` to the address
in `OPENLUP_DEV_HOST`, preserving `Host`, `Origin` and session cookies. Open
fixture addresses on the development origin to start a session there.

Run `./lifecycle proof fixture` and `./lifecycle proof postgres` from the
application root. Both tiers use the declared configurations and widths and
include the store's specs under `owned/browser/`. With a supplied PostgreSQL
database, use one configuration per run. Set `host.surfaceClients`, for example
`{"product":"owned"}`, when a prefix takes over a named proof surface. A whole
storefront build defaults to owned surfaces. Selection entries inherit the
cart assignment. Set `host.selectionEntryClients`, for example
`{"one_time":"owned"}`, when an entry opens an owned page while the cart stays
managed. Each key must have a matching route in `routes.selectionEntry`. An
`owned` assignment requires `host.client` to serve that route.

For an owned checkout, point the selection flow at `routes.surfaces.checkout`
and send creates from that page's main frame. If a whole-client declaration
omits the checkout route, the proof accepts creates from its owned main-frame
pages. The verdict records the serving build and the checkout path that sent
each create. Rerun proof after upgrading if retained owned checkout verdicts
lack this evidence. A failed verdict remains in its slot until a newer proof
replaces it.

To admit additional asset origins, use the application's owned host security
policy. Supply arrays of canonical HTTPS or loopback HTTP origins under
`font-src`, `img-src`, `style-src`, `connect-src` or `media-src`. Declare payment
provider script and frame sources through the payment element binding.

## Browser imports

| Import | Use |
| --- | --- |
| `shared/routes.ts` | Host link destinations and locale-aware paths. |
| `shared/api.ts` | Operation names and generic action types. |
| `shared/transport.ts` | `configuration()` and `act()`. |
| `shared/storefront-bindings.ts` | Checkout storage and serialization, replay policy and outcome classification. Use `createCheckoutBindings` to get its submit-failure classifier. |
| `shared/rosca-disclosure.ts` | Named `buildRoscaDisclosure` for displaying and submitting the recurring-billing disclosure with the host's quote. |
| `shared/offer.ts` | Named imports `parseCart`, `validateCart`, `validateCheckoutCart` and named types such as `Cart` and `OfferEstimate`. The deprecated `OfferQuote` alias describes the same estimate shape. |
| `shared/config.ts`, `shared/locales.ts` | `StoreConfig`, `Locale` and `LocaleMarket`. Use named `import type` or `export type` declarations. |
| `owned/store.config.ts`, `owned/market.config.ts`, `owned/copy.ts`, `owned/editor-copy.ts`, `owned/quote-copy.ts` | Owned configuration and copy. Read the host's active configuration before sending actions. |
| Browser-safe package entries | Platform's published `/contracts` entries (see the tax entry below), `account-support/read-contracts`, `operations` and `storefront`, plus the public UI entries and Core `bundle`. |
| `@openlup/platform/pricing/browser` | Allow-listed named values such as `shippingTermsSchema` and `createCommerceQuotePrimitives`, and type-only imports. |
| `@openlup/platform/commerce` | Allow-listed named values such as `createCheckoutQuoteSchemas` and `orderStatusSchema`, and type-only imports. |
| `@openlup/platform/marketing` | Allow-listed named values such as `createAnalyticsDataLayer` and `productLd`, and type-only imports. |
| `@openlup/platform/tax/contracts` | Allow-listed named values such as `taxCoverageV1Schema`, and type-only imports. |

Use `createBrowserCart` from the starter's shared cart draft module to read and
write the same selections as the managed pages for the active configuration.
Use the host's amounts for checkout, order displays and purchase analytics.

The starter's `test` npm script checks JavaScript and TypeScript imports in
`owned/client/` after dependencies are installed. It skips `node_modules/`, `dist/`, `build/`, `out/`,
`coverage/`, and directories starting with a dot, including `.vite/`. Keep
source in directories the test scans. Use relative paths for modules within
the unit and relative paths or the aliases above for shared imports. Use
JavaScript or TypeScript for browser source, including JSX or TSX for a
framework that supports it. The check refuses source formats it cannot
inspect, including Vue and Svelte single-file components. Keep scripts in
external local modules and use explicit imports in place of Vite glob imports.
Keep managed pages, host code and browser estimate functions out of browser
imports. After changing the client, run the starter's `test` script from the
starter root with `test/import-boundary.test.ts` as the file argument.

Files named `*.test.*`, `*.spec.*` and `*.config.*` can use Node built-ins,
`@openlup/platform/storefront/testing`, `@openlup/platform/lifecycle` and computed
imports. Use those files from your test runner or build tools. Keep these files
and the testing and lifecycle entries out of browser imports. Other JavaScript
and TypeScript files in the unit follow the browser rules, including helpers in
test directories.

An upgrade leaves `owned/client/` untouched. The upgrade notes call out changes
to a listed type or to the shared transport.

## Send actions

| Wire rule | Client behavior |
| --- | --- |
| Configuration | `configuration()` reads `GET /api/config` on the same origin. |
| Actions | `act()` posts JSON to `/api/actions/<operation>` with same-origin credentials, `Content-Type: application/json`, `X-Starter-Request: 1` and `Idempotency-Key`. The browser supplies `Origin`. |
| Command keys | Supply 16–100 ASCII letters, digits or hyphens. Generate keys using Web Crypto. If the shared transport provides `createBrowserIdentifier()`, use it and stop a new mutation if it returns `undefined`. For every mutation, reuse the same key and payload when retrying the same intent. Generate a new key when the intent changes. |
| Answers | Handle `{ok: true, value, replayed?}` or `{ok: false, code, ...}`. When present, `fix` describes the remedy and `docs` points to the relevant guide. Use the shared transport and checkout classifiers so a conflict or uncertain answer is handled by the checkout replay policy. |
| Unusable answers | An unexpected envelope returns `starter_response_invalid`. A request or JSON read failure returns `starter_transport_unavailable`. |

Start with `offer.validate` and pass `{ cart }` with a parsed selection. The
generic transport uses `Operation` for the name and returns `ActionResult`
with an `unknown` success value. A successful offer can be a bare estimate
without `expectedTotal`. Request a checkout-ready quote and use its
`expectedTotal` before calling `checkout.create`.

If a successful quote has a `stock` list, show the buyer each `sku` with its
`available` units. `checkout.create` refuses that cart with `quantity_invalid`.
Do not show the list while an order from the same browser tab is unpaid, because
that order can hold the units. Pass `onAnswer` to `createStarterQuoteSession` to
get a list that already follows this rule.

### Present a subscription before placing the order

Use the scaffold's checkout flow when possible. A custom UI using the
database host must request the buyer's locale and display the full quote
before collecting consent. On starters with `renewalSchedule` version 1:

- Show `expectedTotal` for today. Show `nextTotalMinor` for the next
  payment after `cadenceDays` days. The third charge uses
  `regularTotalMinor` after another initial interval. Apply
  `regularCadenceDays` to subsequent intervals. A late delivery can move
  the charge later. A browser clock cannot predict a payment date.
- Each renewal amount already includes its own shipping amount. With
  `taxIncluded: false`, the recurring amount is a net price plus tax
  calculated at renewal. Collect the destination before requesting consent.
- Display `renewalNotice.renderedDisclosure` as text next to an unchecked
  renewal checkbox. On assent, send `disclosureVersion` and
  `renderedDisclosure` from that notice along with `termsAccepted: true`,
  the reviewed total and any required acquisition token. A null
  `quoteAcceptance` still requires the notice for a subscription.
- Discard consent when the selection, customer, price, delivery, tax or
  renewal terms change. If the notice is missing on a payable subscription,
  stop and update the client or refresh the quote. The host can return
  `subscription_disclosure_required` or `subscription_disclosure_mismatch`.
  On either refusal clear assent immediately, refresh the review and ask
  for consent again. Preserve the original body and key for a retry of an
  uncertain submission.

A paid order with `activationPending: true` still needs its subscription
attached. Show that activation is pending and read the same order again.
Do not start a second payment. After an interruption the operator can
[repair a paid sandbox subscription](../../concepts/checkout.md#repair-a-paid-sandbox-subscription).

On older starter promotions, the original paid sandbox order may hold the
only copy of the buyer's acceptance. Before renewing a gross-price plan,
the worker can restore that record from the matching accepted draft. It
keeps the original notice and timestamp. A missing acceptance on a new
plan or a conflict with the saved notice blocks renewal. Check the original
order before retrying. Never substitute the current notice.

## Use typed operations

If your starter provides a typed operation map, it covers `offer.validate`,
`checkout.create`, `checkout.read`, `checkout.payment`, `checkout.recovery`,
`auth.request`, `auth.verify`, `auth.callback`, `auth.signOut` and `account.read`.
Import `OperationInput` and `isOperationValue` from the starter's shared
operation types module. Declare a payload with `OperationInput<'offer.validate'>`
or the corresponding operation name, and call `act()` for its typed result.
Use `isOperationValue(operation, value)` to check a success value at runtime.
A successful sandbox recovery simulation returns `originalOrderRef`,
`latestOrderRef` and `state`. The simulation state is one of `captured`,
`refused`, `expired` or `indeterminate`.

For `checkout.create`, send a locale from the store's configured locales.
Guest checkout needs an email. The database host uses the customer's email
for a signed-in checkout. The host checks the active configuration, catalogue,
checkout field limits, terms revision and any required quote acceptance or
subscription disclosure. The input schema cannot determine which caller, quote
or order the host will authorize.

`starter_same_origin_required` directs you to the configured browser origin
and shared transport. When an action returns `customer_session_required`, ask
the buyer to sign in.

## Preview a signed-in account

If the fixture state list includes `account.signed_in`, open
`/api/fixtures/state/account.signed_in` on the fixture host. Opening this
address starts a fixture session so `account.read` can show one active
subscription from the store's catalogue.
Use the order and subscription references returned by the same host. The fixture
returns scripted references for its reads. The database host uses UUIDs and
checks the caller's session, recovery token or payment continuation as required.

## Preserve checkout and recovery behavior

When a checkout response includes a card handoff, load the same-origin
`/api/payment-element.js` module and use `attachPaymentElement` from
`@openlup/platform/storefront`. Keep the handoff payload in memory. Treat form
submission as a return and read the order with its saved reference and token
before showing payment as settled.

- Ask the buyer to choose a purchase mode explicitly. Each order has one mode.
- The store is responsible for consent and disclosures. The owned-client
  fixture proof checks transport admission. Cover consent and disclosures in
  the store's quote scenarios before relying on scenario results for them.

The host owns the paths and parameters in its e-mailed recovery and payment
status links. A replacement client serves `/account/complete-payment` and its
localized equivalents from `shared/routes.ts` and preserves their query parameters.

## Offer an upsell before payment

Propose an extra item before checkout submission. Use the
[order bump](#propose-an-order-bump) to quote the full revised selection.
Ask the buyer before applying it, then collect consent to the new total.
After payment, start a separate order. Check that the selected profile
supports the offer, payment provider and purchase mode. The example
does not enable promotion codes or subscription-only SKUs.

Run the installed HTTP example with
`node --experimental-strip-types --test --test-name-pattern=store.orderBump test/store-operations.test.ts`.
The test mounts the handler only on a temporary local host. It checks
that declining leaves the first quote intact and that earlier consent
cannot authorize the larger order. To adopt the example, copy
`BumpInput`, `BumpResult` and `orderBump` from that test into
`owned/host-mount.ts`. Bring the `StoreOperation` type and
`operationTypes`, `OperationInput` and `OperationValue` imports with
them. Register the operation in `storeOperations` and follow the steps
below. The example admits only one-time selections.

## Propose an order bump

Use this example if your starter provides a store-owned host mount and typed
operation slots. `act()` provides typed inputs and results for `store.*`
entries declared in `StoreOperationTypes`. Check the starter's customization
guide for the handler contract and the owned templates for the mount and type
declarations.

In starter 1.6.0 and later, the application root's `typecheck` script exposes
registered store operations to a declared client through
`@starter/shared/transport`. If you remove a registration, the separate client
sees the generic operation result after the next root typecheck.

1. Register a `store.orderBump` operation in the host mount. Use `public`
   admission for a guest checkout and declare `quotes: true`. Choose `customer`
   or `operator` when the action needs that session. The host checks origin and
   command key, supplies verified actor references and refuses delegate principals.
2. Augment `StoreOperationTypes` in the owned operation types module. Define the
   input as `OperationInput<'offer.validate'>` with a `bumpSku` string, and the
   result as the proposed cart and `OperationValue<'offer.validate'>`. Use
   `StoreOperation` to type the handler. In `parseInput`, check the SKU and use
   the managed `offer.validate` input schema to validate the remaining fields.
3. In the handler, increment the matching line or add the SKU with quantity one.
   Pass the revised cart and the original quote details to `context.quote` so
   the proposal retains the buyer's destination and purchase terms. Return the
   cart and quote on success and pass a quote refusal through to the client.
4. Call `act('store.orderBump', { ...quoteInput, bumpSku }, commandKey)` with
   the same quote input you would send to `offer.validate`. Show the returned
   quote. When the buyer applies the proposal, save the revised cart and clear
   the previous quote acceptance and consent. The buyer reviews the new quote
   and confirms terms before sending the existing create action.

The handler can read configuration, catalogue and availability. Availability
can be `null` for a SKU without a reported quantity. Public quote operations
share a limit of 10 requests per requester per minute. Each action request
can call `context.quote` once.

### Choose the mount form for your starter

The schema-backed mount is available from the next starter release after 1.7.0.
Retained 1.7.0 hosts use the legacy `StoreOperation` mount with `parseInput`.
For example, add this public action to your owned host mount on 1.7.0.

```ts nocheck
// This module lives in an extracted starter and imports its host type.
import type { StoreOperation } from '../host/store-operations.ts';

const echo: StoreOperation<{ message: string }, { message: string }> = {
  name: 'store.echo',
  admission: 'public',
  parseInput(input) {
    return typeof input.message === 'string' ? { message: input.message } : undefined;
  },
  handler(input) {
    return { ok: true, value: input };
  },
};

export const storeOperations = [echo];
```

In the next starter release after 1.7.0, the same action can use synchronous
Zod input and result schemas. Use `z.input<typeof input>` and
`z.input<typeof result>` for the `StoreOperationTypes` entry. The input schema
describes a JSON object and the live handler receives `z.output<typeof input>`.
The host validates the serialized result in both live and fixture modes.

```ts nocheck
// This module lives in an extracted starter and imports its host type.
import { z } from 'zod';
import type { SchemaStoreOperation } from '../host/store-operations.ts';

const input = z.object({ message: z.string() });
const result = z.object({ message: z.string() });
const echo: SchemaStoreOperation<typeof input, typeof result> = {
  name: 'store.echo',
  admission: 'public',
  input,
  result,
  handler(input) {
    return { ok: true, value: input };
  },
};

export const storeOperations = [echo];
```

For fixture preview, provide an answer in `fixtures` keyed by fixture state ID.
The fixture host checks admission and input, then returns that state's answer.
`application.status` lists the bound operation and its mount location. Upgrades
preserve both owned files. If an older store lacks them, copy the empty
templates from a starter that supports store operation mounts before adding
your own action. If the starter's `start` script refuses the mount, follow the
repair for the reported operation and rerun the script. Give each definition a
unique `store.*` name and set its admission to `public`, `customer`, or
`operator`.

If create uses a store action, set `host.commands.create` in the owned storefront
proof configuration to `POST` and the exact action path, such as
`/api/actions/store.create`. The runner reports `adapter_matcher_unmatched`
when the matcher misses the create request.
