# HTTP endpoint catalogue

Start here with an exact URL or action name. This source catalogue describes
OpenLup's hosts and examples. A self-hosted application selects its own routes,
ports and access policy. See [runtime and self-hosting](RUNTIME_AND_SELF_HOSTING.md)
and the [source map](SOURCE_MAP.md).

| Host or source family | Where to start | What the listing tells you |
| --- | --- | --- |
| Public reference OCI | [Dockerfile](../../Dockerfile) and [static host](../../server/runtime/public-reference/serve-static.ts) | The default image serves the reference pages and runtime health. |
| Optional reference profiles | [Reference host](../../server/runtime/public-reference/serve.ts) | The subscription, identity and operations compositions select different routes. Communications takes routes from its admitted module. |
| Neutral starter | [Starter host](../../examples/neutral-store/host/server.ts) and [PostgreSQL composition](../../examples/neutral-store/host/native-composition.ts) | Preview, database and fixture select different bindings for the same action names. |
| General Node runtime | [Runtime routing order](../../packages/platform/src/http/runtime.ts) | Application-owned entrypoints, BFF dispatch and schedules are opt-in. |
| Source entrypoints and BFF handlers | [Public runtime manifest](../../config/platform-runtime.json) and [BFF source](../../server/bff/) | The manifest declares no managed functions or cron jobs. The public catch-all has an empty route table. A handler's route literal can be used for policy or telemetry. |

## Read a route's status

A **declaration** names an operation and its contract. A **binding** supplies
an implementation to the chosen host. **Admission** can still require a
session, a role, an eligible record, a configured provider or a deployment
policy. The **witness** is the named test or procedure to run on the relevant
candidate. These source rows describe the composition and provide no live
deployment or release status.

For the starter, inspect `application.status` through the same-origin action
transport. Include `Content-Type: application/json`, `X-Starter-Request: 1`
and an `Idempotency-Key`. Its `bound` field reports the selected binding
and `checked: false` records that the host did not exercise the action.
`path` identifies the mount for store-owned actions when supplied. In
`preview`, `offer.validate` can return an estimate with `bound: false`.
In `fixture`, a binding can depend on the selected state. In `database`,
a binding can require extra authority or integration.

Search this page for the exact URL path or action name and follow its source
links. From a checkout, use [`openlup-context repo search`](DEVELOPMENT_AND_RELEASE.md#repository-context-search)
with a path, a method and path, or a managed action name. Provider-specific
handlers are listed here by purpose. Checkout search also finds their exact
source paths. For an adopter application, inspect its route declarations and
installed package version.

## Find the owner

- The static reference host owns runtime health. The starter uses `GET /api/config`
  for its HTTP health probe.
- `/api/cron/subscription-sweep` goes to its source handler and adjacent test.
  The public reference and neutral starter do not register that HTTP job.
- `operator.hold` goes to the starter action registry and the Commerce
  binding. An authenticated operator also needs a Commerce operator record.
- `offer.validate` goes to the starter's purchase binding and preview
  estimate. In database mode, tax-exclusive quotes can use the configured
  [store-owned tax adapter](../../examples/neutral-store/owned/tax-adapter.ts).
  `tracking.read` goes to the starter's declared refusal.
- `/api/bff/admin/platform/pipeline` goes to the operations reference mount.
  The public policy blocks it before operator authorization. Its witness
  exercises that denial and the admitted alerts read.

<!-- http-endpoints:start -->
## Public reference and optional profiles

The public OCI rows come from the [capability manifest](../../config/public-reference-capability-manifest.json) and [site route manifest](../../config/public-reference-site-routes.json). The [static-host tests](../../server/runtime/public-reference/serve.test.ts) exercise HTML, health and excluded API paths.
The BFF rows below are opt-in. For the disposable subscription and identity hosts, selection uses `OPENLUP_REFERENCE_PROFILE` and the profile's startup admission. Operations takes host-supplied bindings. Communications takes routes from its supplied admission object.

| HTTP route | Purpose and conditions | Profile and witness |
| --- | --- | --- |
| `GET /` | Serve the built HTML page | Public OCI [source](../../server/runtime/public-reference/serve-static.ts) · [test](../../server/runtime/public-reference/serve.test.ts) |
| `HEAD /` | Serve the built HTML page with headers only | Public OCI [source](../../server/runtime/public-reference/serve-static.ts) · [test](../../server/runtime/public-reference/serve.test.ts) |
| `GET /items/field-notes` | Serve the built HTML page | Public OCI [source](../../server/runtime/public-reference/serve-static.ts) · [test](../../server/runtime/public-reference/serve.test.ts) |
| `HEAD /items/field-notes` | Serve the built HTML page with headers only | Public OCI [source](../../server/runtime/public-reference/serve-static.ts) · [test](../../server/runtime/public-reference/serve.test.ts) |
| `GET /healthz` | Report liveness with a JSON body | Public OCI [source](../../server/runtime/public-reference/serve-static.ts) · [test](../../server/runtime/public-reference/serve.test.ts) |
| `HEAD /healthz` | Report liveness with headers only | Public OCI [source](../../server/runtime/public-reference/serve-static.ts) · [test](../../server/runtime/public-reference/serve.test.ts) |
| `GET /api/bff/catalog/items` | Read the reference catalogue | Subscription [source](../../server/runtime/public-reference/subscriptionProfile.ts) · [test](../../server/runtime/public-reference/subscriptionProfile.test.ts) |
| `POST /api/bff/commerce/checkouts` | Create a checkout in the captured local payment profile | Subscription [source](../../server/runtime/public-reference/subscriptionProfile.ts) · [test](../../server/runtime/public-reference/subscriptionProfile.test.ts) |
| `POST /api/bff/customers/magic-link` | Request a customer sign-in challenge | Subscription [source](../../server/runtime/public-reference/subscriptionProfile.ts) · [test](../../server/runtime/public-reference/subscriptionProfile.test.ts)<br>Identity [source](../../server/runtime/auth/referenceIdentityPolicy.ts) · [test](../../server/runtime/auth/identityReadiness.test.ts) |
| `POST /api/bff/customers/reconcile-account` | Reconcile the signed-in identity with its customer account | Subscription [source](../../server/runtime/public-reference/subscriptionProfile.ts) · [test](../../server/runtime/public-reference/subscriptionProfile.test.ts)<br>Identity [source](../../server/runtime/auth/referenceIdentityPolicy.ts) · [test](../../server/runtime/auth/identityReadiness.test.ts) |
| `GET /api/bff/customers/me` | Read the current customer identity | Subscription [source](../../server/runtime/public-reference/subscriptionProfile.ts) · [test](../../server/runtime/public-reference/subscriptionProfile.test.ts)<br>Identity [source](../../server/runtime/auth/referenceIdentityPolicy.ts) · [test](../../server/runtime/auth/identityReadiness.test.ts) |
| `GET /api/bff/customers/account` | Read the customer account and subscriptions | Subscription [source](../../server/runtime/public-reference/subscriptionProfile.ts) · [test](../../server/runtime/public-reference/subscriptionProfile.test.ts) |
| `POST /api/bff/customers/subscriptions/action` | Change the next renewal date | Subscription [source](../../server/runtime/public-reference/subscriptionProfile.ts) · [test](../../server/runtime/public-reference/subscriptionProfile.test.ts) |
| `GET /api/bff/reference-journey/operator/subscription-readback` | Read the reference subscription journey for an operator | Subscription [source](../../server/runtime/public-reference/subscriptionProfile.ts) · [test](../../server/runtime/public-reference/subscriptionProfile.test.ts) |
| `POST /api/bff/customers/verify-otp` | Verify a customer challenge | Identity [source](../../server/runtime/auth/referenceIdentityPolicy.ts) · [test](../../server/runtime/auth/identityReadiness.test.ts) |
| `POST /api/bff/admin/platform/magic-link` | Request an operator sign-in challenge | Identity [source](../../server/runtime/auth/referenceIdentityPolicy.ts) · [test](../../server/runtime/auth/identityReadiness.test.ts) |
| `POST /api/bff/admin/platform/verify-otp` | Verify an operator challenge | Identity [source](../../server/runtime/auth/referenceIdentityPolicy.ts) · [test](../../server/runtime/auth/identityReadiness.test.ts) |
| `GET /api/bff/admin/platform/me` | Read the current operator and role | Identity [source](../../server/runtime/auth/referenceIdentityPolicy.ts) · [test](../../server/runtime/auth/identityReadiness.test.ts) |
| `POST /api/bff/admin/platform/admin-users/invite` | Invite an operator | Identity [source](../../server/runtime/auth/referenceIdentityPolicy.ts) · [test](../../server/runtime/auth/identityReadiness.test.ts) |
| `POST /api/bff/admin/platform/admin-users/remove` | Remove operator access | Identity [source](../../server/runtime/auth/referenceIdentityPolicy.ts) · [test](../../server/runtime/auth/identityReadiness.test.ts) |
| `POST /api/bff/admin/identity/privacy/export` | Request personal data export | Identity [source](../../server/runtime/auth/referenceIdentityPolicy.ts) · [test](../../server/runtime/auth/identityReadiness.test.ts) |
| `POST /api/bff/admin/identity/privacy/erase` | Request personal data erasure | Identity [source](../../server/runtime/auth/referenceIdentityPolicy.ts) · [test](../../server/runtime/auth/identityReadiness.test.ts) |
| `GET /api/bff/admin/platform/alerts` | Read operational alerts. Requires operations ports, a Host matching `APP_BASE_URL` and operator access. | Operations [source](../../server/runtime/public-reference/serve.ts) · [test](../../server/runtime/public-reference/m14OperationsBinding.test.ts) |
| `GET /api/bff/admin/platform/pipeline` | Read the operational pipeline. Requires operations ports and a Host matching `APP_BASE_URL`. The public route policy returns 503 before authorization when mounted. | Operations [source](../../server/runtime/public-reference/serve.ts) · [test](../../server/runtime/public-reference/m14OperationsBinding.test.ts) |

### Optional browser pages

The [reference host](../../server/runtime/public-reference/serve.ts) serves these pages only for the selected profile.

| HTTP route | Profile, conditions and witness |
| --- | --- |
| `GET /sign-in` | Identity: Selected disposable identity profile, owned startup admission, matching Host and identity build. [page set](../../server/runtime/auth/referenceIdentityPolicy.ts) · [method guard](../../server/runtime/public-reference/serve-static.ts) · [test](../../server/runtime/auth/referenceIdentity.test.ts)<br>Subscription: Selected disposable subscription profile, startup admission, matching Host and subscription build. [page set](../../server/runtime/public-reference/subscriptionProfile.ts) · [method guard](../../server/runtime/public-reference/serve-static.ts) · [test](../../server/runtime/public-reference/browserIdentity.test.ts) |
| `HEAD /sign-in` | Identity: Selected disposable identity profile, owned startup admission, matching Host and identity build. [page set](../../server/runtime/auth/referenceIdentityPolicy.ts) · [method guard](../../server/runtime/public-reference/serve-static.ts) · [test](../../server/runtime/auth/referenceIdentity.test.ts)<br>Subscription: Selected disposable subscription profile, startup admission, matching Host and subscription build. [page set](../../server/runtime/public-reference/subscriptionProfile.ts) · [method guard](../../server/runtime/public-reference/serve-static.ts) · [test](../../server/runtime/public-reference/browserIdentity.test.ts) |
| `GET /account` | Identity: Selected disposable identity profile, owned startup admission, matching Host and identity build. [page set](../../server/runtime/auth/referenceIdentityPolicy.ts) · [method guard](../../server/runtime/public-reference/serve-static.ts) · [test](../../server/runtime/auth/referenceIdentity.test.ts)<br>Subscription: Selected disposable subscription profile, startup admission, matching Host and subscription build. [page set](../../server/runtime/public-reference/subscriptionProfile.ts) · [method guard](../../server/runtime/public-reference/serve-static.ts) · [test](../../server/runtime/public-reference/browserIdentity.test.ts) |
| `HEAD /account` | Identity: Selected disposable identity profile, owned startup admission, matching Host and identity build. [page set](../../server/runtime/auth/referenceIdentityPolicy.ts) · [method guard](../../server/runtime/public-reference/serve-static.ts) · [test](../../server/runtime/auth/referenceIdentity.test.ts)<br>Subscription: Selected disposable subscription profile, startup admission, matching Host and subscription build. [page set](../../server/runtime/public-reference/subscriptionProfile.ts) · [method guard](../../server/runtime/public-reference/serve-static.ts) · [test](../../server/runtime/public-reference/browserIdentity.test.ts) |
| `GET /account/auth/callback` | Identity: Selected disposable identity profile, owned startup admission, matching Host and identity build. [page set](../../server/runtime/auth/referenceIdentityPolicy.ts) · [method guard](../../server/runtime/public-reference/serve-static.ts) · [test](../../server/runtime/auth/referenceIdentity.test.ts)<br>Subscription: Selected disposable subscription profile, startup admission, matching Host and subscription build. [page set](../../server/runtime/public-reference/subscriptionProfile.ts) · [method guard](../../server/runtime/public-reference/serve-static.ts) · [test](../../server/runtime/public-reference/browserIdentity.test.ts) |
| `HEAD /account/auth/callback` | Identity: Selected disposable identity profile, owned startup admission, matching Host and identity build. [page set](../../server/runtime/auth/referenceIdentityPolicy.ts) · [method guard](../../server/runtime/public-reference/serve-static.ts) · [test](../../server/runtime/auth/referenceIdentity.test.ts)<br>Subscription: Selected disposable subscription profile, startup admission, matching Host and subscription build. [page set](../../server/runtime/public-reference/subscriptionProfile.ts) · [method guard](../../server/runtime/public-reference/serve-static.ts) · [test](../../server/runtime/public-reference/browserIdentity.test.ts) |
| `GET /admin` | Identity: Selected disposable identity profile, owned startup admission, matching Host and identity build. [page set](../../server/runtime/auth/referenceIdentityPolicy.ts) · [method guard](../../server/runtime/public-reference/serve-static.ts) · [test](../../server/runtime/auth/referenceIdentity.test.ts) |
| `HEAD /admin` | Identity: Selected disposable identity profile, owned startup admission, matching Host and identity build. [page set](../../server/runtime/auth/referenceIdentityPolicy.ts) · [method guard](../../server/runtime/public-reference/serve-static.ts) · [test](../../server/runtime/auth/referenceIdentity.test.ts) |
| `GET /admin/login` | Identity: Selected disposable identity profile, owned startup admission, matching Host and identity build. [page set](../../server/runtime/auth/referenceIdentityPolicy.ts) · [method guard](../../server/runtime/public-reference/serve-static.ts) · [test](../../server/runtime/auth/referenceIdentity.test.ts) |
| `HEAD /admin/login` | Identity: Selected disposable identity profile, owned startup admission, matching Host and identity build. [page set](../../server/runtime/auth/referenceIdentityPolicy.ts) · [method guard](../../server/runtime/public-reference/serve-static.ts) · [test](../../server/runtime/auth/referenceIdentity.test.ts) |
| `GET /admin/auth/callback` | Identity: Selected disposable identity profile, owned startup admission, matching Host and identity build. [page set](../../server/runtime/auth/referenceIdentityPolicy.ts) · [method guard](../../server/runtime/public-reference/serve-static.ts) · [test](../../server/runtime/auth/referenceIdentity.test.ts) |
| `HEAD /admin/auth/callback` | Identity: Selected disposable identity profile, owned startup admission, matching Host and identity build. [page set](../../server/runtime/auth/referenceIdentityPolicy.ts) · [method guard](../../server/runtime/public-reference/serve-static.ts) · [test](../../server/runtime/auth/referenceIdentity.test.ts) |
| `GET /subscribe` | Subscription: Selected disposable subscription profile, startup admission, matching Host and subscription build. [page set](../../server/runtime/public-reference/subscriptionProfile.ts) · [method guard](../../server/runtime/public-reference/serve-static.ts) · [test](../../server/runtime/public-reference/browserIdentity.test.ts) |
| `HEAD /subscribe` | Subscription: Selected disposable subscription profile, startup admission, matching Host and subscription build. [page set](../../server/runtime/public-reference/subscriptionProfile.ts) · [method guard](../../server/runtime/public-reference/serve-static.ts) · [test](../../server/runtime/public-reference/browserIdentity.test.ts) |
| `GET /konto` | Subscription: Selected disposable subscription profile, startup admission, matching Host and subscription build. [page set](../../server/runtime/public-reference/subscriptionProfile.ts) · [method guard](../../server/runtime/public-reference/serve-static.ts) · [test](../../server/runtime/public-reference/browserIdentity.test.ts) |
| `HEAD /konto` | Subscription: Selected disposable subscription profile, startup admission, matching Host and subscription build. [page set](../../server/runtime/public-reference/subscriptionProfile.ts) · [method guard](../../server/runtime/public-reference/serve-static.ts) · [test](../../server/runtime/public-reference/browserIdentity.test.ts) |
| `GET /zaloguj-sie` | Subscription: Selected disposable subscription profile, startup admission, matching Host and subscription build. [page set](../../server/runtime/public-reference/subscriptionProfile.ts) · [method guard](../../server/runtime/public-reference/serve-static.ts) · [test](../../server/runtime/public-reference/browserIdentity.test.ts) |
| `HEAD /zaloguj-sie` | Subscription: Selected disposable subscription profile, startup admission, matching Host and subscription build. [page set](../../server/runtime/public-reference/subscriptionProfile.ts) · [method guard](../../server/runtime/public-reference/serve-static.ts) · [test](../../server/runtime/public-reference/browserIdentity.test.ts) |
| `GET /konto/auth/callback` | Subscription: Selected disposable subscription profile, startup admission, matching Host and subscription build. [page set](../../server/runtime/public-reference/subscriptionProfile.ts) · [method guard](../../server/runtime/public-reference/serve-static.ts) · [test](../../server/runtime/public-reference/browserIdentity.test.ts) |
| `HEAD /konto/auth/callback` | Subscription: Selected disposable subscription profile, startup admission, matching Host and subscription build. [page set](../../server/runtime/public-reference/subscriptionProfile.ts) · [method guard](../../server/runtime/public-reference/serve-static.ts) · [test](../../server/runtime/public-reference/browserIdentity.test.ts) |
| `GET /admin/communications` | Communications: Selected profile, current module admission, matching Host and communications build. [mount](../../server/runtime/public-reference/communications.ts) · [admission test](../../server/runtime/public-reference/communications.test.ts) |
| `HEAD /admin/communications` | Communications: Selected profile, current module admission, matching Host and communications build. [mount](../../server/runtime/public-reference/communications.ts) · [admission test](../../server/runtime/public-reference/communications.test.ts) |

## Starter actions

The registry declares **129** managed actions.

Use POST for the starter paths below. The general admission class comes from the [action registry](../../examples/neutral-store/shared/operation-types.ts). The named handler can impose narrower conditions. With configured data, the starter's [PostgreSQL composition](../../examples/neutral-store/host/native-composition.ts) and [binding witness](../../examples/neutral-store/browser/native-intake-contract.ts) expose the runtime bindings. The [action contract tests](../../examples/neutral-store/test/bindings.test.ts) cover request and response behavior. The [fixture host tests](../../examples/neutral-store/test/fixture-host.test.ts) exercise local scenarios.

| POST path | Purpose | Admission class | Availability | Handler or dispatch |
| --- | --- | --- | --- | --- |
| `/api/actions/checkout.tokenPay` | Start payment using a checkout recovery token | public | Sandbox payment rail · Fixture | [source](../../examples/neutral-store/host/checkout-recovery.ts) |
| `/api/actions/checkout.inlineRetry` | Retry a refused payment in the current checkout | public | Sandbox payment rail · Fixture | [source](../../examples/neutral-store/host/checkout-recovery.ts) |
| `/api/actions/checkout.payment` | Inspect the current attempt, with a compatibility simulation input | public | Checkout credential or owned order, simulation requires sandbox · Fixture | [source](../../examples/neutral-store/host/checkout-recovery.ts) |
| `/api/actions/checkout.paymentSimulate` | Supply a test outcome for an existing checkout payment attempt | public | Sandbox payment rail · Fixture | [source](../../examples/neutral-store/host/checkout-recovery.ts) |
| `/api/actions/checkout.paymentLink` | Queue an email with a checkout payment link | public | Checkout continuation cookie | [source](../../examples/neutral-store/host/checkout-recovery.ts) |
| `/api/actions/checkout.recovery` | Inspect or continue a recoverable checkout | public | Recovery token, recreation and simulation require sandbox · Fixture | [source](../../examples/neutral-store/host/checkout-recovery.ts) |
| `/api/actions/checkout.recoverySimulate` | Supply a test outcome for a recreated checkout | public | Sandbox payment rail | [source](../../examples/neutral-store/host/checkout-recovery.ts) |
| `/api/actions/checkout.create` | Create a checkout order and prepare payment | public | PostgreSQL binding · Fixture | [source](../../examples/neutral-store/host/purchase-composition.ts) |
| `/api/actions/checkout.continuation` | Resume or abandon the checkout identified by a command key | public | PostgreSQL binding · Fixture | [source](../../examples/neutral-store/host/purchase-composition.ts) |
| `/api/actions/checkout.read` | Read order and checkout state | public | PostgreSQL binding · Fixture | [source](../../examples/neutral-store/host/purchase-composition.ts) |
| `/api/actions/payment.simulate` | Start a sandbox attempt and apply a simulated outcome | public | Sandbox payment rail · Fixture | [source](../../examples/neutral-store/host/purchase-composition.ts) |
| `/api/actions/payment.recover` | Read a failed-renewal case or authorize a later retry | public | Customer session and eligible recovery token | [source](../../examples/neutral-store/host/authenticated-recovery.ts) |
| `/api/actions/account.billing` | List and manage billing profiles | customer | PostgreSQL binding | [source](../../examples/neutral-store/host/e4-composition.ts) |
| `/api/actions/account.defaults` | Read defaults for a checkout kind | customer | PostgreSQL binding | [source](../../examples/neutral-store/host/e4-composition.ts) |
| `/api/actions/account.addresses` | List and manage saved delivery and billing addresses | customer | PostgreSQL binding | [source](../../examples/neutral-store/host/e4-composition.ts) |
| `/api/actions/account.paymentPreference` | Read or save payment preferences | customer | PostgreSQL binding | [source](../../examples/neutral-store/host/e4-composition.ts) |
| `/api/actions/account.deliveryPreference` | Read or save delivery preferences | customer | PostgreSQL binding | [source](../../examples/neutral-store/host/e4-composition.ts) |
| `/api/actions/subscription.savedAddress` | Assign a saved delivery address to a subscription | customer | PostgreSQL binding | [source](../../examples/neutral-store/host/e4-composition.ts) |
| `/api/actions/account.profile` | Update the customer profile | customer | PostgreSQL binding | [source](../../examples/neutral-store/host/e4-composition.ts) |
| `/api/actions/account.support` | Request an address or privacy review or read your support receipts | customer | PostgreSQL binding | [source](../../examples/neutral-store/host/e4-composition.ts) |
| `/api/actions/account.invoiceCorrection` | Request a correction to an invoice | customer | PostgreSQL binding | [source](../../examples/neutral-store/host/e4-composition.ts) |
| `/api/actions/checkout.recoveryStart` | Start recovery for an owned order or subscription | customer | PostgreSQL binding | [source](../../examples/neutral-store/host/native-composition.ts) |
| `/api/actions/operator.paymentLink` | Copy or queue a checkout payment link | operator | PostgreSQL binding | [source](../../examples/neutral-store/host/e4-composition.ts) |
| `/api/actions/operator.replacement` | Request a replacement shipment | operator | PostgreSQL binding | [source](../../examples/neutral-store/host/e4-composition.ts) |
| `/api/actions/operator.cancelFulfillment` | Cancel a fulfillment order | operator | PostgreSQL binding | [source](../../examples/neutral-store/host/e4-composition.ts) |
| `/api/actions/operator.prepareShipment` | Prepare the first parcel of a paid order | operator | PostgreSQL binding | [source](../../examples/neutral-store/host/e4-composition.ts) |
| `/api/actions/operator.releaseRenewalHold` | Release a renewal held by an order that will never be sent | operator | PostgreSQL binding | [source](../../examples/neutral-store/host/e4-composition.ts) |
| `/api/actions/account.read` | Read account, subscription and renewal views | customer | PostgreSQL binding · Fixture | [source](../../examples/neutral-store/host/native-composition.ts) |
| `/api/actions/account.orders` | List customer orders or read an owned order | customer | PostgreSQL binding · Fixture | [source](../../examples/neutral-store/host/native-composition.ts) |
| `/api/actions/account.orderDetail` | Read detail for a customer order | customer | PostgreSQL binding · Fixture | [source](../../examples/neutral-store/host/native-composition.ts) |
| `/api/actions/account.paymentMethods` | List saved methods. Unknown card details and default status are null. | customer | PostgreSQL binding · Fixture | [source](../../examples/neutral-store/host/native-composition.ts) |
| `/api/actions/account.paymentMethodSetup` | Report saved payment method setup as unconfigured | customer | PostgreSQL binding · Fixture | [source](../../examples/neutral-store/host/native-composition.ts) |
| `/api/actions/account.deliveryAlignmentConfirm` | Confirm a delivered replacement shipment with matching evidence. The fixture refuses confirmation. | customer | PostgreSQL binding · Fixture | [source](../../examples/neutral-store/host/native-composition.ts) |
| `/api/actions/account.invoice` | List invoices for an order or download a document | customer | PostgreSQL binding | [source](../../examples/neutral-store/host/e4-composition.ts) |
| `/api/actions/account.consent` | Read or withdraw newsletter consent | customer | PostgreSQL binding | [source](../../examples/neutral-store/host/native-composition.ts) |
| `/api/actions/subscription.cancelDirect` | Cancel a subscription | customer | PostgreSQL binding · Fixture | [source](../../examples/neutral-store/host/native-composition.ts) |
| `/api/actions/subscription.cancelFeedback` | Record cancellation feedback | customer | PostgreSQL binding · Fixture | [source](../../examples/neutral-store/host/native-composition.ts) |
| `/api/actions/subscription.acceptSaveOffer` | Accept a renewal retention offer | customer | PostgreSQL binding · Fixture | [source](../../examples/neutral-store/host/native-composition.ts) |
| `/api/actions/subscription.command` | Apply a lifecycle command or subscription edit | customer | PostgreSQL binding · Fixture | [source](../../examples/neutral-store/host/native-composition.ts) |
| `/api/actions/subscription.preview` | Preview the result of a subscription edit | customer | PostgreSQL binding | [source](../../examples/neutral-store/host/subscription-editors.ts) |
| `/api/actions/subscription.catalog` | Read catalogue options for a subscription editor | customer | PostgreSQL binding | [source](../../examples/neutral-store/host/subscription-editors.ts) |
| `/api/actions/subscription.address` | Change the subscription delivery destination | customer | PostgreSQL binding | [source](../../examples/neutral-store/host/purchase-composition.ts) |
| `/api/actions/return.request` | Open a return request for an eligible order | customer | PostgreSQL binding | [source](../../examples/neutral-store/host/e4-composition.ts) |
| `/api/actions/auth.request` | Request a customer sign-in challenge | public | PostgreSQL binding | [source](../../examples/neutral-store/host/native-composition.ts) |
| `/api/actions/auth.verify` | Verify a customer sign-in challenge | public | PostgreSQL binding | [source](../../examples/neutral-store/host/native-composition.ts) |
| `/api/actions/auth.callback` | Redeem a customer sign-in link | public | PostgreSQL binding | [source](../../examples/neutral-store/host/native-composition.ts) |
| `/api/actions/auth.signOut` | End the current browser session | public | PostgreSQL binding | [source](../../examples/neutral-store/host/native-composition.ts) |
| `/api/actions/auth.operator` | Request or redeem an operator sign-in challenge | public | PostgreSQL binding | [source](../../examples/neutral-store/host/native-composition.ts) |
| `/api/actions/operator.orders` | List orders in the operator console | operator | PostgreSQL binding | [source](../../examples/neutral-store/host/native-composition.ts) |
| `/api/actions/operator.order` | Read details for an order | operator | PostgreSQL binding | [source](../../examples/neutral-store/host/native-composition.ts) |
| `/api/actions/operator.hold` | Place a hold on order fulfillment | operator | Commerce operator record · Fixture | [source](../../examples/neutral-store/host/e4-composition.ts) |
| `/api/actions/operator.release` | Release an order fulfillment hold | operator | Commerce operator record · Fixture | [source](../../examples/neutral-store/host/e4-composition.ts) |
| `/api/actions/operator.cancelUnpaid` | Cancel an unpaid order | operator | Commerce operator record | [source](../../examples/neutral-store/host/e4-composition.ts) |
| `/api/actions/operator.externalRefund` | Record a refund made outside OpenLup | operator | Commerce operator record | [source](../../examples/neutral-store/host/e4-composition.ts) |
| `/api/actions/operator.customerSearch` | Search customer support records | operator | Active communications operator record | [source](../../examples/neutral-store/host/operator-composition.ts) |
| `/api/actions/operator.customer` | Read a customer support record | operator | Active communications operator record | [source](../../examples/neutral-store/host/operator-composition.ts) |
| `/api/actions/operator.recovery` | Issue payment recovery for an eligible failed renewal | operator | Active communications operator record | [source](../../examples/neutral-store/host/operator-recovery.ts) |
| `/api/actions/operator.shipments` | List shipments | operator | PostgreSQL binding | [source](../../examples/neutral-store/host/e4-composition.ts) |
| `/api/actions/operator.shipment` | Read details for a shipment | operator | PostgreSQL binding | [source](../../examples/neutral-store/host/e4-composition.ts) |
| `/api/actions/operator.label` | Record parcel label information | operator | PostgreSQL binding | [source](../../examples/neutral-store/host/e4-composition.ts) |
| `/api/actions/operator.handoff` | Record handoff to a carrier | operator | PostgreSQL binding | [source](../../examples/neutral-store/host/e4-composition.ts) |
| `/api/actions/operator.delivery` | Record a shipment tracking or delivery event | operator | PostgreSQL binding | [source](../../examples/neutral-store/host/e4-composition.ts) |
| `/api/actions/operator.invoice` | Read the invoice state for an order | operator | PostgreSQL binding | [source](../../examples/neutral-store/host/e4-composition.ts) |
| `/api/actions/operator.returnApprove` | Approve a return request | operator | Commerce operator record · Fixture | [source](../../examples/neutral-store/host/e4-composition.ts) |
| `/api/actions/operator.returnReject` | Reject a return request | operator | Commerce operator record · Fixture | [source](../../examples/neutral-store/host/e4-composition.ts) |
| `/api/actions/operator.bundles` | List bundles | operator | PostgreSQL binding | [source](../../examples/neutral-store/host/operator-composition.ts) |
| `/api/actions/operator.bundle` | Read one product bundle | operator | PostgreSQL binding | [source](../../examples/neutral-store/host/operator-composition.ts) |
| `/api/actions/operator.bundleCommand` | Edit a bundle, its target price or its lifecycle state | operator | PostgreSQL binding | [source](../../examples/neutral-store/host/operator-composition.ts) |
| `/api/actions/operator.catalogDrafts` | Read, write or prepare catalogue drafts | operator | Publication preparation can require the catalogue publication connection | [source](../../examples/neutral-store/host/operator-composition.ts) |
| `/api/actions/operator.catalogPublication` | Read or operate catalogue publication and price setup | operator | Catalogue publication connection | [source](../../examples/neutral-store/host/operator-composition.ts) |
| `/api/actions/operator.reviews` | List order reviews | operator | PostgreSQL binding | [source](../../examples/neutral-store/host/e-composition.ts) |
| `/api/actions/operator.reviewModerate` | Publish or hide an order review | operator | PostgreSQL binding | [source](../../examples/neutral-store/host/e-composition.ts) |
| `/api/actions/operator.partners` | List partner applications | operator | PostgreSQL binding | [source](../../examples/neutral-store/host/e-composition.ts) |
| `/api/actions/operator.partnerTransition` | Move a partner application to another state | operator | PostgreSQL binding | [source](../../examples/neutral-store/host/e-composition.ts) |
| `/api/actions/operator.exceptionsAssign` | Claim a support case, transfer or accept it, or extend its deadline | operator | PostgreSQL binding | [source](../../examples/neutral-store/host/admin-composition.ts) |
| `/api/actions/operator.exceptionsList` | Review support exceptions across orders and subscriptions | operator | PostgreSQL binding | [source](../../examples/neutral-store/host/admin-composition.ts) |
| `/api/actions/operator.omsListOrders` | List and filter OMS orders | operator | PostgreSQL binding · Fixture | [source](../../examples/neutral-store/host/admin-composition.ts) |
| `/api/actions/operator.omsGetOrderDetail` | Read detailed OMS order view and notes | operator | PostgreSQL binding · Fixture | [source](../../examples/neutral-store/host/admin-composition.ts) |
| `/api/actions/operator.omsGroupActivation` | Retry pending subscription groups or reserve a paid group for refund | operator | Commerce operator record | [source](../../examples/neutral-store/host/admin-composition.ts) |
| `/api/actions/operator.omsAddNote` | Add an internal operator note to an order | operator | PostgreSQL binding · Fixture | [source](../../examples/neutral-store/host/admin-composition.ts) |
| `/api/actions/operator.omsExportCsv` | Export filtered OMS orders as CSV | operator | PostgreSQL binding · Fixture | [source](../../examples/neutral-store/host/admin-composition.ts) |
| `/api/actions/operator.customersList` | List and filter customer records | operator | PostgreSQL binding · Fixture | [source](../../examples/neutral-store/host/admin-composition.ts) |
| `/api/actions/operator.customerDetail` | Read customer summary, orders and subscriptions | operator | PostgreSQL binding · Fixture | [source](../../examples/neutral-store/host/admin-composition.ts) |
| `/api/actions/operator.customerCorrectEmail` | Correct a customer email and revoke active sessions | operator | PostgreSQL binding · Fixture | [source](../../examples/neutral-store/host/admin-composition.ts) |
| `/api/actions/operator.subscriptionPause` | Pause a customer subscription with reason | operator | PostgreSQL binding · Fixture | [source](../../examples/neutral-store/host/admin-composition.ts) |
| `/api/actions/operator.subscriptionResume` | Resume a paused customer subscription | operator | PostgreSQL binding · Fixture | [source](../../examples/neutral-store/host/admin-composition.ts) |
| `/api/actions/operator.subscriptionCancel` | Cancel a customer subscription with reason | operator | PostgreSQL binding · Fixture | [source](../../examples/neutral-store/host/admin-composition.ts) |
| `/api/actions/operator.subscriptionNextDate` | Update a subscription's next billing date | operator | PostgreSQL binding · Fixture | [source](../../examples/neutral-store/host/admin-composition.ts) |
| `/api/actions/operator.dunningList` | List overdue or dunning renewal cases | operator | PostgreSQL binding · Fixture | [source](../../examples/neutral-store/host/admin-composition.ts) |
| `/api/actions/operator.dunningRetry` | Schedule or trigger a dunning payment retry | operator | Host dunning retry rail · Fixture | [source](../../examples/neutral-store/host/admin-composition.ts) |
| `/api/actions/operator.support` | Find and record the disposition of customer requests | operator | PostgreSQL binding | [source](../../examples/neutral-store/host/admin-composition.ts) |
| `/api/actions/operator.adminList` | List operator accounts and roles | operator | PostgreSQL binding · Fixture | [source](../../examples/neutral-store/host/admin-composition.ts) |
| `/api/actions/operator.adminInvite` | Invite a new operator account | operator | Host operator invitation handler · Fixture | [source](../../examples/neutral-store/host/admin-composition.ts) |
| `/api/actions/operator.adminRemove` | Revoke an operator account and its sessions | operator | Host operator removal handler · Fixture | [source](../../examples/neutral-store/host/admin-composition.ts) |
| `/api/actions/operator.workspaceMetadata` | Read workspace capabilities and custom admin actions | operator | PostgreSQL binding · Fixture | [source](../../examples/neutral-store/host/admin-composition.ts) |
| `/api/actions/operator.returnsList` | List return requests in the operator console | operator | PostgreSQL binding · Fixture | [source](../../examples/neutral-store/host/admin-composition.ts) |
| `/api/actions/operator.returnInspect` | Record return inspection details | operator | PostgreSQL binding · Fixture | [source](../../examples/neutral-store/host/admin-composition.ts) |
| `/api/actions/operator.returnRecordReceipt` | Record parcel receipt for a return request | operator | PostgreSQL binding · Fixture | [source](../../examples/neutral-store/host/admin-composition.ts) |
| `/api/actions/operator.returnDecideStock` | Decide stock disposition for a received return item | operator | Host return stock owner · Fixture | [source](../../examples/neutral-store/host/admin-composition.ts) |
| `/api/actions/operator.refundPreview` | Show the exact refund amount or the next step when the store cannot send it | operator | PostgreSQL binding · Fixture | [source](../../examples/neutral-store/host/admin-composition.ts) |
| `/api/actions/operator.refundOrder` | Refund a paid order or a received return in full or by item | operator | Commerce operator record · Fixture | [source](../../examples/neutral-store/host/admin-composition.ts) |
| `/api/actions/operator.refundCheck` | Look up an unanswered or unconfirmed order refund without sending money | operator | PostgreSQL binding · Fixture | [source](../../examples/neutral-store/host/admin-composition.ts) |
| `/api/actions/operator.returnLinkRefund` | Confirm that a settled refund paid a received return, without sending money | operator | Commerce operator record · Fixture | [source](../../examples/neutral-store/host/admin-composition.ts) |
| `/api/actions/operator.returnIssueRefund` | Issue refund settlement for an inspected return | operator | Host return refund settlement rail · Fixture | [source](../../examples/neutral-store/host/admin-composition.ts) |
| `/api/actions/operator.commsHistory` | Inspect redacted customer message history | operator | PostgreSQL binding · Fixture | [source](../../examples/neutral-store/host/admin-composition.ts) |
| `/api/actions/operator.commsCopy` | Request one confirmed copy of a delivered parcel notice | operator | PostgreSQL binding · Fixture | [source](../../examples/neutral-store/host/admin-composition.ts) |
| `/api/actions/operator.commsPreview` | Report that template preview is unavailable in the starter | operator | PostgreSQL binding · Fixture | [source](../../examples/neutral-store/host/admin-composition.ts) |
| `/api/actions/operator.commsOutboxList` | Inspect the shared event outbox | operator | PostgreSQL binding · Fixture | [source](../../examples/neutral-store/host/admin-composition.ts) |
| `/api/actions/operator.commsOutboxReplay` | Refuse replay of shared events in the starter | operator | PostgreSQL binding · Fixture | [source](../../examples/neutral-store/host/admin-composition.ts) |
| `/api/actions/operator.privacyListRequests` | List personal data export and erasure requests | operator | PostgreSQL binding · Fixture | [source](../../examples/neutral-store/host/admin-composition.ts) |
| `/api/actions/operator.privacyApproveExport` | Approve a pending personal data export request | operator | Host privacy export approval handler · Fixture | [source](../../examples/neutral-store/host/admin-composition.ts) |
| `/api/actions/operator.privacyExecuteErasure` | Execute an eligible personal data erasure request | operator | Host privacy erasure execution handler · Fixture | [source](../../examples/neutral-store/host/admin-composition.ts) |
| `/api/actions/operator.settingsRead` | Read active workspace settings values | operator | PostgreSQL binding · Fixture | [source](../../examples/neutral-store/host/admin-composition.ts) |
| `/api/actions/operator.catalogStockList` | Read catalogue stock and inventory projections | operator | PostgreSQL binding · Fixture | [source](../../examples/neutral-store/host/admin-composition.ts) |
| `/api/actions/operator.stockCount` | Record the stock that an operator counted for one SKU | operator | PostgreSQL binding · Fixture | [source](../../examples/neutral-store/host/admin-composition.ts) |
| `/api/actions/operator.systemDiagnostics` | Read platform health and diagnostic status | operator | PostgreSQL binding · Fixture | [source](../../examples/neutral-store/host/admin-composition.ts) |
| `/api/actions/review.read` | Read an order review or review form | public | Valid review access grant | [source](../../examples/neutral-store/host/e-composition.ts) |
| `/api/actions/review.submit` | Submit an order review | public | Valid review access grant | [source](../../examples/neutral-store/host/e-composition.ts) |
| `/api/actions/unsubscribe.apply` | Communication unsubscribe placeholder | public | Declared refusal | [source](../../examples/neutral-store/host/bindings.ts) |
| `/api/actions/tracking.read` | Public parcel tracking placeholder | public | Declared refusal | [source](../../examples/neutral-store/host/bindings.ts) |
| `/api/actions/acquisition.submit` | Submit a tester-program application | public | PostgreSQL binding | [source](../../examples/neutral-store/host/e-composition.ts) |
| `/api/actions/research.submit` | Research submission placeholder | public | Declared refusal | [source](../../examples/neutral-store/host/bindings.ts) |
| `/api/actions/partners.submit` | Submit a partner inquiry | public | PostgreSQL binding | [source](../../examples/neutral-store/host/e-composition.ts) |
| `/api/actions/ingest.submit` | Order import placeholder | operator | Declared refusal | [source](../../examples/neutral-store/host/bindings.ts) |
| `/api/actions/application.status` | Report selected host mode and action bindings | public | Host built-in · Fixture | [source](../../examples/neutral-store/host/server.ts) |
| `/api/actions/offer.validate` | Validate a cart and quote an offer | public | Preview estimate or composed quote handler · Fixture | [source](../../examples/neutral-store/host/purchase-composition.ts) |
| `/api/actions/storefront.catalogue` | Read the starter storefront catalogue | public | PostgreSQL binding · Fixture | [source](../../examples/neutral-store/host/native-composition.ts) |
| `/api/actions/catalogue.demoTarget` | Check the database's demonstration marker | public | Catalogue publication connection | [source](../../examples/neutral-store/host/operator-composition.ts) |
| `/api/actions/account.cart` | Read or replace the signed-in customer’s saved selection | customer | Native host with a cart pool and savedCartDays enabled | [source](../../examples/neutral-store/host/native-composition.ts) |

### Other starter routes

| Method and path | Purpose | Availability | Host |
| --- | --- | --- | --- |
| `POST /api/actions/<operation>` | Dispatch an adopter-supplied `store.*` operation | Declared in the adopter's `owned/host-mount.ts`. The mount selects public, customer or operator admission. | [dispatch](../../examples/neutral-store/host/server.ts) · [mount guide](../../examples/neutral-store/docs/customization.md#add-a-store-operation) · [mount and admission](../../examples/neutral-store/host/store-operations.ts) · [test](../../examples/neutral-store/test/store-operations.test.ts) |
| `POST /api/actions/v1/<operation>` | Experimental storefront subset with resume and inspection only for continuation and payment | Explicit local US database Sandbox. Use the versioned status first. | [allowed operations](../../examples/neutral-store/host/storefront-v1.ts) · [trial conditions](../../examples/neutral-store/docs/ownership.md#local-storefront-http-trial) · [test](../../examples/neutral-store/test/store-brief.test.ts) |
| `POST /api/webhooks/{provider}` | Receive payment events | PostgreSQL composition with a provider payment rail | [path](../../examples/neutral-store/host/native-composition.ts) · [dispatch](../../examples/neutral-store/host/server.ts) |
| `POST /api/webhooks/<provider>` | Dispatch an adopter-supplied webhook with the raw body | Adopter's `owned/host-mount.ts` exports `providerWebhookRoutes` | [mount and validation](../../examples/neutral-store/host/store-operations.ts) · [dispatch](../../examples/neutral-store/host/server.ts) · [test](../../examples/neutral-store/test/provider-slot.test.ts) |
| `GET /api/config` | Read browser configuration and probe the starter HTTP listener | Standard starter | [source](../../examples/neutral-store/host/server.ts) |
| `GET /api/payment-element.js` | Load the browser payment form module, or an empty export when no module is supplied | Standard starter | [source](../../examples/neutral-store/host/server.ts) |
| `GET /` | Redirect a visitor without a fixture session into the initial fixture state | Fixture | [source](../../examples/neutral-store/host/fixture-mode.ts) · [test](../../examples/neutral-store/test/fixture-host.test.ts) |
| `GET /api/fixtures/states` | List test states | Fixture | [source](../../examples/neutral-store/host/fixture-mode.ts) |
| `POST /api/fixtures/state` | Select a test state for the browser session | Fixture | [source](../../examples/neutral-store/host/fixture-mode.ts) |
| `POST /api/fixtures/outcome` | Supply a scripted outcome | Fixture | [source](../../examples/neutral-store/host/fixture-mode.ts) |
| `POST /api/fixtures/resolve` | Resolve a scripted action | Fixture | [source](../../examples/neutral-store/host/fixture-mode.ts) |
| `GET /api/fixtures/state/{id}` | Open a test state | Fixture | [source](../../examples/neutral-store/host/fixture-mode.ts) |
| `GET /api/fixtures/scenario/{id}` | Open a complete test scenario | Fixture | [source](../../examples/neutral-store/host/fixture-mode.ts) |
| `GET /api/fixtures/observer` | Read fixture evidence for a test subject | Fixture | [source](../../examples/neutral-store/host/fixture-mode.ts) · [address declaration](../../examples/neutral-store/host/fixture-states.ts) |
| `GET /<page>` | Serve pages from the adopter-owned client on configured non-API paths | Build `owned/client/` and set `host.client.outputDirectory` in `owned/storefront-proof.json`. Set `host.client.paths` to `"all"` or to a list of path prefixes. Other page paths use the managed client. | [dispatch and method guard](../../examples/neutral-store/host/server.ts) · [client declaration](../../examples/neutral-store/client-unit.mjs) · [build selection](../../examples/neutral-store/host/client-builds.ts) · [extraction test](../../examples/neutral-store/test/extract.test.ts) |
| `HEAD /<page>` | Serve pages from the adopter-owned client on configured non-API paths | Build `owned/client/` and set `host.client.outputDirectory` in `owned/storefront-proof.json`. Set `host.client.paths` to `"all"` or to a list of path prefixes. Other page paths use the managed client. | [dispatch and method guard](../../examples/neutral-store/host/server.ts) · [client declaration](../../examples/neutral-store/client-unit.mjs) · [build selection](../../examples/neutral-store/host/client-builds.ts) · [extraction test](../../examples/neutral-store/test/extract.test.ts) |
| `GET /_owned-client/<asset>` | Serve assets from the adopter-owned client build | The selected owned build serves this asset prefix when `host.client` is configured, independently of its page paths. | [dispatch and method guard](../../examples/neutral-store/host/server.ts) · [client declaration](../../examples/neutral-store/client-unit.mjs) · [build selection](../../examples/neutral-store/host/client-builds.ts) · [extraction test](../../examples/neutral-store/test/extract.test.ts) |
| `HEAD /_owned-client/<asset>` | Serve assets from the adopter-owned client build | The selected owned build serves this asset prefix when `host.client` is configured, independently of its page paths. | [dispatch and method guard](../../examples/neutral-store/host/server.ts) · [client declaration](../../examples/neutral-store/client-unit.mjs) · [build selection](../../examples/neutral-store/host/client-builds.ts) · [extraction test](../../examples/neutral-store/test/extract.test.ts) |

Examples with their own listeners include `POST /drafts` in [own-stack](../../examples/own-stack/app.mjs) ([witness](../../examples/own-stack/verify.test.mjs)) and temporary `GET /{id}/start`, `GET /{id}/return` and `GET /{id}/done` in the [payment qualification tool](../../examples/neutral-store/host/provider-qualification.ts). These listeners belong to the examples.

## Standalone source entrypoints

These paths identify source entrypoints. The default OCI does not mount them. Read the handler for its allowed methods, job gates and authorization. Cron schedule selection belongs to the host.

| Source path | Methods | Purpose | Handler and adjacent witness |
| --- | --- | --- | --- |
| `/api/auth-send-email` | POST | Consume a signed Supabase Auth email hook | [source](../../api/auth-send-email.ts) · [test](../../api/auth-send-email.test.ts) |
| `/api/bff-router` | Host-defined | Rewrite the request for catch-all dispatch | [source](../../api/bff-router.ts) · [test](../../api/bff-router.test.ts) |
| `/api/bff/[...path]` | Host-defined | Dispatch BFF paths against the public route table, which is empty | [source](../../api/bff/[...path].ts) · [test](../../api/bff/[...path].test.ts) |
| `/api/cron/abandoned-cart-reminder` | GET, POST | Process abandoned cart reminders | [source](../../api/cron/abandoned-cart-reminder.ts) · [test](../../api/cron/abandoned-cart-reminder.test.ts) |
| `/api/cron/accounting-invoice-corrections` | GET, POST | Process invoice corrections | [source](../../api/cron/accounting-invoice-corrections.ts) · [test](../../api/cron/accounting-invoice-corrections.test.ts) |
| `/api/cron/accounting-invoice-delivery` | GET, POST | Process delivery of issued invoices | [source](../../api/cron/accounting-invoice-delivery.ts) · [test](../../api/cron/accounting-invoice-delivery.test.ts) |
| `/api/cron/accounting-invoices` | GET, POST | Process invoice issuance | [source](../../api/cron/accounting-invoices.ts) · [test](../../api/cron/accounting-invoices.test.ts) |
| `/api/cron/accounting-ksef-status` | GET | Read invoice processing status from KSeF | [source](../../api/cron/accounting-ksef-status.ts) · [test](../../api/cron/accounting-ksef-status.test.ts) |
| `/api/cron/carrier-tracking-sweep` | GET, POST | Poll undelivered parcels via CarrierTrackingPort. Requires host registration, cron bearer authorization and `CARRIER_TRACKING_SWEEP_ENABLED` before sweep work. | [source](../../api/cron/carrier-tracking-sweep.ts) · [test](../../api/cron/carrier-tracking-sweep.test.ts) |
| `/api/cron/channel-order-pull` | GET, POST | Pull orders from a sales channel | [source](../../api/cron/channel-order-pull.ts) · [test](../../api/cron/channel-order-pull.test.ts) |
| `/api/cron/checkout-recovery-dispatch` | GET, POST | Dispatch checkout recovery communications | [source](../../api/cron/checkout-recovery-dispatch.ts) · [test](../../api/cron/checkout-recovery-dispatch.test.ts) |
| `/api/cron/commerce-payment-event-sweep` | GET, POST | Clean up stale payment events | [source](../../api/cron/commerce-payment-event-sweep.ts) · [test](../../api/cron/commerce-payment-event-sweep.test.ts) |
| `/api/cron/commerce-reservation-auto-expiry` | GET, POST | Automatically expire eligible reservations and retry holds | [source](../../api/cron/commerce-reservation-auto-expiry.ts) · [test](../../api/cron/commerce-reservation-auto-expiry.test.ts) |
| `/api/cron/commerce-reservation-sweep` | POST | Expire stale stock reservations in batches | [source](../../api/cron/commerce-reservation-sweep.ts) · [test](../../api/cron/commerce-reservation-sweep.test.ts) |
| `/api/cron/communication-sync-dispatch` | GET, POST | Dispatch queued communication updates | [source](../../api/cron/communication-sync-dispatch.ts) · [test](../../api/cron/communication-sync-dispatch.test.ts) |
| `/api/cron/communication-sync-reconcile` | GET, POST | Reconcile communication synchronization state | [source](../../api/cron/communication-sync-reconcile.ts) · [test](../../api/cron/communication-sync-reconcile.test.ts) |
| `/api/cron/customer-diagnostic-prune` | GET, POST | Prune expired customer diagnostics | [source](../../api/cron/customer-diagnostic-prune.ts) · [test](../../api/cron/customer-diagnostic-prune.test.ts) |
| `/api/cron/email-health-watchdog` | GET, POST | Check email delivery system health | [source](../../api/cron/email-health-watchdog.ts) · [test](../../api/cron/email-health-watchdog.test.ts) |
| `/api/cron/outbox-prune` | GET, POST | Prune old outbox records | [source](../../api/cron/outbox-prune.ts) · [test](../../api/cron/outbox-prune.test.ts) |
| `/api/cron/payment-provider-reconciliation` | GET, POST | Reconcile unresolved provider payment outcomes | [source](../../api/cron/payment-provider-reconciliation.ts) · [test](../../api/cron/payment-provider-reconciliation.test.ts) |
| `/api/cron/promotion-claim-sweep` | GET, POST | Expire stale promotion claims | [source](../../api/cron/promotion-claim-sweep.ts) |
| `/api/cron/reorder-reminder` | GET, POST | Process reorder reminders | [source](../../api/cron/reorder-reminder.ts) · [test](../../api/cron/reorder-reminder.test.ts) |
| `/api/cron/review-request` | GET, POST | Queue requests for order reviews | [source](../../api/cron/review-request.ts) · [test](../../api/cron/review-request.test.ts) |
| `/api/cron/subscription-auto-resume` | GET, POST | Resume eligible subscriptions after a scheduled pause | [source](../../api/cron/subscription-auto-resume.ts) · [test](../../api/cron/subscription-auto-resume.test.ts) |
| `/api/cron/subscription-sweep` | GET, POST | Close stale provisional subscriptions and release associated resources. Requires host registration, cron bearer authorization and `COMMERCE_SUBSCRIPTION_SWEEP_ENABLED` before sweep work. | [source](../../api/cron/subscription-sweep.ts) · [test](../../api/cron/subscription-sweep.test.ts) |
| `/api/csp-report` | POST | Receive content security policy violation reports | [source](../../api/csp-report.ts) · [test](../../api/csp-report.test.ts) |
| `/api/ops/cron-audit` | GET | Read cron execution history | [source](../../api/ops/cron-audit.ts) |
| `/api/ops/platform-watchdog` | GET, POST | Evaluate platform alerts and optionally record or notify | [source](../../api/ops/platform-watchdog.ts) · [test](../../api/ops/platform-watchdog.test.ts) |
| `/api/robots` | Host-defined | Provide robots.txt content when the application binds the handler | [source](../../api/robots.ts) |
| `/api/unsubscribe` | GET, POST | Apply a communication unsubscribe link | [source](../../api/unsubscribe.ts) · [test](../../api/unsubscribe.test.ts) |

### Provider-specific source entrypoints

These source entrypoints require explicit host binding. Find the exact request path in the linked source directory.

| Purpose | Methods | Source inventory |
| --- | --- | --- |
| Refresh carrier shipment tracking | GET, POST | [Source directory](../../api/cron/) |
| Send fulfillment work to an external provider | GET, POST | [Source directory](../../api/cron/) |
| Sync products with a fulfillment provider | GET, POST | [Source directory](../../api/cron/) |
| Reconcile fulfillment with its provider | GET, POST | [Source directory](../../api/cron/) |
| Sync stock levels with a fulfillment provider | GET, POST | [Source directory](../../api/cron/) |
| Reconcile email delivery state with its transport | GET, POST | [Source directory](../../api/cron/) |
| Receive delivery events from an email transport | POST witnessed for delivery · OPTIONS early response at entrypoint · OPTIONS early response in handler | [Source directory](../../api/) |

<!-- Provider entrypoint path and method inventory: sha256-e3c6d64d6444b15194ac5ed414c15b7ecc9cf412643926eaa33c165ebbc7f953 -->

<!-- http-endpoints:end -->

## Maintain the catalogue

Descriptions and conditions live in the
[documentation generator](../../scripts/documentation-endpoint-catalogue.ts).
The generator reads declarations from source without starting a host or loading
a handler. Its checks fail on an undocumented route, a removed source entry or
a stale generated section. Regenerate and check through
`npm run oss:published-tree -- --policy --docs-update`.
