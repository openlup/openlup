# Compose a provider adapter

Connect an external service by implementing its neutral OpenLup port and
selecting the implementation in your application's server composition.

## Provider adapters

An adapter translates service requests, verification evidence and failures into
the port's contract. Domain policy uses declared capabilities; it must not infer
behaviour from a provider name. Preserve the contract's identity, money, scope
and replay fields when translating requests and results.

Declare only capabilities the adapter can perform. An unavailable operation
must return the port's explicit refusal before effects, rather than report
success. Marketing-sync operations use `kind: "refused"` with reason
`unsupported` or `verification_pending` for the corresponding capability state.
Payment readback uses `kind: "unsupported"` when unavailable. Fulfillment ports
use their operation-specific result with refusal reason `unsupported`.

Construct and inject the adapter explicitly. Importing a contract or an opt-in
adapter does not install application routes, schedules or workers. Supply
credentials from the host when needed; keep secrets out of source, fixtures,
persisted diagnostics and logs.

## Adapter classes and templates

Choose the class matching the service's responsibility. Use these neutral
contracts as the template for your implementation:

| Class | Contract and construction | Offline check |
| --- | --- | --- |
| Email | Bind a guarded email transport; see the [communications API report](https://github.com/openlup/openlup/blob/openlup-core-v1.26.0/packages/platform/api/communications.api.md). | Check transport acceptance and refusal behavior with communications conformance. |
| Marketing | Implement neutral profile, consent-readback and erasure ports from the [communications contracts report](https://github.com/openlup/openlup/blob/openlup-core-v1.26.0/packages/platform/api/communications-contracts.api.md). Keep consent push separate. | Communications conformance covers marketing sync; consent push needs separate checks. |
| Payments | Implement the payment contract and declare capabilities from the [payments contracts report](https://github.com/openlup/openlup/blob/openlup-core-v1.26.0/packages/platform/api/payments-contracts.api.md). | Use the conformance runner and fixtures in the [payments API report](https://github.com/openlup/openlup/blob/openlup-core-v1.26.0/packages/platform/api/payments.api.md). Import `runPaymentAdapterConformance` and `createScriptedPaymentFake` from `@openlup/platform/payments/testing` for offline adapter checks. |
| Fulfillment | Implement the operations you declare in the [fulfillment contracts report](https://github.com/openlup/openlup/blob/openlup-core-v1.26.0/packages/platform/api/fulfillment-contracts.api.md). | Use the conformance runner with adapter-owned fixtures from the [fulfillment API report](https://github.com/openlup/openlup/blob/openlup-core-v1.26.0/packages/platform/api/fulfillment.api.md). |
| Carrier rate quotes | Bind `resolveQuoteShippingPromotions` in `createDbBackedCommerceQuotePort`; see [quote a carrier shipping rate by weight at checkout](#quote-a-carrier-shipping-rate-by-weight-at-checkout). | No dedicated carrier-rate port or conformance runner is supplied. Prove the quoted total and unsupported-input refusal before provider I/O with your own offline adapter. |
| Ecommerce events | Implement `EcommerceEventsPort` from the [communications contracts report](https://github.com/openlup/openlup/blob/openlup-core-v1.26.0/packages/platform/api/communications-contracts.api.md), independently of profile and consent support. Declare the selected scope and qualification, keep the source, profile and mapping identity on retry, and recheck local authority before each effect. | Communications conformance covers email and marketing sync only; prove event acceptance, refusal without effects, replay and uncertain acceptance with your own offline sink. A passing offline check does not qualify a live account. |

Opt-in templates cover email, marketing, payments and fulfillment. Default
wiring selects none of them. Find their protocol-specific entries in the
[installed package export
map](https://github.com/openlup/openlup/blob/openlup-core-v1.26.0/packages/platform/package.json).
Keep their imports in your server composition. The neutral communications and
browser contracts entries do not export provider factories. Consult the [package
capability
reference](https://github.com/openlup/openlup/blob/openlup-core-v1.26.0/packages/platform/AGENTS.md#subpath-maturity)
for the declared selection boundary.

### Quote a carrier shipping rate by weight at checkout

To quote a carrier shipping rate by weight at checkout, inject
`resolveQuoteShippingPromotions` into `createDbBackedCommerceQuotePort` from
`@openlup/platform/pricing`. The host owns the carrier HTTP client, credentials,
destination validation and trusted product weights. Extend `CreateQuoteRequest`
with validated destination facts if needed; its base shape has lines, purchase
mode, cadence and promotion codes, not weight or address. Keep the resolver
applicable to both one-time purchases and subscriptions.

```ts
import {
  createDbBackedCommerceQuotePort,
  type CommerceQuoteCatalogItem,
  type DbBackedCommerceQuotePortDeps,
} from "@openlup/platform/pricing";
import type {
  CommerceQuoteContext,
  CreateQuoteRequest,
} from "@openlup/platform/pricing/contracts";

export function composeCarrierQuote<
  Request extends CreateQuoteRequest,
  Item extends CommerceQuoteCatalogItem,
  LineContext extends object,
  Context extends CommerceQuoteContext,
>(
  deps: DbBackedCommerceQuotePortDeps<Request, Item, LineContext, Context>,
  resolver: NonNullable<typeof deps.resolveQuoteShippingPromotions>,
) {
  return createDbBackedCommerceQuotePort({
    ...deps,
    resolveQuoteShippingPromotions: resolver,
  });
}
```

The resolver receives the request, options, region, currency, product reference
amount, subtotal and resolution time. It returns final `shippingGrossMinor`,
`hasShipping`, `discounts`, `codeRejections`, `codeRejectionDetails` and optional
`shippingTerms` / `acquisitionTerms`. Supplying it replaces the flat-fee read,
automatic promotions and code-application callbacks: compose those policies in
the resolver rather than dropping existing discounts or free-shipping rules.
Retain supplied terms in your context schema and quote-acceptance path.

`ShippingRateDataPort` from `@openlup/platform/shipping` only reads/writes an
administrative flat rate and records its audit; it is not a carrier quote port.
Fulfillment preparation, labels and tracking are separate from checkout pricing.
Refuse unsupported destinations, currencies or missing weight facts before
provider I/O; do not silently substitute a successful zero rate. Use a scripted
client to verify the shipping amount in the final total, promotion interactions
and zero-I/O refusals. The package supplies no dedicated carrier-rate
conformance runner. The current source starter exposes this composition in
`owned/quote-shipping.ts`; follow [compose shipping quotes](../build/customize-the-starter.md#compose-shipping-quotes).
The released 0.43.0 starter retains its original managed composition and
[source-copy ownership process](../build/customize-the-starter.md#change-a-page-or-add-a-route).

### Attempt facts of a payment adapter

The payment rail gives `execute` an `attemptId`: the identifier of the prepared
attempt, new for every attempt. Copy it to the provider's metadata under
`PAYMENT_ATTEMPT_METADATA_KEY` from `@openlup/platform/payments`. If a reply is
lost, an operator can then find the payment at the provider. The identifier is
not a secret and does not prove a payment. `validateInput` does not receive it.

In verified evidence, return the exact `providerPaymentRef` and leave
`attemptRef` null. The payment id finds the attempt. A text reference of your
own is kept with the evidence, but it selects no attempt.

Report `persistence.nextActionKind` as `redirect`, `3ds_challenge`, `qr_code`,
`blik_code_prompt` or `sca_required`. With null or another value, the rail uses
the handoff instead: `redirect` for a redirect, `sca_required` for a client
confirmation. For another value it also adds `nextActionKindReplaced` to the
stored response, without the value.

`selectCheckoutMethodFamily(capabilities, orderMode)` names the method family
that a checkout page can show for your declared `captureFlows`: `card`, then
`wallet`, then `bank-redirect` for one-time orders. It returns null if no flow
hands over a redirect or a client confirmation.

A signed money event with a saved method must name the store's `intentRef`. The
starter finds the method's owner through it, and answers an event without it with
an error so that the provider repeats it.

### Card and wallet payment template

Construct `createStripePaymentAdapter` from the card/wallet protocol entry listed
in the installed export map. Its [configuration and capability declarations](https://github.com/openlup/openlup/blob/openlup-core-v1.26.0/docs/platform/PLATFORM_PACKAGE_REFERENCE.md#opt-in-payment-example)
own the exact public surface. Inject a structural client, `webhookSigningSecrets`,
explicit `mode` and a nonempty `supportedCurrencies` array of canonical currency
codes. The [card adapter configuration](https://github.com/openlup/openlup/blob/openlup-core-v1.26.0/docs/platform/PLATFORM_PACKAGE_REFERENCE.md#opt-in-payment-example)
owns the currency shape and `toleranceSeconds` default; `clock` returns UTC seconds. Your host constructs the SDK, associates stored methods with
customers and confirms unattended requests. Interactive offers use the declared
card/wallet flow. Construction performs no provider I/O.

The adapter copies and freezes your currency list; the exported descriptor's
list is empty. Cancellation is available only when your client implements it.
Refund creation is available only when your client has `createRefund` and
`listRefunds`. Exact absence of a payment and separate authorization/capture are
unavailable. Establish account-specific readiness before live use.

Implement the optional `retrievePaymentIntentForRecovery` in your client. In one read
it returns the payment, the store's payment ID from its metadata and the time of its
charge. Without it, a renewal run cannot settle a payment whose event never came. In your own
adapter, return `intentRef` from the readback for the same proof, and only as the
provider reports it: a copy of the ID that the store asked for proves nothing. A paid
answer also needs `providerOccurredAt`.

For US test renewals, `readbackPort.closeDeclinedRenewal` can verify one known
refusal. Supply the optional `renewal` facts in the recovery read only when the
test account returns the exact payment metadata and expanded failed card charge.
Preserve missing evidence. Match every saved payment ID against the complete
customer list first. Pass the original request fingerprint, method, customer,
order and refusal class. Use `stillAuthorized` to recheck the claim and mandate
immediately before cancellation. A lost reply requires a fresh read of the same
failed charge. Only `closed_zero` confirms cancellation with nothing collected.
If the method is absent or returns `unknown`, reconcile the payment. Ordinary
`close` can cancel pending payments. Never substitute it for this check.
Closing a payment gives no permission to collect.

Implement the optional `listCustomerPaymentIntents` too. It returns every payment of one
customer with the store's payment ID, and `complete: false` when the provider has more than it
returned. Use a list that shows a new payment at once, not a search. In your own adapter this is
`readbackPort.findPayments`. A renewal whose payment reference was lost then
[ends by itself](../../reference/limits.md#renewal-payments-without-a-final-result). Run
`settlePayments` of `createPostgresProviderRenewalSettle` in your renewal job before the retries.
With `createRefund` and `findRefund` it also returns a second collected payment, when the replies to
two charges or the list prove that there are two. Without a proof it only records the payment for a
person to check. Add `alreadyRefunded: true` to a refused refund only when the provider
says that the whole payment already went back.

For portable PostgreSQL, the 0.42.0 source example
`examples/neutral-store/host/provider-portable.ts` (`composeStripePortableRail`)
binds the neutral factory to the native payment and renewal owners. Keep its
webhook control, renewal lifecycle and retry ports together. Supply authenticated
method ownership, SDK requests, customer creation, a population lease, readiness,
inventory and frozen execution inputs from your host. Purchase execution forwards
`orderRef`, `orderMode`, `clientId`, `customerRef` and `saveForFutureUse`; persist only its
redacted `persistence` facts. The browser confirms interactive requests.
This example is not selected by the starter and supplies no portable composition
for the second reference provider.

Keep the execution-time recorded-method check in the renewal binding: a healthy
replacement does not authorize a stale addressed reference or customer. Preserve
null provider time in native ingestion rather than projecting HTTP receipt time
into its occurrence carrier. Resume a finalized SCA-required attempt through the
persisted refusal path; ordinary readback cannot supply its missing event time.
Let native result validation acknowledge superseded and unresolved events before
attempt-specific recovery bookkeeping. Route by the evidence's committed attempt
link; a matching handle finalized later cannot resolve an event whose link was
recorded as null. A renewal run can end after the charge and before it saves the
provider's reference. The renewal binding then takes the reference from the first
signed success that names the local intent, if the open charge has no saved
reference and the provider, account, amount and currency match. The
account is the one that the purchase fixed, else `accountScope` of your adapter. An event
that names no account is signed for your endpoint and counts as your own, unless the
purchase fixed an account: then your adapter must report that account for the event. The
card adapter reports your configured account when a signed event names none. An event that
names an account saves nothing when the store does not know its own, so declare
`accountScope` and pass it on in the binding's `paymentRail.adapter`. The binding saves
the reference, ingests the event and applies it in one transaction, so a fault leaves no
reference: the answer is 503, and the provider must send the event again. A success
needs its captured amount and a provider time. An event that was recorded with a null link, or a
failure without a saved reference, has no effect of its own. `settlePayments` asks the
provider about the payment that it names.

For a retry, the binding also takes the reference from such a success. If the event names an
earlier payment of the renewal, that one is booked, and the retry ends. So the reply and the signed event of one payment must carry the same reference.

The retry driver of the package does not ask the provider about earlier payments. Before
your host lets it send a retry, ask the provider for the state of each earlier payment of
that renewal, and send nothing while one of them can still collect money. The starter does
this in `examples/neutral-store/host/provider-retry.ts` (`createProviderRetry`).

This needs `ingestPaymentEvent` on the control that the rail's `controlFor(executor)`
returns. `createPostgresProviderPaymentRail` supplies it. A rail that you write without
it keeps the earlier behaviour: a late success without a saved reference has no effect of its own.

Pass ingestion through the composed control before applying
its result, so the renewal binding consumes the native ingestion receipt on each
delivery rather than inferring attribution from provider metadata.

Verified dispute events keep a distinct money outcome and original payment
identity. Audit projection includes filtered event, refund-snapshot and
failure-provenance facts, excluding raw bodies, handoffs and authorization.
Audit fields do not alter event identity or fingerprints. Method outcomes keep
replacement/lifecycle evidence only with provider time; missing time never
becomes an invented lifecycle timestamp.

### Bank redirect and code payment template

Construct `createTpayPaymentAdapter` from the bank/code protocol entry in that
map; consult its [configuration and capability declarations](https://github.com/openlup/openlup/blob/openlup-core-v1.26.0/docs/platform/PLATFORM_PACKAGE_REFERENCE.md#opt-in-bank-and-code-payment-example)
for the public surface. Supply
`http: { baseUrl, clientId, clientSecret, fetchImpl, timeoutMs? }`,
`urls: { notificationUrl, successUrl, errorUrl }`, `modelOActivationEnabled`,
`mode` and optionally a UTC-seconds `clock`. The notification binding requires
`rootCertificatePem`, an HTTPS `allowedCertificateUrlPrefix` directory ending
in `/`, and `resolveCertificate`. Your resolver enforces redirect and outbound
access policy. Both root and resolved certificates must be valid at verification.

Verify notifications over original bytes. Only signed protected-header `iat`
supplies provider time; absent time stays null. Notification age and clock skew
use the defaults in the [bank/code adapter contract](https://github.com/openlup/openlup/blob/openlup-core-v1.26.0/docs/platform/PLATFORM_PACKAGE_REFERENCE.md#opt-in-bank-and-code-payment-example).
The age allowance is an assumption, not a verified provider schedule. Both
limits must be finite and nonnegative and apply only with a signed issue time; a time outside
the window refuses as `stale`. Receipt time checks freshness without inventing
occurrence time. Dedupe by exact event identity and stable fingerprint when
time is absent. Money identity includes outcome; method identity also retains
event/alias outcome.

Every attempt, including renewal, needs transient `payer: { email, name? }`.
A blank or omitted name becomes `Customer`. For a bank redirect select
`methodSelection: { family: "bank-redirect", channelRef }`; for a code select
`{ family: "one-time-code" }` and pass `customerAuthorization` as a
`TransientSecret`. Unattended renewal requires `storedMethod.reference` and
its `O` recurring mandate. Other or unknown mandate models, missing payer,
channel or code refuse before dispatch with exact `notDispatched` evidence.
Keep payer and authorization out of persisted diagnostics, audits and return
payloads. Readback uses the API transaction ID, not the notification title.

Host mode, purpose and currency mismatch throws before I/O. Trusted document
refusals require customer data correction; authenticated-request setup,
encoding and exhausted pre-send deadlines retain transient retry advice when
no dispatch is proved. Other execution errors remain ambiguous. Customer-data
correction does not itself pause a subscription or terminate its retry schedule;
your subscription failure policy decides retry termination.

The descriptor and nested records are frozen. Currencyless money notifications
bind to the descriptor currency; an ambiguous currency set refuses as
`malformed`. Alias lifecycle evidence needs signed provider time. The factory
offers no alias registration or recurring-card flow. Refund creation, close,
exact absence and split authorization/capture are unavailable.

Refunded/chargeback readback stays unknown for manual review, in either
readback purpose. Pending/refused observations use validated configured money,
including zero/absent paid amount. A refusal with different nonzero paid money,
or success with underpayment/overpayment, remains unknown. Chargeback evidence
keeps full reversal, original money and stable operation identity. Audit data
contains only filtered transaction/alias facts, excluding payer, authorization,
certificates and raw bodies. Missing failure provenance stays absent.

### Reuse existing payment bindings

For an existing binding, inspect the [reference-support inventory](https://github.com/openlup/openlup/blob/openlup-core-v1.26.0/docs/platform/PLATFORM_PACKAGE_REFERENCE.md#reference-support-surface)
and its linked API reports before selecting a helper. Infer types from the
functions where no separate type is exported. Reuse the same
`ProviderAttemptPreDispatchError` constructor across wrappers so `instanceof`
retains its no-charge trust boundary. Your host still supplies SDK construction,
flags, callback/return UI, account readiness and simulator composition. Selecting
these helpers does not widen the neutral adapter's capabilities or activate a provider.

### Node email protocol template

The Node-only email template composes the neutral runtime operations listed in
the [communications API report](https://github.com/openlup/openlup/blob/openlup-core-v1.26.0/packages/platform/api/communications.api.md).
Select its protocol-specific entry through the installed export map above. Types
stay on the neutral entries.

Put the outbound request behind `createGuardedEmailTransport`. Supply a host
egress policy for every send: it selects the credential, effective recipient and
environment. A throwing policy returns `email_egress_policy_unavailable`, an
invalid decision returns `email_egress_policy_invalid`, and a blocked decision
returns `email_egress_blocked`, all before the sender runs. A `drop` decision
returns a suppressed result without sending. A raw transport passed to
`guardEmailTransport` returns `email_egress_unadmitted`.

Preserve optional message fields, the exact idempotency key and cancellation
signal, including an explicitly empty idempotency key. A successful 2xx response
can have no message ID; it means acceptance, not confirmed delivery. For
delivery observations, authenticate the original webhook bytes before JSON
parsing and exclude explicitly foreign environments before lookup or writes. Use
`processEmailObservation` with your lookup and atomic writer. Use
`runDeliveryReconciliation` to read existing message IDs and apply observations;
reconciliation must not send replacement messages. Your host supplies routing,
scheduling, storage and credential resolution.

Start host composition with `createInMemoryEmailTransport` and inspect its
captured envelopes before selecting a network transport. Supply the message
content, egress policy, credential selection, abort deadline and observation
store explicitly, bind the webhook to the untouched request bytes and the
selected environment, and schedule reconciliation only for existing message
identifiers. Your host owns retry policy: the template forwards an optional
`AbortSignal`, returns the HTTP status and bounded provider errors, never
retries a send and exposes no separate retry-after delay. A response without a
message ID is acceptance, not delivery; do not send a replacement automatically.
Provider idempotency keys expire after a provider-defined window, so keep your
local effect ledger independent of it and check the provider's idempotency
contract before choosing a retry horizon.

For this protocol template, signatures accept bare or `v1,` members and literal
keys or canonical base64 keys prefixed with `whsec_`. Supply a UTC-seconds
clock; the template enforces a bounded timestamp window, including its
endpoints. See the [maintainer protocol limits](https://github.com/openlup/openlup/blob/openlup-core-v1.26.0/docs/platform/CANONICAL_CONTRACTS.md#opt-in-node-protocol-adapter)
for the exact window. This policy is separate from the standard Auth verifier. The receiver defaults to
non-production. Lookup/apply failures return a fixed HTTP 500 response for
retry; attempt telemetry cannot overturn a successful observation. Unsupported
event types, missing message IDs and foreign-environment events return only an
HTTP disposition and do not converge state. Event metadata stays opaque. Webhook
and poll observations preserve raw `email.*` event types; the webhook inventory
only gates admission.

### Ecommerce events template

`EcommerceEventsPort` and its closed event and request types live in the
communications contracts entry; the Node communications entry supplies
validation and the PostgreSQL source projection and outbox-handler composition.
The event catalogue covers paid orders, refunded status, checkout eligibility
without tokens and subscription lifecycle facts. Install the complete migration
chain, select an account, environment and fixed live cutoff, and keep commerce
and export claims in separate invocations with disjoint allowlists. Importing
these entries installs no route, schedule or provider effect and performs no
historical backfill. Retention, authority and recovery are described in the
[event source and dispatch contract](https://github.com/openlup/openlup/blob/openlup-core-v1.26.0/docs/platform/CANONICAL_CONTRACTS.md#ecommerce-event-export).

### Singleton marketing template

The Node factory implements profile, negative-consent, erasure and consent-push
ports alongside the marketing bridge and refusal-only newsletter port. Inject
fetch and clock for offline checks; construction installs no route or worker.

Use an account-scoped adapter when the external service shares profile and
consent state across audiences. For this singleton template, supply private
subject mappings, current authorization and local evidence, a credential
resolver and atomic account storage. Keep account operations at
`verification_pending` until account-specific
test readback establishes the required scopes, mappings and absence of unwanted
automation triggers.

The existing marketing bridge uses `MarketingAutomationProviderPort`. Its
`NewsletterSyncProviderPort` exposes no newsletter capabilities and returns
`status: "skipped"` with reason `unsupported` for sync and reconciliation.

Verify the private profile projection when writing; audience-scoped remote
consent remains unknown. Write only owned profile fields. Preserve the audience
on negative feedback; remote subscribed state never grants local permission.
Report incomplete readback as partial coverage. An audience-scoped erasure
request cannot become account-wide deletion, and acknowledgement cannot prove
completed erasure. If deletion readback is unavailable, refuse it with
`unsupported`.

This singleton template declares account-wide grant effects while local grants
remain audience-scoped. Check segments, backfills and double opt-in at effect
time; list-only withdrawal needs proof of safe scope. It supplies no import flag
or job-control API.

Declare whether a consent grant affects an audience or the whole account. For
account-wide effects, check every affected consent flow and prove that the
operation cannot clear suppression. Keep audience-only withdrawal separate from
explicit all-purpose withdrawal. Submit subjects separately and treat an
asynchronous job response as acceptance only.

Allow withdrawal despite an earlier unsettled grant, retaining
`reconcileRequired`. Restrict new grants until fresh, complete readback after
authenticated settlement resolves the race; if the subject is still subscribed,
issue a fresh withdrawal request ID. Do not automatically retry an uncertain
mutation. Share the atomic journal and mutable availability record across all
adapter instances for the account and environment. After restart, keep admission
quarantined until explicit host reconciliation and adapter reconstruction.

## Verify before connecting

Cover success, refusal, malformed or missing evidence, duplicates, out-of-order
observations and retry or replay with offline fixtures. A passing fixture check
does not prove account readiness, durable storage atomicity, a live integration,
a release or support tier, or authorization to perform live operations. Follow
[adapter conformance](adapter-conformance.md) to run the communications example
and check your implementation. To install a prebuilt code-owned provider recipe
or scaffold a new one with offline Stages 1–3 checks, follow
[install or scaffold a provider recipe](provider-recipes.md). Keep the adapter in your application's source or
propose it upstream through the [contribution
process](https://github.com/openlup/openlup/blob/openlup-core-v1.26.0/CONTRIBUTING.md#contribute-existing-adopter-code-then-refactor).
