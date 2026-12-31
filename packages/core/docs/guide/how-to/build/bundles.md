# Compose native bundle writes

Add bundle administration to your application's authorized operator surface.
Bind the native PostgreSQL write store behind your existing mutation and
activation gates.

## Choose the imports

Use `@openlup/platform/catalog` for bundle-write composition and
`@openlup/platform/catalog/contracts` for browser request contracts. Consult
the [API report](https://github.com/openlup/openlup/blob/openlup-core-v1.27.0/packages/platform/api/catalog.api.md) and [contracts report](https://github.com/openlup/openlup/blob/openlup-core-v1.27.0/packages/platform/api/catalog-contracts.api.md)
for their inventories.

## Describe the composition

Core's `Bundle` contract groups `coreLines` and `addonLines` with a
`CompositionConstraint`. Each `BundleLineRef` identifies a variant, quantity and
whether it is an extra. Your `CompositionRulesPort` validates and resizes the
composition using your own constraint data. These commerce contracts are
separate from runtime bundle selection and readiness descriptors.

## Provide the database and authorization

Install the [complete selected catalogue](../../upgrade/database-migrations.md#check-application-compatibility)
before binding the store. The bundle SQL list is not a complete installation
chain. Supply the native constructor's data connection and optional pool
configuration. Each operation uses a pooled transaction without changing the
connection role, so the login needs the routines' invoker privileges. Call
`close()` when the store's connection lifetime ends.

Alternatively, `createBundleAdminWriteStore` takes a `BundleWriteRoutineClient`
with `rpc` and the bounded `from(...).select(...).eq(...)` read used for the
stored composition constraint. Both factories share request marshalling and
`BundleRpcError` translation.

Authorize the human operator before calling the port. An `actorId` attributes
the write; it does not prove authorization. The native routines do not provide
an independent human-only activation gate. Keep that gate in your host handler,
alongside mutation and activation enablement. Importing the store creates no
route, credential, schema or grant.

## Bind the write operations

The port supplies `upsertDraft`, `updateDraft`, `cloneDraft`, `setComposition`,
`setTargetPrice`, `archive`, `restore`, `activate` and `deactivate`.
`loadCompositionConstraint` reads the stored rule envelope before a composition
change. Supply your `CompositionRulesPort` from `@openlup/core/bundle` when your
handler interprets application-owned composition constraints.

Use the request's `mode` to select `dry_run` or `commit`, and retain its
`idempotencyKey` for retries. Inspect `dryRun` and `idempotent` in the result.
The routines recognize previously recorded keys sequentially; this store adds
no concurrent-command guarantee. Do not treat that recognition as a full
command-fingerprint check.

## Preserve refusals

Catch `BundleRpcError` through its exported constructor or its `DomainRpcError`
base, then map its SQLSTATE and message in your transport. The shared handler
mapping distinguishes forbidden access, rule conflicts and missing records.
Keep the named routine refusal in the response details.

For example, activation refuses a missing bundle with `bundle_not_found`,
an unsupported fulfillment mode with `fulfillment_mode_unsupported`, an empty
composition with `composition_required_to_sell`, and a missing active price with
`price_required_to_sell`. Fix the named prerequisite before submitting another
command. Transport responses and route mounting remain application-owned.

## Sell a virtual bundle

Use a normal SKU for a prepacked product with its own inventory. For a virtual
bundle, publish the physical SKUs. The tax-inclusive starter needs an active gross
`one_time` price for every component. For recurring boxes, add explicit
`subscription` prices on the same list. Use a list with no subscription
discount policy history for this channel. Set an active target price for
the bundle and activate it. A target with mode `any` covers both modes.
Keep the target even for sum pricing. It identifies which price list and
purchase mode admit the offer.

For a US mixed order in test mode, apply
`20261207140028_checkout_net_box.sql`. Use one recurring box and a loose
one-time extra. Author a net subscription target and active one-time net
component prices on the same US tax-exclusive USD list. Call
`resolveCheckoutBundles` with `amountKind: "net"` to get `unitNetMinor` and
the catalogue evidence for each physical line. Omitting `amountKind` keeps
gross pricing. The installed starter resolves the selection once and taxes
the allocated lines. Preserve separate line keys for split pennies and for
a loose unit of the same SKU. The box renews at its agreed net price.
Shipping and destination tax are calculated again on each cycle.

Use an empty composition constraint for fixed contents. For a configurable
box, store this versioned constraint with the bundle. Every component
belongs to one group. Set each component quantity to the maximum number of
that SKU allowed in one box.

```json
{
  "kind": "choice",
  "version": 1,
  "data": {
    "groups": [
      { "quantity": 2, "skus": ["RED", "BLUE"] },
      { "quantity": 4, "skus": ["SMALL", "LARGE"] }
    ],
    "pricing": "fixed",
    "editable": true
  }
}
```

In a tax-inclusive starter with sandbox payments, disable introductory
offers and set `offer.purchaseSelectionVersion` to `2`. Add a card to
`offer.bundleOffers` in the store configuration. Use the same groups and
pricing as the catalogue. Both starter clients use these cards.

```ts
const card = {
  code: "BOX6",
  title: { en: "Choose six", pl: "Wybierz sześć" },
  permittedPurchaseModes: ["one_time", "subscription"],
  contents: {
    groups: [
      { quantity: 2, skus: ["RED", "BLUE"] },
      { quantity: 4, skus: ["SMALL", "LARGE"] }
    ],
    pricing: "fixed"
  }
} as const;
```

Use `contents: [{ sku: "RED", quantity: 2 }]` for fixed contents and omit
`choices` on that purchase line. Set `pricing` to `sum` in the rule and
card to charge the selected components at their current prices. The card
controls presentation. The server resolves the composition and price
again when the buyer confirms.

### Test a one-time box and one extra

Outside the US, a native host with tax-inclusive prices can test a v2
selection of one box and one loose unit. Give each line its own key and
set both modes to `one_time` and both quantities to `1`. The loose SKU
may also appear in the box. Omit promotion codes.

Apply the current native migrations. Pass `grossBoxPayment` with
`installationRef` and `accountRef` to `composeNativeBindings` alongside
the reference card rail in test mode and the quote signing keyring.
The account must match the adapter. The rail must support the store
currency, readback and verified events. Keep those references on the host.

Submit the reviewed total and quote acceptance together. If a response
is lost, repeat the same command with the original binding. A different
account cannot resume the card handoff. Refund by the original order
position, even if a component and the extra share a SKU. The sandbox
remains the default. This check does not qualify live payments.

### Combine recurring and one-time lines

For a recurring box and a single extra, send these lines in the
[v2 cart](../../concepts/checkout.md#try-two-purchase-modes-in-one-sandbox-order)
with a supported cadence. Use your own SKUs and unique line keys.

```json
[
  { "lineKey": "box", "quantity": 1, "mode": "subscription",
    "bundle": { "code": "BOX6", "choices": [
      { "sku": "RED", "quantity": 2 }, { "sku": "LARGE", "quantity": 4 }
    ] } },
  { "lineKey": "extra", "mode": "one_time", "sku": "RED", "quantity": 1 }
]
```

The fixed composition feed excludes configurable boxes. Use
`listCheckoutBundles` to read fixed contents and choice rules for a market.
For a custom host, call `resolveCheckoutBundles` from
`@openlup/platform/catalog` with the buyer's lines, market, time and the
`readInstalled` function from `createPostgresStockAvailability` as
`readStock`. Use the expanded lines in order, preserving each key and mapping
`mode` to `modeAtLine`. Pass `bundlePricing` as a server quote option.
Keep the physical `purchaseSelection`, original `bundleSelection` and
`bundleAllocations` in the trusted quote context. Bind them to acceptance.
Reserve only the physical items. Reuse the accepted snapshot for retries.
Nested bundles and more than 50 expanded lines are refused.

Each box priced at 77.99 for two equal units gets one 39.00 line and one
38.99 line. Match each payment share by its original position. Group the
positions by `bundleLineKey` and `bundleIndex` for one complete box.
A loose copy of the same SKU has a separate line.

## Change a future box

Apply both migrations before deploying the new account and operator readers,
even if sales stay disabled. Upgrade renewal workers before enabling sales.
The account editor uses `subscription.preview` with action
`edit_checkout_bundle`, subscription ID, expected template version, bundle
line key and new choices. Show the proposed total and send the returned
`quoteAcceptance` with the same request to `subscription.command`. Retain
the command key until the result is known. A swap needs confirmation even
if the amount stays the same. A change to a line with multiple copies
applies to all copies. A frozen cycle cannot be edited.

The starter checks the recurring contents against the classic plan's
`minimumBaseUnits` and servicing cadence. One-time extras count only at
checkout. If the installed `subscription_minimum_base_units` differs
from the plan, update the installation before accepting edits.

Set `offer.bundleSales` to `false` to stop new sales. Keep the cards,
catalogue, payment reconciliation and workers for accepted purchases and
edits. Archived offers can continue to renew from retained terms. They
cannot supply a new quote. Existing governed catalogue agreements remain
read-only in this editor.

## Refund paid components

Bind `createPostgresOrderRefunds` from `@openlup/platform/payments` to an
auto-committing executor and an adapter. Authorize an active human operator at
the host route before invoking `request` or `recordExternal`; the port enforces
order and receipt invariants but does not authenticate the HTTP caller.
Use a provider-backed capture with a recorded payment state and an active
attempt for that provider. A starter simulator capture has no such provider
attempt. Refund it with `refundSimulatedOrder`. A provider that reports a
running total settles a refund after it returned its own refund reference. For a paid tax-inclusive native v2 order, call `request` with the order ID,
a stable idempotency key and `target: { kind: "lines", lines: [{ sourceOrdinal: 1, quantity: 1 }] }`.
Positions start at one. Use `{ kind: "remaining" }` to close the balance
including any remaining delivery charge. The server uses paid shares after
discounts and subtracts settled and reserved amounts.

A dispatch requires both refund creation and observation. On an unknown
outcome, keep the reservation. Reconcile only after verified provider
ingress identifies the operation. For a lost response the provider audit
payload must bind `refundIdempotencyKey` to the held receipt ID. Use
`recordExternal` to assign a verified external refund before requesting
another payout. If a dispatch never produces a verified event, call
`recheck`. With an adapter that has `findRefund` it looks the refund up and
never sends another. It releases the amount when the provider lists no such
refund after one hour. Without `findRefund`, leave the reservation in place
and escalate to the payment operator with the receipt ID. No customer retry
releases the funds. Only a settled receipt provides a tax correction. The host
posts it once and confirms any physical return separately.
