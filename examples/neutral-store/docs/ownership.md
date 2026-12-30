# Application ownership

Status: maintainer implementation notes. Reader guidance: [OpenLup guide](https://github.com/openlup/openlup/blob/main/packages/core/docs/guide/concepts/starter-ownership.md). Sections marked "Evidence" are frozen historical records.

`ownership.json` is the machine-readable split. Its `owned` and `managed`
arrays contain exact application-relative paths. `sourceMappings` maps application
`AGENTS.md` to archive `AGENTS.template.md` and application `README.md` to archive
`README.template.md`; extraction materializes both destination files.
`generated` names local output (a trailing slash denotes a directory), and
`demoData` identifies fictional seed/media files already classified as owned.
`sourceOnly` lists archive tooling and source-release witnesses, never copied
into an application.
No glob, parent checkout discovery or implicit workspace inheritance is needed.
`providerSeams` records which provider factories in `owned/` the managed host
calls and which it refuses. Each called factory names the `host` file that calls
it. `openlup recipe plan`, `add` and `doctor` read it.
`test/provider-slot.test.ts` compares it with the host, so change both together.
`demoDataNote`, `pageCopyRequiredFor` and `pageCopyRule` preserve the customer
environment boundary and direct whole-page and route changes to the owned client.

`ownedClient` reserves `owned/client/` for the store. Extraction leaves it for
the store to create. The managed `templates/owned-client/` files supply
`./lifecycle scaffold client`. The copy and its proof declaration belong to the
store. Scaffold activates an absent or byte-pristine declaration, and prints a
manual merge for edited bytes. Retain any reported `owned/.scaffold-<id>/`
recovery directory until `npm run proof:fixture` passes. Starter snapshots
exclude `owned/client/`, and upgrade planning refuses
a managed path that overlaps it. An owned client keeps working across upgrades
while it uses the modules and operations listed in
`node_modules/@openlup/core/docs/guide/how-to/build/own-the-client.md`.
Changes to a listed type or the shared transport appear in the upgrade notes.
The scaffolded blocks run on the starter checkout flow; [Use the checkout flow](checkout-flow.md)
explains how to move an owned view onto it.

The extractor materializes both templates; its `sourceOnly` exclusions keep
them out of the application's copied source inventory. `./lifecycle ownership`
reads the inventory, while verify/upgrade delegate to the installed CLI.

During candidate work, the three `.tgz` files and `artifacts/identity.json` are
ignored local inputs; the generated candidate lockfile is also ignored and used
for reproducible local `npm ci`, not presented as final release pins. Released
extraction replaces candidate `file:` pins with one exact public npm set, removes
the lockfile ignore and commits the supplied registry `package-lock.json` with
`.starter-origin.json`. Both remain generated, outside owned/managed upgrade
snapshots; do not move the lockfile to managed. `./lifecycle upgrade --to <version>`
updates managed files and the `@openlup/*` pins in `package.json` without changing
`package-lock.json` or installing packages. Run `./lifecycle upgrade --survival`
(or `npm install`) to refresh `package-lock.json` and install the updated set;
`npm ci` applies when `package.json` and `package-lock.json` already match, such as
on a fresh extraction.
The source archive, npm publication and an application deployment are different
delivery boundaries; this starter authorizes none of them implicitly.

The extracted repository retains the inventory, but not its `sourceOnly` files.
Its `npm test` runs application tests only. Source-release `npm test` additionally
runs extraction and refusal coverage, including the materialized test command.

`owned/demo-seed.ts` is both owned and demo data. It builds the four catalogue
and price row sets from `StoreConfig`. `installation/install.ts` is managed and
reachable only from lifecycle installation, never the HTTP host; it requires the
install login/current role and a database-level demonstration marker. The
bootstrap runs the complete packaged history in a one-shot container. Only that
container receives the installer socket. The application and installer receive
the runtime credential through a read-only file bind. The ownership manifest
records the generated adopter-owned `.context/compose-project` file. The missing installed API refuses
`starter_installation_binding_required`, and an existing unmarked database is
never adopted or marked. A customer environment must use its
own data onboarding, never this seed or demonstration marker. The installer uses
the native stock writer and installs editor settings, synthetic subject facts,
opaque variant documents and identifiers. Clients, editable templates, renewal
terms and method states are purchase truth, not demo seed inputs.

The optional public origin and insecure-HTTP opt-in are owned configuration and
upgrade inputs. Origin policy, session handling and native composition stay
managed. The private captured mailbox and process sessions are generated local
runtime state, not owned configuration or installed package sources.
The demonstration container's quote-acceptance keyring is also private generated
state under `.context/`, admitted only by the existing database demonstration
marker. The same container reuses it on restart; container recreation discards
it. Customer environments provision their own keyring outside served assets.

The optional `supportEmail` is owned configuration. Managed support rendering
uses text nodes only. Partner/review host composition is managed and reuses the
same request admission and native operator authority as other operator reads.

`owned/catalogue.ts` owns the catalogue pack declarations, draft fixtures and
authoring type registry. Managed
`host/operator-composition.ts` composes support and catalogue native ports. Native
human membership precedes each operator action; the owner alone provisions and
deactivates the separate support roster as documented in the README. No runtime
roster writer or installer roster seed exists. Drafts and bundle activation do
not replace the owned storefront offer configuration. The managed real-database
browser recipe is `browser/native-operator.proof.ts`.

`owned/acquisition-addresses.ts` is owned demonstration data beside the catalogue
seed. It contains fictional opaque registry tuples and localized choice labels.
The acquisition foundation migration header, lines 16-17, permits an adopter to load its own
replaceable registry through the database owner connection; the managed installer
uses that contract only after its existing install-identity and demonstration
marker admission. Its insert names every column and verifies provenance/active
state after a keyed conflict. The runtime host only reads the owned list, maps a
choice ID and submits through the native port; it never loads the registry.
The earlier acquisition-only slice left support and catalogue composition unbound;
`host/operator-composition.ts` now supplies those separate bindings.

`host/purchase-composition.ts` composes public native drafts, stock, holds,
compensation, sandbox settlement, renewal attachment and destinations. Its typed
contact-client dependency is injected at this root, never reimplemented as
application INSERTs. Checkout does not import the install-only seed.
`host/checkout-recovery.ts` composes the separate private recovery mailbox;
the host owns and closes the native token transaction lane.
The host names its single role-free lane after its capability, checkout recovery tokens, owns it and closes it.
`shared/checkout-credentials.ts` owns the purchase reload convenience, its
completion entry capture and the account handoff, and visible-response redaction;
`client/purchase.ts` delegates to it. `shared/checkout-continuation.ts` owns the
checkout record that keeps one key per purchase. It takes the transport and
storage from its caller. `shared/storefront-bindings.ts` still exports that
binding alongside the starter’s document credentials and payment-page reads.
`shared/checkout-flow.ts` is the one checkout and payment-status flow: the
managed checkout and completion pages and the scaffolded owned client render its snapshot.
`shared/checkout-browser.ts` is its browser adapter for both; `client/checkout-wiring.ts` and the owned
client's bindings module pass it the bound action transport and nothing else. None is an account authority. No demo customer seed or mandatory purchase sign-in exists.

`playwright.database.config.ts` is the managed real-database UI recipe. Its
ignored `.context/database-ui-hosts.json` contains one non-secret loopback UI
origin per installed configuration, never database URLs or capabilities. The proof operator starts those
hosts with installed runtime connections. Browser tracing is disabled because
request bodies carry private capabilities. The required purchase spec remains
byte-identical. Focused regressions live in `test/checkout-recovery.test.ts`.

Editor values and localization are owned in `owned/subscription-editing.ts` and
`owned/editor-copy.ts`. Editor pages/models and the host's session admission,
catalogue verification, package ports and frozen-order parcel-note callback are
managed. `playwright.editors.config.ts` selects synthetic component witnesses;
the database configuration selects the separate real-purchase editor/API journeys.
Each database host entry also names its proof-owned `composeProject` for these
journeys. No database connection or private mailbox token belongs in that JSON.

Four editor witness files in `test/` are source-only: the compiler contract,
package-backed models, host routes and parcel-note callback witnesses. They use
the source release's built package contracts/compiler. The raw extracted app's
dependency-free test phase excludes them; the materialized app retains the
browser recipes and its ordinary tests. This classification does not replace
the source-release witnesses or claim a native database result.

An admitted new checkout issues a 256-bit recovery token through the native
PostgreSQL port. The token registry stores only its SHA-256 hash. Checkout creation, reminder
waves and signed-in recovery issue links whose continuation authority ends 24 hours after order
creation; these issuers preserve earlier links. Links in checkout-expiry notices instead
expire 30 days after order creation and retain the terminal source order.
Eligible expiry can start a replacement through the single Pay action; the
source order itself cannot be paid. An operator-issued checkout link revokes all earlier links
for that order; its continuation authority ends at the earlier of issuance plus
24 hours or order creation plus 30 days. Payment prevents further payment through any link;
other links remain subject to their own expiry and the operator revocation rule.
Payment-case links rotate separately, leaving one live link per case.
The creating response returns the token. The host also sends a checkout
link to private capture or the single approved test recipient. Authentication
challenges stay separate. Later notices can carry their own tokens in the
checkout outbox.
The completion page reads the URL token once and replaces history synchronously
before configuration fetch or rendering. Request bodies carry the token; memory
and session storage preserve reload convenience but grant no authority. An unchanged repeated submit for the same unpaid order returns a further token; when a limited or paid repeat omits it, the tab keeps its existing token for that order. A different order never inherits that token. A new token replaces the token stored in this tab; this storage update does not revoke other links. Operator issuance revokes them through the native issuer.
Live pending-order links support sandbox continuation payment of the original
order, including retry after a decline. Dedicated token pay and exact cookie-authorized
inline retry are also bound for the explicit synthetic sandbox choices. Real-provider
method switching and instrument setup remain unavailable.
Expired-policy inspection can offer recreation of a fresh order until 30 days
after the source order was created, including system-abandoned initial checkouts.
Frozen re-quoting, unchanged supported content, stock admission and proven prior
payment non-settlement remain required. Manual cancellation, paid orders and
revoked or unavailable links cannot start payment. Paid presentation has priority
over any stored attempt. Fresh recreation uses its transition and replay receipt. Dedicated token or
exact-cookie retry can then act on its same pending replacement; the ordinary
sandbox action cannot start an attempt on that replacement. Indexed hash lookup makes no constant-time claim.
Owning sessions retain order ownership checks. An email alone mints no link for
an existing order. Recovery grants no account or subscription-command access.

Purchase and sign-in share `purchase.inputLimits.email`, capped at 160 characters
by configuration validation. Both demonstrations use 160. Longer purchase e-mails
receive `starter_email_invalid` before contact resolution. Checkout and subscription
address changes share the configured phone and postal-code limits; configuration
cannot exceed the native destination bounds. Browser fields use those same limits.

Evidence (historical record, 2026-11-13):
The extracted repository retains the inventory, but not its `sourceOnly` files.
Its `npm test` runs application tests only. Source-release `npm test` additionally
runs extraction and refusal coverage, including the materialized test command.

`owned/catalogue.ts` owns the catalogue pack declarations, draft fixtures and
authoring type registry. Managed
`host/operator-composition.ts` composes support and catalogue native ports. Native
human membership precedes each operator action; the owner alone provisions and
deactivates the separate support roster as documented in the README. No runtime
roster writer or installer roster seed exists. Drafts and bundle activation do
not replace the owned storefront offer configuration. The managed real-database
browser recipe is `browser/native-operator.proof.ts`.

Acquisition ownership below was established before support and catalogue
composition; its final scope statement describes that earlier contribution only.

`owned/acquisition-addresses.ts` is owned demonstration data beside the catalogue
seed. It contains fictional opaque registry tuples and localized choice labels.
The acquisition foundation migration header, lines 16-17, permits an adopter to load its own
replaceable registry through the database owner connection; the managed installer
uses that contract only after its existing install-identity and demonstration
marker admission. Its insert names every column and verifies provenance/active
state after a keyed conflict. The runtime host only reads the owned list, maps a
choice ID and submits through the native port; it never loads the registry.
Support customer reads and catalogue administration remain unbound. Their
composition is outside this acquisition change.

`playwright.database.config.ts` is the managed real-database UI recipe. Its
ignored `.context/database-ui-hosts.json` contains one non-secret loopback UI
origin per installed configuration, never database URLs or capabilities. The proof operator starts those
hosts with installed runtime connections. Browser tracing is disabled because
request bodies carry private capabilities. The required purchase spec remains
byte-identical. Focused regressions live in `test/checkout-recovery.test.ts`.

Editor values and localization are owned in `owned/subscription-editing.ts` and
`owned/editor-copy.ts`. Editor pages/models and the host's session admission,
catalogue verification, package ports and frozen-order parcel-note callback are
managed. `playwright.editors.config.ts` selects synthetic component witnesses;
the database configuration selects the separate real-purchase editor/API journeys.
Each database host entry also names its proof-owned `composeProject` for these
journeys. No database connection or private mailbox token belongs in that JSON.

Four editor witness files in `test/` are source-only: the compiler contract,
package-backed models, host routes and parcel-note callback witnesses. They use
the source release's built package contracts/compiler. The raw extracted app's
dependency-free test phase excludes them; the materialized app retains the
browser recipes and its ordinary tests. This classification does not replace
the source-release witnesses or claim a native database result.

## Paid-order message ownership

Shipping fee and free-delivery threshold are owned offer values. The managed
quote binding passes them to the installed shipping policy; it owns no threshold
calculation. The purchase binding retains the accepted shipping agreement for
renewals. There is no separate `renewalShippingMinor` setting: current configuration
cannot override retained terms or a frozen cycle's shipping amount.

`browser/renewal.proof.ts` is a managed, fixture-backed local recipe. Its source
PostgreSQL runner supplies the private mailbox and expected account/order values;
the customer uses only sign-in and account read controls. Fixture files and
Playwright configurations under `.context/` are generated private state.

Evidence (historical record, 2026-11-13):
`browser/renewal.proof.ts` is a managed, fixture-backed local recipe. Its source
PostgreSQL runner supplies the private mailbox and expected account/order values;
the customer uses only sign-in and account read controls. Fixture files and
Playwright configurations under `.context/` are generated private state.

## Subscription care ownership

`owned/renewal.config.ts` owns neutral timing, cancellation taxonomy,
notice windows, operator caps and retry offsets.
General portal and care-message copy remains in `owned/copy.ts`. The managed
portal, command binder and scheduled care entry compose installed native owners.
The care worker enables `reconcileChanges` on the native subscription dispatcher.
It is the sole consumer of stock-wait notices in this starter. Do not mount
another stock handler. It confirms activation, address and package edits,
skips, date changes, pauses, resumes, cancellation and reactivation. Both
customer and operator edits use the same event. The accepted parcel decision
determines whether the current shipment changed. A pause ending is a forecast.
Only a committed resume changes the subscription state. Neither proves payment.

### Check a parcel and its renewal

After tracking intake or reconciliation, scope `operator.exceptionsList` to
the order. A delivery entry points to the current failed or cancelled parcel
or an outstanding replacement. Open the order to inspect the chain. For a
cancelled or refunded order the queue stops requesting shipment follow-up.
A parcel cancellation alone does not cancel the agreement. Dispatch and
exception mail report an unavailable estimate because this starter has no
carrier forecast. Delivery mail uses the recorded arrival in the market zone.

The care worker enables `reconcileDeliverySchedule` alongside `reconcileChanges`.
It rechecks the committed next cycle after every current parcel has arrived.
Check subscription mail history for the change receipt. If it is absent,
compare the date observed at case opening with the aligned date. A missing
baseline, unchanged date, outstanding review or superseded schedule cannot
produce a new forecast. Check the subscription and
`subscription-delivery-rescheduled` mail controls before retrying. Never
confirm a replacement to clear a queue entry before actual arrival.

The worker also enables `reportDeclinedRenewals`. By default a declined renewal
with tax on top gets one notice and stays manual. An enrolled US test
renewal can instead enter verification. The notice never authorizes payment. A
decline older than 72 hours stays silent. `declinedRenewalAdvice` in
`shared/renewal-config.ts` holds the advice for the notice and the account.
Switch the mail off with the `subscription-renewal-declined` control.

To change reminder timing, run
`npm run settings -- list --goal 'at-risk notices' --json` and
`npm run settings -- show renewal.subscriptionCare.notices --json`.
Edit that group in `owned/renewal.config.ts`. The two method causes
(missing and unsuitable for unattended payment) each have a separate
`atRiskMaxDaysPerCause` cap. Accepted and disabled days count in UTC.
When a test email was accepted but its native receipt write failed, the
worker restores that receipt before checking the cap, even if renewal
moved to another day. It never resends to restore a receipt. A refused or
unknown email consumes no day. Unavailable evidence or more than 100
unresolved keys for one subscription and cause stops that warning for
reconciliation. The scan selects the earliest `batchLimit` renewal times
before checking caps and open cases. A full batch can delay later warnings.

Operator escalation uses active `commerce_payment_critical` recipients,
`operatorMaxAttempts` and `operatorHorizonSeconds`. To customize change
subjects and labels, supply the optional `changes` group for each locale
in `owned/renewal-copy.ts`. See `RenewalNoticeText` in
`shared/renewal-config.ts` for the required labels in that group.

Preview with synthetic purchases in an isolated store. Leave the mode at
`capture`, change one address after handover and run `./lifecycle care`
twice with the selected configuration and runtime database. This runs
auto-resume and winback as well. Check the next-parcel wording and a single
accepted native receipt. Private files under `.context/captured-messages`
include rendered content and run summaries. A file alone proves no send.
Match `messageKey` to `transactional_delivery_receipts.idempotency_key`.
Customer changes use `subscription-notice:event:<event-id>`, operator alerts
use `subscription-notice:dunning:<notification-id>`, and stock messages
preserve `subscription_stock_wait:<case-id>:started` or `:resumed`.
Look for `subscription.notice.suppressed` when a change or reminder becomes stale.
The worker checks the recipient and delivery controls again after rendering.
A package resize during enrollment rendering defers the confirmation until
the next run. An eligible contact edit during rendering can also defer a
staged confirmation. For an upcoming charge reminder, a changed recipient
permanently stops that reminder instead. Address and package confirmations describe the accepted
change even if the schedule moves.

The confirmation of a new subscription names the next charge, its delivery cost,
its planned date and, for a starter pack, the amount from the third delivery. The
numbers come from the platform's estimate, which also serves the account page and
the reminder. The confirmation waits until the renewal terms exist. The result of
`./lifecycle care` counts the waiting ones in `messages.waitingForTerms`, with the
time of the oldest. If that number does not fall, complete the start with
`./lifecycle repair-activation <order>`. A paused subscription, a charge that is
already due and terms that the estimate cannot read get a confirmation without
numbers. It sends the buyer to the account.

In test mode a send can be refused before the provider gets it, for example
because the recipient is not approved. The text of a confirmation is then
corrected before the next try, in the language of the first one. After the quick tries, six by default, the store
tries such a notice once a day until it is 30 days old or no longer true. A
failure before the send, for example because the store cannot read a stored
message, uses no try, so the store repeats it in each run. When the provider may have received a message, its
text stays as it was. In capture mode the stored text is the delivery and never
changes.

With `reconcileChanges`, the host can detect a stale private capture or
a changed mailbox after a recorded attempt during binding. The worker
records `notice_capture_obsolete` and counts a failure for reconciliation.
If the worker detects a recipient mismatch on a projected reminder after
binding, it records `renewal_capture_obsolete`. A first rendering with no
attempt counts as skipped in that case.

A crash can leave only the email receipt. Before a suppression or policy
refusal, the worker uses `hasPriorAttempt` when the native receipt is missing
and the stop alone does not establish a failure. An accepted, refused or
uncertain email attempt makes that stop a failure for reconciliation.
A deferred email has no attempt. If the evidence is unavailable, the worker
leaves the notice pending and retries the read on a later run.
For operator alerts, a stop after an attempt marks the notification
`failed` with `notice_reconciliation_required_manual_review`. An unavailable
read leaves it `sending` until lease expiry. The usual attempt and time
limits still apply. Check the original artifact and both receipts before
intervening.
Keep receipts and private artifacts across retries and configuration changes.
The account's owned read includes native winback status/refusal and receipt
reference; it provides no consent writer. The native default retention gate ON
is retained without seeding settings. Generic edit commands remain unmounted.

The scheduled care job opts into `requireUpcomingCharge`. A reminder uses
the selected agreement's current items, cadence, shipping policy and discount.
The same pricing owner computes the upcoming amount before and after the
introductory discount. Previewing a change of package does not apply it.
Times use the market timezone, including the account edit cutoff.
With variable tax the next price is a pre-tax estimate. The first reminder
omits the checkout total because it may cover other agreements or one-time
items. Later reminders compare the latest paid renewal in the same currency,
including orders in fulfillment or already fulfilled.

Use the optional `upcoming` labels on the locale in `owned/renewal-copy.ts`
to change the shipping, cutoff, prior payment, cadence and price explanations.
Follow the account link and sign in to check the available actions. A
superseded date, blocked delivery, stock wait or an already opened renewal
stops that reminder. A new date needs its own eligible reminder. Inspect
the suppression event and the current agreement before changing policy.

Before capture, the starter locks the agreement and checks that it is still
active with the same future renewal time. If delivery stops after capture,
a retry requires an identical message. After binding, the worker checks the
exact renewal time, charge, items and recipient again before dispatch.
If the saved message or those facts differ, the worker permanently stops
dispatch for that reminder, even if the original terms return. A mismatch
detected after binding records `renewal_capture_obsolete`. A host using
`requireUpcomingCharge` alone also records that reason for an obsolete
capture detected during binding. Other reminders, including a new eligible
date for this agreement, can proceed.
The suppression key survives outbox compaction. Its reason may be removed.
A failed receipt remains available for reconciliation. A missing receipt
does not establish whether an earlier attempt reached the recipient.
Accepted messages are never sent again.

A caller that leaves `requireUpcomingCharge` unset or false retains the
original message format and reuses an existing capture on retry.

`./lifecycle browser` is the managed local PostgreSQL recipe for the
database browser configuration. Its private fixture connections and host state
live under `.context/care-browser`, never in the archive. It owns and removes
only its newly created containers and child processes. The installed package
migration runner owns the database schema; no starter migration or grant is added.

Evidence (historical record, 2026-11-13):
`./lifecycle browser` is the managed local PostgreSQL recipe for the
database browser configuration. Its private fixture connections and host state
live under `.context/care-browser`, never in the archive. It owns and removes
only its newly created containers and child processes. The installed package
migration runner owns the database schema; no starter migration or grant is added.

### Operator subscription changes

Sign in as an admin and open **Customers & Subscriptions**. Select the
subscription by ID, enter the reason for the customer record and confirm
cancellation separately. Pause is indefinite in the drawer. Resume requires
a usable saved payment method. A date change uses UTC, respects the edit
window and cannot advance the current or delivery-protected date.
Cancellation stops future renewals and does not refund paid orders.

Update custom clients with the host. Read `operator.customerDetail` and send
the selected `subscriptionId`, its opaque `revision` and a nonblank `reason`
with `operator.subscriptionPause`, `operator.subscriptionResume`,
`operator.subscriptionCancel` or `operator.subscriptionNextDate`.
Cancellation requires `confirmed: true`. A date change requires an ISO
`nextCycleAt` with an offset. Optional `pauseDays` must match the configured
day preset. Older requests without the revision fail with `starter_input_invalid`.

- After a lost reply, retry the same body and `Idempotency-Key` as the same
  admin. While you stay in **Customers & Subscriptions**, reopen the original
  customer's drawer to retry, even if you inspected another customer.
  The command owner records the operator separately from the buyer.
  A replay reports the original result. A same-day no-op reports `updated: false`.
- On `starter_subscription_stale`, reread the subscription, review the
  change again and use a new key. For a payment block, check the current
  attempt and the saved method before deciding how to proceed.

From the OpenLup source root, recheck with
`npm --prefix . run test:hosted -- tests/postgres/omsControlPlaneNative.test.ts`.
This uses a disposable PostgreSQL database and captured notices. The fixture
preview checks the drawer and retry request only.

## Account, checkout and parcel controls

`owned/acquisition-policy.ts` owns account validation, fictional phone and checkout
link timing values; the installed `checkoutRecoveryReminders` schedule in
`owned/store.config.ts` owns reminder hours and stages. English and Polish copy stays in `owned/copy.ts`. The managed account
and operator pages bind native capabilities through `host/e4-composition.ts` and
`host/native-composition.ts`. The host derives identity and command keys from the
accepted session/request. Profile update and event append retain their separate
native commits; correction requests retain their append-only repeated-key behavior.
The account reads only owned event metadata, never private event payloads.

### Change one upcoming delivery

In an installed starter, sign in and open `/account?sub=<subscriptionId>`.
Check the date, estimated cost and cutoff on the chosen card. Skip one
delivery, refresh and check that only its date moved by one cadence. Cancellation
stops future renewals and requires neither feedback nor a retention offer.

Editing a saved address changes the address book. Every subscription linked
to that entry uses its latest values for future unlocked deliveries. Select
a saved address on a card to link only that subscription. To change one
destination independently, enter a full address on the card. This also
collects the required state in US and tax-exclusive stores, where saved
entries lack that field. Existing orders and parcels retain their destinations.
Shipping and tax can change at renewal.

For a copied client, merge the changes from `templates/owned-client/unit/src/account.tsx`
into `owned/client/src/account.tsx`. Keep local edits. Use `careTarget(sub)`
from `@starter/shared/account-client` for schedule, direct cancellation and
address writes, and pass the selected address’s `updatedAt` as `savedUpdatedAt`.
Older clients can omit the revision and retain their previous behavior.
On `starter_subscription_stale`, reload the card and address book before
reviewing a fresh change. On a lost reply, retry the same input and key.
To roll back, restore the previous view and keep the host and receipts
available to resolve pending requests.

`host/paid-mail.ts` additionally owns a separate bounded checkout-recovery entry
using the native job lease, producer and scoped outbox authorization. It registers
checkout reminders, initial declines, expiry and confirmed order cancellation.
Paid receipts, post-purchase mail and subscription notices run separately. Captures are generated
private state, never tracked configuration or served assets.

### Checkout reminders

Run `./lifecycle checkout-recovery --configuration supplements --preview` offline
to see the owned schedule, activity window and first-send requirement. The preview
does not inspect orders, write a receipt or contact a provider. Edit
`checkoutRecoveryReminders` in `owned/store.config.ts` for new episodes.
Install the revision before dispatch. The worker checks for drift unless the
database owns settings. Existing episodes retain their pinned hours. Keep the
last payment wave inside the checkout lifetime in `owned/acquisition-policy.ts`.
The preview compares against this overall lifetime. Inventory can expire first.
The shipped one-time order reserves stock for 30 minutes. Its expiry sweep
precedes the 1-hour and 20-hour waves, so neither pending reminder reaches
that order. Do not extend a stock hold just to send a reminder.

`host/checkout-reminders.ts` and `host/paid-mail.ts` apply the following rules.

- A draft without a settlement intent cannot receive a payment reminder.
  Draft marketing stays disabled. Enabling it would require verified permission
  for the recipient and purpose, a current suppression check and a separate
  marketing sender. The configured draft hours alone have no sending effect.
- For an unpaid order, a requested buyer or operator link or an earlier link
  revocation takes precedence over automatic reminders for that order. A queued
  or recent decline notice also suppresses the competing reminder. The native
  authorizer checks active payment and recent activity again before dispatch.
- The first and last waves use the original order and the native episode limit.
  A configured first wave must have confirmed evidence in the same delivery
  profile. Capture cannot qualify a test send. Changing the test mailboxes
  changes the profile. A last-only schedule needs no predecessor.
- An expired keyed selection cannot be recreated from a link. A current link
  prompts a fresh review after confirmed non-settlement. An unresolved payment
  leaves the buyer with the account status check.

`mail-status` reports automated waves by stage and outcome. `paidAfterWave`
counts an order once under its latest confirmed wave if payment followed that
confirmation. This measures timing only. Capture and test acceptance provide
no evidence of an inbox delivery or a causal effect on purchases.
Before the starter separated test mailboxes, both modes used the
`starter_capture` profile. The report groups those historical receipts under
`captured`. Check the original transport receipt before attributing an older
send to a test mailbox.

Human admins require the documented owner-provisioned Commerce operator row for
parcel operations, plus the separate communications roster for operator links.
Neither the runtime host nor installer provisions those rows. Never delete a
Commerce operator row; withdraw by revoking membership. Native ports own provider,
stock, fingerprint and replay fences. No arrival attestation caller exists.
Fresh sandbox attempt dispatch can issue continuation; the embedded-browser
buyer control uses that exact cookie. Checkout creation never issues it.

## Background worker

The host starts one background worker when it has a database connection and the
`--worker` option. `./lifecycle up`, `npm start` and the production image pass
that option. The worker needs no other command or scheduler.

| Job | When it runs | What it does |
| --- | --- | --- |
| `renewal` | Every `renewal.cadenceSeconds`, 90 seconds by default | Writes order mail and renews due subscriptions. |
| `tax` | As often as `renewal`, in a store that adds sales tax to its prices | Posts pending tax sales and corrects the tax of refunds that the store sent. The `renewal` command does this work itself. |
| `invoices` | Every 15 seconds, when `documents.sandbox.enabled` is true and no external invoice provider is mounted | Discovers owed invoice duties and issues sandbox documents through the native invoice store. |
| `care` | Every five minutes | Resumes paused subscriptions, sends subscription notices and checks staffed exceptions. |
| `checkout-recovery` | Every five minutes | Sends checkout reminders and closes expired checkouts. |

A renewal charges a customer who is not present, so renewals are off until you
set `enabled: true` in `owned/renewal.config.ts`, or in `owned/store.config.ts` in
the skeleton layout. Until then `./lifecycle up` says that no subscription is
charged again. In the sandbox, `sandbox.initial` defaults to `'declined'` (with
`sandbox.retry: 'succeeded'`) so local rehearsals exercise decline and retry
recovery; set `sandbox.initial: 'succeeded'` alongside `enabled: true` when
testing passing initial sandbox renewals without a live payment provider.
Order mail and tax posting do not wait for this setting. After you set it, the
next start of the store charges due subscriptions without a further command.

`./lifecycle up` refuses to add a second demo to a database. An older database can
still have both. Each job then works only for its own store and leaves the
subscriptions, order mail and tax posting of the other demo to that demo's worker.
A host works for one demo, so run the jobs of the other one with
`--configuration <id>`, or start a host for it. Keep both
configurations in `owned/store.config.ts`. Without one, its orders count as those
of the running store.

In such a database the mail claim needs a pool of at least two connections, and
stops with `starter_mail_pool_too_small` otherwise. The starter's pools have more.

Some work is still shared in such a database:

- The checkout recovery, the host's timer or the panel of either store can close an
  unpaid order. The recovery, and the reminders before a renewal and before the end of
  a pause, are planned with the running store's schedule. Their own store sends them. Use the same
  mail mode, sender and test recipient in both stores, or a checkout reminder that the other one planned is discarded.
- Whichever store runs first makes the win-back plan, with the consent known then.
- Support cases and messages to your staff can come from either store.
- A job looks only at the first 500 rows that are due, its own included. When rows of
  the other store fill them, its own can wait. An automatic resume can also resume a
  subscription of the other store when a pause ends or changes, or its own one is locked by
  another action, during the pass. Only the warning about a renewal at risk looks further.
- The care job of either store marks the notices of the other one as done when that store
  already sent, refused or suppressed them. It sends nothing.
- The renewal job of either store releases expired stock reservations and closes stock
  waits that no longer apply. The other store takes such a renewal up again by itself.

A store that was restored from a backup can hold its jobs. Then `./lifecycle up`
says since when, every job answers `starter_jobs_held`, and `./lifecycle jobs`
shows what waits. Read “Release held recurring jobs” in
`node_modules/@openlup/core/docs/guide/how-to/operate/background-jobs.md` before
you release them. An authenticated `/api/cron/<instanceKey>` call answers `503`
with the same code. A checkout recovery that
the configuration switches off says that instead. The upkeep jobs `promotion-claim-sweep` and
`platform-watchdog` go on.

Each job repeats by itself, so a slow job delays no other job. The time counts
from start to start. A job that takes longer than its interval starts again when
it ends, and missed starts are not made up.

You can start more than one host for the same store. One worker holds a lock in
the database and works. The others stand by and take over when it stops. Each
worker occupies one connection for that lock. If the worker crashes, the host starts it again,
after one second at first and at most one minute later. A worker that waits for the lock runs no job,
so it reports a hold only after it takes the lock.

Give the host a direct database connection, or a pooler in session mode. The worker
and its jobs hold session locks, and a pooler in transaction mode breaks them.

A crash can interrupt a renewal. The worker continues it when the leases of the
interrupted run end, and makes no second charge. That takes about five minutes
with the supplied settings, and longer with a larger `renewal.leaseSeconds`:

- If the store saved the provider's reference for the payment, the worker reads
  the result at the provider. It finishes the renewal when the provider has a
  result, and asks again later when it has none.
- If the reference was not saved, the worker looks for the payment in the provider's
  list of the customer's payments and records the result. For ordinary retries the worker can
  use a complete list to establish absence. For an enrolled US test renewal,
  absence never authorizes collection. Check the original payment account and
  the decision in **Dunning & Failed Renewals**. Never repeat a marked attempt.

Until the renewal has a final result, the operator panel shows it under Exceptions as
**Renewal payment not confirmed**. The [exceptions guide](support-exceptions.md) says what to do
when it stays there.

To see that the worker runs, read the output of the host. For the supplied
container, use `docker logs` with the container's name, or
`docker compose --project-name "$(cat .context/compose-project)" logs application`.
The worker prints one line for a job when its result changes, and again after a
message that a pass still runs:

```text
background work: {"job":"renewal","state":"ended","code":"disabled"}
background work: {"job":"renewal","state":"ended","unconfirmed":2}
background work: {"job":"care","state":"ended"}
background work: {"job":"checkout-recovery","state":"failed","code":"starter_worker_job_failed"}
```

- `ended` says only that the pass ended. It does not mean that all mail was sent or
  every renewal was paid. The code is the command's own reason for doing less, for
  example `disabled`, `busy`, `lease_active` or `inactive_driver`.
- `failed` means that the pass stopped on an error or that the command reported a
  failure as a whole. The code is a diagnostic code of
  the starter, or `starter_worker_job_failed` for every other error.
- `unconfirmed` is the number of renewal payments without a final result, counted after
  the pass over the whole database. They are the cases under Exceptions. The line has no
  such field when there is none, and `"unknown"` when the count failed.

A worker that stands by prints no job line. A worker that cannot go on prints one
line without a job, with a code, and starts again. Two messages are in plain words:

- `stopped (exit code 1). It starts again in 1 seconds.` The worker ended. The host
  prints this line, also when the system killed the worker.
- `the job care still runs since …` One pass runs longer than 15 minutes, or longer
  than two of its intervals if that is more. Nothing stops it. If it does not end,
  start the store again.

`./lifecycle up` says after a start whether a worker runs for the configuration, and how
many renewal payments have no final result if there are any.
With `--json` it does not.

None of these lines holds the text of an error, an order or a customer. Some
jobs also write diagnostics of their own to the output, and those can name an order.
For example, a failed renewal pass can list the tax sales that are not posted. For the
full result or error of one pass, run its command by hand.

The care command leaves a private summary of each pass in
`.context/captured-messages`. The worker leaves none.
The worker uses the mail settings of its host. With `OPENLUP_EMAIL_MODE=test` there, it
sends mail to the approved test address without a further command. A wrong mail setting
does not make a run `failed`. The care command by hand names it as `emailIssue`.
The worker gives its jobs the origin that the host uses: the configured
`publicOrigin`, or else the loopback address and port of the host. A checkout
reminder keeps the origin that its checkout recorded.

To use your own scheduler, start the host without `--worker` and run
`./lifecycle renewal`, `./lifecycle care` and `./lifecycle checkout-recovery`.
The worker does not run `mail-reconcile`.

## Email delivery and preview

Run `node --test owned/email-transport.test.ts` from the application directory
for an offline preview with synthetic content and a scripted provider response.
Edit localized paid subjects and labels in `owned/renewal-copy.ts`.

| Message | Producer | Route |
| --- | --- | --- |
| Paid orders and renewal receipts | `host/paid-mail.ts` via `renewal` | Private capture by default or one test recipient |
| Customer and operator challenges and OTPs | `host/order-mail.ts` | Private identity mailbox or one test recipient |
| Purchase recovery links | `host/checkout-recovery.ts` | Private capture or one test recipient |
| Recovery waves, initial declines, checkout expiry and confirmed order cancellation | `host/paid-mail.ts` via `checkout-recovery` | Private capture or one test recipient |
| Subscription changes, reminders, method warnings, stock delays and operator escalation | `host/lifecycle-notices.ts` via `care` | Private capture by default or one test recipient |
| Dunning, operator-issued recovery links and recovery confirmations | `host/lifecycle-notices.ts` via `care` | Private capture by default or one test recipient |
| Winback | `host/lifecycle-notices.ts` via `care` | Private capture only |
| Parcels, returns, confirmed refunds and available documents | `host/post-purchase-mail.ts` via `renewal` | Private capture or one test recipient |

The post-purchase handlers check the sales channel's buyer communication owner.
A channel-owned notice settles with `skipped: channel_owns_buyer_comms`.
Keep the private mailbox and delivery receipts when switching modes. Redelivery
of an accepted or captured event does not send another copy.

The starter consumes shipment dispatch and delivery, return decisions and
`commerce.order.refund_processed`. The store queues that event itself, in the
transaction that records the refund, for the simulator and for a signed provider
event, also when you refund in the provider's dashboard. Each settled refund of
a part has one mail with its own amount. The refund that completes the order has
one with the total. A request that the provider has not confirmed has none.
Refunds from before an upgrade to this version have none either, and an order
that an operator had only marked as refunded gets none. A payment rail that your
own host composes has to queue its event itself. An internal hold,
manual refund mark or return approval cannot confirm a payment. For local
parcel simulations use the `commerce_order` aggregate and include `orderUuid`,
`shipmentUuid` and `trackingNumber`. A tracked delivery or exception needs a
matching tracking operation on that shipment. For a customer-visible exception,
set `customerNotification` to `shipment_exception`.

`operator.returnRecordReceipt` records a new physical receipt and queues
`commerce.return.received` in one transaction. Repeating the operation,
even with a new command key, leaves earlier receipts alone.

For documents, and for refunds that your own adapter records outside these
paths, connect these server functions from `host/post-purchase-mail.ts` in your
deployment's adapter. The starter has no automatic producer for documents.

- After recording a partial settlement, call `enqueuePartialRefund(db, returnRequestId)`.
  After the goods have arrived, the settled refund must be recorded for this
  return and equal its approved amount. **Refund** on the return records it. For
  any other refund, first
  [match it to the return](customization.md#match-a-refund-to-the-return-that-it-paid).
  Before the goods arrive nothing can be recorded. Then exactly one settled
  refund must have the same units and amount, and no other partial approval may
  match it. The return stays open. The function queues
  `commerce.order.refund_processed` for that return. When the store has already
  queued an event for a refund of this amount, or for the refund that completed
  the order, the function returns that one and the buyer gets no second mail.
  It does not recognize several refunds that one provider event confirmed
  together, and then queues its own. The worker checks the rule again before it sends.
- After confirming a captured document, call
  `enqueueAvailableDocument(db, config, orderId, documentRef)` with its document
  UUID. The account must have download access through the configured sandbox
  provider. The `accounting.document.available` notice omits the file and ticket.

Pass the same transaction client used to record the confirmed result. If
the source committed separately, keep a durable retry for that specific
readback. Both functions return the original outbox ID on matching retries
and throw on missing evidence or conflicting data. Roll back on error, resolve
any conflict and retry the readback with the same IDs. Do not retry a transfer
or issue a document to recover mail. Keep these calls out of account reads
and historical scans. The worker checks the source again before sending.

The host reads the email mode at startup. The `renewal`, `care` and
`checkout-recovery` commands read it on each invocation. Keep them aligned.
Set `supportEmail` in the selected store profile to include a contact.
The guest link uses the admitted checkout origin. Each order keeps its original
contact in the database, under `starterContact` in the order's metadata: the
language, the origin and a digest of the address. A new container therefore still
sends reminders and offers a new price. The key holds no address, link or message.
The `starter-checkout-contacts` contributor removes it when a customer is erased.
A replacement uses the same customer's original checkout contact and language.
The worker checks the live token and settlement channel against the order
named in the link. Use the same public origin for the host and worker.
Each order message kind declares in `orderMailAccess` whether it carries a
link or token. After a buyer corrects the address, a message without one goes
to the new address in the original checkout language. These are the one-time
receipt, cancellation, shipment, return, refund and document notices.
Every kind stays held for an erased customer.
Checkout recovery, checkout expiry and payment failure can carry a payment link.
That link goes only to the address of the original checkout. If the address is a
different one now, the message is not sent and its reason is
`starter_checkout_mail_contact_changed`. If the original contact is unknown, the
reason is `starter_checkout_mail_contact_missing`. The checkout worker does not
try such a message again. A link that the buyer or an operator asks to have mailed
is refused with the same code before it replaces the earlier links. While the order
is unpaid and not expired, an operator can still copy a link and give it to a buyer
whose identity is confirmed. An expired order gets no new price in both cases. The
buyer sees `starter_recovery_order_changed`, a copied link is refused too, and the
buyer places a new order. If the expired order already has an open replacement order,
copy the link of the replacement.

An order that was placed before this key existed uses its private checkout record,
as long as that private folder still exists. Such an order's link stays held after a
changed address. A changed origin in `test` mode or a changed channel holds the link
of every order. Links in subscription notices follow the
customer's present address, because that customer manages the subscription there.

Only the paid event produces a receipt. The checkout worker handles
`commerce.order.cancelled` from the installed order trigger. Unpaid
abandonment and provider cancellations suppressed by the trigger do not
produce that notice. Subscription cancellation has its own delivery path.
A failed checkout message leaves the original purchase available for payment.

Run the database browser proof named `one guest order across the guarded mailbox`
in `browser/lost-response.spec.ts` with the seeded supplements fixture.
It uses an isolated database and an in-memory adapter to exercise the checkout
link, scheduled receipt, account sign-in and expired link across sessions.


`OPENLUP_EMAIL_MODE` defaults to `capture`. For an authorized test store only,
`test` requires `OPENLUP_EMAIL_FROM`, one exact
`OPENLUP_EMAIL_TEST_RECIPIENT` and a runtime secret in
`OPENLUP_EMAIL_API_KEY`. Set these in the process running the command.

**Choose a ready sender.** One setting in `owned/email-transport.ts` is enough. Set
`testEmailProvider` to the import of your provider's entry in the installed package:

```ts
export const testEmailProvider = () => import('@openlup/platform/communications/<provider>');
```

The entry must export `createTestEmailSender`. If your owned file comes from an
earlier release, add this line to it. The settings above supply the rest, so
you write no adapter code. The host checks each recipient before the sender does.

Before the first test message, complete these steps in your provider account:

1. Add your sending domain and publish the DNS records that the provider asks for.
   Wait until the provider shows the domain as verified.
2. Set `OPENLUP_EMAIL_FROM` to one plain address on that domain, without a display name.
3. Create an API key that may only send, for that domain if the provider allows it.
   Supply it as `OPENLUP_EMAIL_API_KEY` from your secret store.
4. Set `OPENLUP_EMAIL_TEST_RECIPIENT` to a mailbox that you can open.

Give the web host and any scheduled `renewal`, `care` and `checkout-recovery`
command the same settings. The [background worker](#background-worker) uses those of its host. The supplied `compose.yaml` does not pass them to
its web container, so mail from that container stays captured. The ready sender is experimental and supports test
mode only. Its proof uses a local stand-in. It has not been qualified against a real
provider account, and an accepted message is no proof of inbox delivery.

**Write your own sender.** Leave `testEmailProvider` at `null` and replace the
`null` default for `sender` in `createOwnedTestEmailTransport` with your test
provider's `{ providerKind, sendTest }`.
The factory binds the host policy with `createGuardedEmailTransport`.
Your `sendTest(message, decision)` must use `message.to` unchanged,
`decision.credential` and `message.idempotencyKey`. Return the provider's
`EmailSendResult`. Follow the synthetic sender in `owned/email-transport.test.ts`
to verify that denied requests never reach your sender. Do not substitute an
existing transport with its own policy. It could redirect mail before the host
can check the result.

A configured adapter can send real email to the approved address. Other addresses
are refused. There is no forwarding or production mode. Missing configuration
in test mode or an unrecognized mode pauses the email workers before claiming work.
`renewal --diagnostics` **runs the normal renewal pass**. Check
`paidMail.emailMode` in the result. If it is `unavailable`,
`paidMail.emailIssue.code` identifies the first invalid binding and
`paidMail.emailIssue.fix` names the setting or factory to correct. For example,
`missing_credential` requires the runtime key. `invalid_sender` requires the
sender address. `provider_settings_invalid` names a setting that the chosen
sender refuses, `provider_unavailable` means that `testEmailProvider` loads no
ready sender, and `adapter_unconfigured` means that no sender is chosen.
`care` and `checkout-recovery` report `emailMode` and `emailIssue` at the top level
of their result.

Set the mode to `disabled` to pause sign-in and order mail. Restore `capture` for new local
receipts. Keep the private mailbox and database intact across changes.
The provider path reserves the event key in `transactional_delivery_receipts`
before sending. Acceptance records a scoped provider reference and does
not prove inbox delivery. A failed receipt with `email_delivery_unknown`
means the provider may have accepted the send. Check provider evidence
before acting. Never delete or rekey the receipt to retry. Replays cannot
send again, and reusing a provider key for changed content conflicts.

### Verify an unpaid renewal

Keep the same public origin, database, private mailbox and test mail settings
on the host and the `care` worker. An operator can queue a recovery link.
Only the worker sends it. The private copy preserves the original language,
link and expiry. It does not prove that the test mailbox received anything.
The worker skips an older automatic reminder for the same case so it cannot
revoke the operator’s link. If a worker stops before saving the reminder,
let the lease expire and run `care` again. A later operator link for the same
case and buyer lets the worker skip the old reminder even if the link has
already been sent. Without that evidence the worker refuses to reconstruct
the missing message. Reconcile any earlier delivery before intervening.
Renewals that require manual review, including
net-priced renewals, receive no repair link from the worker.

After claiming a test send the worker rechecks the recipient, policy,
renewal and repair link. A payment or a revoked link stops the reminder.
A recovery confirmation requires settled evidence and contains no repair
link. If the provider accepted a message before the worker stopped, the
next receipt read can restore its acknowledgement from matching evidence.
Keep a withdrawn notice closed. Never issue another link just to repair a
missing acknowledgement.

### Follow delivery after acceptance

Run `./lifecycle mail-status` with the usual configuration and runtime
database arguments. This read-only command works without a sender or a
credential. It reports the paid queue, the oldest due time in each state
and store-wide counts of refused and uncertain attempts. A captured message
stays local. A skipped missing recipient is suppressed. A discarded row
requires review. Historical or deduplicated rows can be simply processed.
Use the separate observations for delivery evidence.

Keep the same sender and approved test recipient to inspect that pair's
observations and last successful poll even after disabling the sender.
A missing pair sets `bindingSelected` to false. A null last success time
means no successful run was observed. Compare it with the cadence of your
own scheduler. After removing or changing the pair, check
`unmatchedOutstanding` and `oldestUnmatchedAt` for unresolved receipts
outside the selection, including unknown and ambiguous results. Restore
the original pair to inspect those observations. Reconciliation only
polls the selected pair.

To poll, export `readOwnedTestEmailStatus(messageId, signal)` from
`owned/email-transport.ts`. Use the same test account as the sender.
Honor cancellation and return the provider's actual message ID and
recipient, for example on a successful read:

```ts
return { ok: true, httpStatus: 200, messageId: record.id,
  recipientEmail: record.to, state: record.status }
```

Map status to `sent`, `delayed`, `delivered`, `bounced`, `complained`,
`failed` or null for a pending read. Return `ok: false` and the actual
HTTP status on a failed lookup, for example `{ ok: false, httpStatus: 404 }`.

Schedule `./lifecycle mail-reconcile` in test mode with the same runtime
arguments. The [background worker](#background-worker) does not run it. A pass claims one lease,
registers up to 20 accepted receipts and polls up to 20 pending IDs.
Each read has 1.5 seconds within the 30-second read budget. A missing
reader refuses with `email_observation_binding_required`.

Failed lookups exit nonzero and leave other IDs eligible for polling.
Check the account and reader mapping for `mismatches`, and the database
and receipt references for `registrationFailures`. Three consecutive
missing responses leave an unknown outcome for review. If the provider
reuses an ID within the pair, `ambiguousReceipts` counts all affected
receipts. They appear as `ambiguous` even if an earlier read reported
delivery. Compare the provider's records against the original message
keys before acting. Keep delivery paused until the outcome is known.

A terminal observation stops polling. Later feedback needs the separate
native callback integration. Neither command can send a message.

## Expired checkout recovery and order holds

Hold and release resolve the human administrator before every command and replay.
The database owner provisions one `commerce_operators` row per human admin, with
`id` equal to the native principal ID. Never delete this row: holds retain its
attribution. Withdraw access by revoking the membership through the identity
owner. Distributors and admins without the Commerce row cannot issue or replay
these commands. A locked upcoming cycle refuses an address change with
`payment_blocked`; existing order and parcel destinations remain unchanged.

The additional real-PostgreSQL journeys run in the `recovery extension ` group
from the single shared `browser-groups.mjs` source. Each group uses a fresh
installation pair, one worker and traces, screenshots and video off. Checkout
quota and all runner guards remain unchanged.

Evidence (historical record, 2026-11-13):
The additional real-PostgreSQL journeys run in the `recovery extension ` group
from the single shared `browser-groups.mjs` source. Each group uses a fresh
installation pair, one worker and traces, screenshots and video off. Checkout
quota and all runner guards remain unchanged.

## Unpaid cancellation and manual refund records

Each command and replay rechecks the human admin and resolves the existing Commerce
operator row. Caller identities, missing confirmation, invalid reasons, stale
order status and conflicting commands refuse. Reasons use the package's trimmed
1–2,000 character contract. Native durable receipts own replay. The two formerly
unavailable actions are bound; physical-return, tracking and account limits stay separately
listed until their own complete bindings exist.

## Optional payment guidance

`host/checkout-recovery.ts` composes the optional native guidance reader.

## Sandbox token payment and exact continuation

The continuation codec purpose-derives its signing key from the private
keyring root supplied by `--quote-acceptance-key-file`. This composition uses
the native order UUID for the opaque checkout journey.

### Local storefront HTTP trial

Use a disposable US test store with the `one_time_with_subscriptions`
commercial profile, USD and locale `en`. The local harness can pass
`localStorefrontTrial: true` to `composeNativeBindings`. Before connecting,
the trial checks for a PostgreSQL URL naming a database on `127.0.0.1`,
`localhost` or `[::1]`, or the bundled Compose runtime target. Use no query
or fragment. For `starter_trial_local_database_required`, correct the URL,
restart the local trial and repeat discovery. The first database query
checks the store marker against the selected configuration. Use the database installed
for this brief, the local test tax table, simulated payments, manual shipping
and private message capture. Keep the public origin unset. Use the simulator
alone. Remove payment adapters and Live mode from owned configuration,
composition options and the application mount. Select the trial before
creating the application. The normal host leaves this trial off.

For `payment_test_key_required`, remove only the declarations reported by the
trial. Check `options` in the sixth argument to `composeNativeBindings`,
`providerBindings` on the mount supplied to `createApplication`, or
`ownedPaymentAdapters` in `owned/payment-rail.ts`, as indicated.
Restart the same local trial harness and repeat discovery.
This is an experimental interface with no release or Live support.

Call `storefrontV1Path('application.status')` first. Use the same-origin
JSON POST with cookies, `Content-Type: application/json` and `X-Starter-Request: 1`.
For a new command, send a UUIDv4 in `Idempotency-Key`. Reuse the original
key for the same intent. Stop if the original key is missing after an
uncertain result. Never switch to the unversioned route for recovery.
Require `openlup.storefront/v1`, the expected configuration and database
Sandbox mode. Stop on a redirect, mismatch or missing version.
The existing unversioned paths remain available to existing clients.

Read each fact separately. `supported` identifies an operation in this
host profile and version. `bound` means the host connected an implementation.
A provider refusal is unbound on both paths. `authorized` describes the
current actor where the host can decide without a purchase. The host checks
admission again for each action. `verified` needs current lifecycle evidence
for the same scope and version. A legacy check cannot supply it.
Treat `unknown` as missing evidence.

Use `storefront.catalogue` and `offer.validate` with checkout scope requested
on the quote (`checkoutScope: true`). If `taxIncluded` is false and `taxMinor` is absent, the amount
is an estimate even when the response includes `expectedTotal` and a scope.
Supply the full address and request a new quote. Show the final total and
renewal terms before acceptance.
For `checkout.create`, send that scope in the `x-starter-checkout-scope` header. Keep the
original command key and scope through uncertain results. Let the existing
continuation controller own replay. `checkout.continuation` accepts only
resume with the original scope, command key and discovered locale (`en`).
Use `checkout.payment` for inspection,
`checkout.read` for order status and `account.read` for the signed-in buyer's
subscriptions. The store owns login and simulation.

## Billing profiles and frozen invoice buyers

Install the complete ordered package history through
`20261110280000_checkout_recovery_buyer_snapshot` before starting this composition.
The host requires the slot-27 first-duty buyer-capture entry; slot 28 preserves
absence of explicit buyer facts during recreation. `./lifecycle up` installs the
complete history. No duty or historical invoice is backfilled.

`payment.simulate`, `checkout.paymentSimulate` and recreated `checkout.recoverySimulate`
simulation share one capture/activation helper; the retained `action: "simulate"` form of
`checkout.payment` and `checkout.recovery` runs the same code and retires in a later release. Retained acquisition renewal availability
validates before a capture observation is recorded. After successful native ingress,
an initial subscription declaration activates through its native acquisition or
classic renewal branch. Capture and activation keep their existing transaction
boundaries; a cross-transaction outage is not an atomicity guarantee.

Evidence (historical record, 2026-11-13):
Install the complete ordered package history through
`20261110280000_checkout_recovery_buyer_snapshot` before starting this composition.
The host requires the slot-27 first-duty buyer-capture entry; slot 28 preserves
absence of explicit buyer facts during recreation. `./lifecycle up` installs the
complete history. No duty or historical invoice is backfilled.


## Upgrade managed files

Run `./lifecycle upgrade --to <version> --plan` before applying an upgrade.
The plan names the owned path or exact predecessor repair for each conflict.
Keep store rules outside the managed markers in `AGENTS.md`. The managed
`.gitattributes` keeps starter text files checked out with LF line endings.
Use `--rehearse` to prove the target in a temporary copy, and
`./lifecycle upgrade --survival` to check the applied transition in place.
From the application root, see `node_modules/@openlup/core/docs/guide/upgrade/application-files.md`.
