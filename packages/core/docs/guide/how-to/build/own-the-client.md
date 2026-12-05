# Own the client

Requires starter 1.4.0 or later; check `.starter-origin.json`.

Upgrade first if `ownership.json` has no `ownedClient` entry.
Put your source under `owned/client/`. Build with your framework and include
`index.html`. From the application root, pass `--static-root <build-directory>`
to the starter's `start` npm script.
For a database-less fixture preview add `--data-mode fixture` and include an
explicit `<body>` in each HTML page so the host can insert the fixture banner.
List fixture entry states with `./lifecycle preview --states --json`.

## Browser imports

| Import | Use |
| --- | --- |
| `shared/routes.ts` | Host link destinations and locale-aware paths. |
| `shared/api.ts` | Operation names and generic action types. |
| `shared/transport.ts` | `configuration()` and `act()`. |
| `shared/storefront-bindings.ts` | Checkout storage and serialization, replay policy and outcome classification. Use `createCheckoutBindings` to get its submit-failure classifier. |
| `shared/offer.ts` | Named imports `parseCart` and `validateCart`, and named types such as `Cart` and `OfferEstimate`. The deprecated `OfferQuote` alias describes the same estimate shape. |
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
source in directories the test scans. Use relative application imports. The
client can use its own browser framework and dependencies. Keep managed pages,
host code, browser estimate functions and `@openlup/platform/storefront/testing`
outside its imports. An upgrade leaves `owned/client/` untouched. A client using this
surface keeps working across upgrades. The upgrade notes call out changes to a
listed type or to the shared transport.

## Send actions

| Wire rule | Client behavior |
| --- | --- |
| Configuration | `configuration()` reads `GET /api/config` on the same origin. |
| Actions | `act()` posts JSON to `/api/actions/<operation>` with same-origin credentials, `Content-Type: application/json`, `X-Starter-Request: 1` and `Idempotency-Key`. The browser supplies `Origin`. |
| Command keys | Supply 16–100 ASCII letters, digits or hyphens. `crypto.randomUUID()` is a suitable key. For every mutation, reuse the same key and payload when retrying the same intent. Generate a new key when the intent changes. |
| Answers | Handle `{ok: true, value, replayed?}` or `{ok: false, code, ...}`. When present, `fix` describes the remedy and `docs` points to the relevant guide. Use the shared transport and checkout classifiers so a conflict or uncertain answer is handled by the checkout replay policy. |
| Unusable answers | An unexpected envelope returns `starter_response_invalid`. A request or JSON read failure returns `starter_transport_unavailable`. |

Start with `offer.validate` and pass `{ cart }` with a parsed selection. The
generic transport uses `Operation` for the name and returns `ActionResult`
with an `unknown` success value. A successful offer can be a bare estimate
without `expectedTotal`. Request a checkout-ready quote and use its
`expectedTotal` before calling `checkout.create`.

## Use typed operations

If your starter provides a typed operation map, it covers `offer.validate`,
`checkout.create`, `checkout.read`, `checkout.payment`, `checkout.recovery`,
`auth.request`, `auth.verify`, `auth.callback`, `auth.signOut` and `account.read`.
Import `OperationInput` and `isOperationValue` from the starter's shared
operation types module. Declare a payload with `OperationInput<'offer.validate'>`
or the corresponding operation name, and call `act()` for its typed result.
Use `isOperationValue(operation, value)` to check a success value at runtime.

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

- Ask the buyer to choose a purchase mode explicitly. Each order has one mode.
- The store is responsible for consent and disclosures. The owned-client
  fixture proof checks transport admission. Cover consent and disclosures in
  the store's quote scenarios before relying on scenario results for them.
- Use amounts returned by the host. A browser cart draft holds selections.

The host owns the paths and parameters in its e-mailed recovery and payment
status links. A replacement client serves `/account/complete-payment` and its
localized equivalents from `shared/routes.ts` and preserves their query parameters.

## Propose an order bump

Use this example if your starter provides a store-owned host mount and typed
operation slots. `act()` provides typed inputs and results for `store.*`
entries declared in `StoreOperationTypes`. Check the starter's customization
guide for the handler contract and the owned templates for the mount and type
declarations.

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

For fixture preview, provide an answer in `fixtures` keyed by fixture state ID.
The fixture host checks admission and input, then returns that state's answer.
`application.status` lists the bound operation and its mount location. Upgrades
preserve both owned files. If an older store lacks them, copy the empty
templates from a starter that supports store operation mounts before adding
your own action.

If create uses a store action, set `host.commands.create` in the owned storefront
proof configuration to `POST` and the exact action path, such as
`/api/actions/store.create`. The runner reports `adapter_matcher_unmatched`
when the matcher misses the create request.
