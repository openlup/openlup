# OpenLup starter application

This application was extracted from the OpenLup starter. It uses the
`@openlup/core`, `@openlup/outbox` and `@openlup/platform` packages through their
public entries, with application-owned configuration, browser pages and a local
host. Follow the installed guide’s stability and installation support policies;
this local demonstration alone does not qualify a production installation.

For a released extraction, `.starter-origin.json` records `mode: released`, the
exact set version and source revision. From this application's root, install its
committed registry lock and start the local database-backed demonstration:

```sh
npm ci
./lifecycle up
```

To start your own store instead of the demonstration, write a brief first and run
`./lifecycle up --brief brief.json`. See
`node_modules/@openlup/core/docs/guide/start/store-from-a-brief.md`.

Use Node >=24.22.1 <25 (pinned 24.24.0), npm 11.21.3 and Docker with Compose and Buildx. The lifecycle installs the
packaged PostgreSQL history and fictional catalogue, then serves
`http://127.0.0.1:4319`. Run `./lifecycle operator <e-mail>` once to create the
operator for `/admin`. `./lifecycle sign-in-code <e-mail>` shows the code that
the operator or a customer requested. `./lifecycle down` stops the project while preserving data.
`./lifecycle backup` writes the data to one file, and `./lifecycle restore <file>`
brings it back or moves it to another server. Read “Back up and restore the
starter” in `node_modules/@openlup/core/docs/guide/upgrade/database-migrations.md` first.
The runtime credential file must stay in owner-only configuration. The starter
validates it at start. The project in `.context/compose-project` is assigned
to this directory until `./lifecycle down` stops it and clears the record.
Order mail, subscription notices and checkout recovery run by themselves while
the store runs. See the [background worker](docs/ownership.md#background-worker).
Sign-in and order mail default to private capture.

**Before you sell subscriptions, decide on renewals.** They are off, because a
renewal charges a customer who is not present. While they are off, no
subscription is charged again, and `./lifecycle up` says so.
To switch them on, set `enabled: true` in the file that it names and run
`./lifecycle up` again. The supplied demonstration charges only its payment simulator.

See [email delivery and preview](docs/ownership.md#email-delivery-and-preview)
for provider test settings, replay rules and the producer inventory.

Restart from the same directory with the same project name. For an independent
demo choose a fresh directory, a unique `COMPOSE_PROJECT_NAME` (`create` writes
one to `.env`; unset a name that the shell exports, because it wins) and a free
`OPENLUP_STARTER_PORT`. The starter refuses a project whose containers were
started from another store directory. See “Keep local stores separate” in the
installed starter guide.

With runtime database access, run
`./lifecycle activation-gaps --configuration supplements` for the selected profile.
If `truncated` is true, repeat the command with `--cursor` and the returned
`nextCursor`. Pages reflect live state. Restart the scan to catch earlier changes.
Escalate unresolved purchase groups using their cadence and status.
Use activation repair only when `nextAction` is `repair-activation`.

For a read-only history, run
`./lifecycle order-evidence <order-uuid> --configuration supplements`
with the original checkout order. The runtime cannot read return lines.
Use `orderItems` to match the operator’s return records by `orderItemId`.
`lineOrdinal` and `orderedQuantity` describe the original purchase.
Keep `returnLines` unknown until the operator verifies which items came back.
For an approved partial refund, `decisionAmountMinor` gives the recorded
amount as a decimal string in minor units of the order’s `currency`.
A null amount supplies no payment evidence. Never infer a payout from it.
Check actual receipt, disposition, stock movement, payment and notification
separately before acting. An approved request records a decision only.
For linked net-fixed renewals, reconcile a prepared attempt with its original
provider. Route a refusal to the merchant for review. Manual handling is the
default. Historical exceptions can already be resolved.
The report shows the first 100 rows per list. If `truncated` is true, inspect
the remaining records with the operator. Never charge, refund or restock
from this report alone.

### Check a US renewal after a decline

In **Dunning & Failed Renewals**, match the buyer’s renewal reference and
subscription. Open **Decision details**. Match the reference to `operationId`
in `saleReviews` from the original order command above. Compare
`obligationId`, amount, currency and decision revision. Agents can read
the same facts in `operator.dunningList` under `sale`. Refresh stale data.

- Only the scheduled worker can verify an enrolled test renewal. A time
  or a revision never gives permission to charge. Keep `renewal.usSaleRetry`
  off unless the test payment and tax owners meet every prerequisite in
  the platform guide under **Check a declined US renewal**. Find the
  owner contract in `host/renewal-sale-policy.ts` and the setting in
  `owned/settings-host.ts`. An existing legacy store can supply
  `providerBindings.saleOwner` in `owned/host-mount.ts` with its test
  payment and tax adapters for the worker or `./lifecycle renewal`.
  Run only one scheduler. Explicit modes still refuse mounted payment
  adapters. Keep your mode and verify tax posting separately.
- For `inspect`, have the operator check the binding and tax evidence.
  For `reconcile`, confirm the exact attempt in the original payment account.
  Never create another payment to find out what happened.
- For `review_tax`, tell the buyer the payment was received. Match the tax
  transaction before replay. After a restart use the same authorized job
  with the same database. Never collect again to repair a tax posting.

After the provider result arrives, refresh both the panel and order evidence.
Confirm the payment and tax records agree with the original account before
closing the support case. If the review remains, keep the hold and escalate
to the payment or tax owner. A missing row alone proves nothing.
Do not use `renewal-result` to resolve a retry.

For eligible sandbox or offline card test orders, run
`./lifecycle repair-activation` inside the
application container with the original order ID and configuration. See
“Repair a paid sandbox subscription” in
`node_modules/@openlup/core/docs/guide/concepts/checkout.md`.

To use another free local port, export `OPENLUP_STARTER_PORT=4320` in the shell
that runs `./lifecycle up` and `npm run catalogue:apply`. Use a decimal port
from 1024 to 65535. With the default origin, exclude [ports blocked by Fetch](https://fetch.spec.whatwg.org/#port-blocking).
An unset or empty value uses 4319. A port in
`.env` does not configure either lifecycle command. Use a separate application
directory, `COMPOSE_PROJECT_NAME`, and port for each concurrent demo.
A configured `publicOrigin` still governs request authority.

Moving the full starter to a new host with the same databases?
[Rehearse the host switch](docs/proof.md#switch-only-the-application-host)
to verify checkout recovery, sign-in and the first scheduled renewal.
If the data must move too, [restore checkout on separate databases](docs/proof.md#restore-checkout-on-separate-databases).

Read `node_modules/@openlup/core/docs/guide/README.md` after installation.
`how-to/build/customize-the-starter.md` explains the local demonstration, edit
loop, owned configuration and application-file upgrades. `docs/proof.md` gives the current verification recipe and links the extraction
modes and archived evidence. Reconstructed extraction retains its
explicit reason and does not claim original released-starter provenance.

After installing dependencies, verify local tests, types and the database-free
build without Docker using:

```sh
npm test
npm run typecheck
npm run build
```

Serve the database-free demonstration with the `start` package script; on macOS
and Linux the `dev` script runs the watched edit loop.
This database-free demonstration supplies one-time estimates; subscription prices
require the installed local demonstration. Its localized `host_binding_required` guidance
points to `./lifecycle up`. Installed quotes serve both purchase modes. Known
price refusals explain a repair using `owned/quote-copy.ts`; unknown failures
remain generic, and a failed refresh withholds the previous price.
After a successful import prints `next: npm ci`, run `npm ci` before starting
the application.

## Qualify a provider test account

Run `npm run provider:qualify -- --run --test-mode --account "$ACCOUNT_ID" --key-env "$KEY_ENV"`
from an extracted application that includes the optional provider profile. See
the platform source repository's [Development and release guide](https://github.com/openlup/openlup/blob/main/docs/platform/DEVELOPMENT_AND_RELEASE.md#qualify-a-provider-test-account-from-source)
for preparing candidate packs with a local provider qualification lock.

## Change a product rule

If you upgraded an existing store, its draft validator still runs from
`owned/catalogue.ts`. To try installed rules, copy `owned/catalogue-rules.cjs`
and its test from a fresh extraction of your target starter version. Port your
existing content checks into the bundle's `validateContent` so your store keeps
its draft rules after switching.

Edit `owned/catalogue-rules.cjs` and update the examples in
`owned/catalogue-rules.test.cjs`.
After each change, run `npm run typecheck` from the extracted application root.
Run the rule test from the same directory:

```sh
node --test owned/catalogue-rules.test.cjs
```

The test runs the same hooks as installation. Keep the rules pure and use the
supplied arguments for time, locale and time zone. Include dependencies in the
build so the rules need neither `require` nor Node APIs.

`./lifecycle up` is the one install command for the updated rules.
`npm run dev` stays database-free. In **Catalogue drafts**, choose **Load draft example**, save it, then use **Prepare saved draft**
with the saved draft ID and revision. Fix a refusal at the field named in its
path and save again. The preparation report can wait for publication evidence.
The starter keeps earlier builds available for drafts already saved.

The owned market registry in `owned/market.config.ts` selects `locales` and
`defaultLocale`; supply copy for every configured locale.

`owned/store.config.ts` composes domain inputs including `owned/renewal.config.ts`
(account actions, pause presets, cancellation offers and retry timing) and `owned/quote.config.ts`. Follow the
installed starter guide's business-configuration convention when editing them.

`AGENTS.md` holds the instructions for coding agents working in this
application.

## Discover and check settings

After installing dependencies, search platform and starter settings by goal with
`npm --silent run settings -- list --goal "<goal>"` (for example,
`"renewal stock protection horizon"` or `"flat shipping"`). After editing owned
configuration, validate it offline with
`npm --silent run settings -- check --configuration <id>`. To expose the same
read-only discovery, check and preview operations to an MCP client, run
`npm --silent run settings -- mcp`. See
`node_modules/@openlup/core/docs/guide/how-to/operate/configure-settings.md`.

## Check a store profile before proposing a change

Run `node host/capabilities.ts supplements --json` in the installed application.
Replace `supplements` with the exact profile ID. A successful report describes
local declarations and installed package versions. Check individual exports
even when versions match. An unavailable report, an unknown runtime value or a
missing required export means you need more evidence before enabling that flow.
Use the running store to verify the resolver, provider, active catalogue and
scheduled jobs. A selection marked `requires_quote` still needs a fresh quote
and buyer acceptance. The default retry schedule skips net-fixed obligations.

Before building a client, append `--proposal` and pipe one JSON object into
the command. Use the same V1 or V2 `cart` as `offer.validate`. For example,
check a one-time order with an existing code and a proposed provider channel.

```sh
node host/capabilities.ts supplements --json --proposal <<'JSON'
{"cart":{"schemaVersion":1,"configuration":"supplements","mode":"one_time","cadenceDays":null,"lines":[{"sku":"ASTER-DAWN-60","quantity":2}]},"promoCodes":["SAVE"],"payment":"provider"}
JSON
```

For subscriptions include `"acquisitionCapability":"subscription-acquisition.v1"`
only if the client supports those terms. Optional `payment` accepts `provider`,
`sandbox` or `missing`. Omit it if unknown. Use `"benefit":"intro"` to check
welcome scheduling instead of the default `coupon`. Supply no secrets or
buyer data. Tools can call `offerCapabilities(config, proposal)` from
`host/offer-capabilities.ts` with the same input and a validated profile.

Read each `operations` entry independently. `eligible` means the declared
rules allow the operation. Runtime evidence remains unknown. Follow
`next` and `verify` for the reported `reason` and `missingBinding`.
The quote check cannot confirm an active code, price or stock. A V2 profile
can accept a code on an eligible gross one-time cart while `operatorEdit`
blocks scheduling. Fresh gross V2 checkout requires the sandbox channel.
Keep provider checkout closed for that cart. Renewal and recovery describe
scheduled work on retained agreements. A net renewal defaults to manual recovery.

When the report includes `declaredOffer`, check its currency before converting
the requested threshold to minor units. `shippingMinor` and
`freeShippingFromMinor` describe the local configuration. The counts
`oneTime` and `subscription` include products that allow both modes.
`both` counts those products once. Verify the requested SKU and its
selector on the running store before editing the UI. A choice between
modes on one product does not imply a mixed checkout.

## Preview a shipping threshold change

For a supervised edit in a clean, trusted standalone starter Git checkout
with development dependencies installed, first confirm that the active
resolver uses the default code policy. Inspect the host composition and
`owned/quote-shipping.ts`. If another resolver owns delivery pricing, ask its
owner for a preview. Use the settings CLI with a connected revision for a
database policy. Stop if the request, store or effective source is unclear.
Never combine a database edit with this branch operation.

Commit the initial application files before previewing a change.
Run `node host/shipping-change.ts supplements 6500 default` with your profile
and target minor units. The last argument confirms your inspection. The tool
only supports literal thresholds in the starter's `inputs` object. It refuses a
store from a brief: change `shipping.freeFrom` in the brief, which takes an
amount as text such as `"50.00"`, and run `./lifecycle up --brief <file>` again.
Each sample shows the discounted product subtotal, old shipping and proposed
shipping in minor units. These estimates exclude any additional promotions,
carrier adjustments and tax. Verify the profile, currency, policy date, base
commit and proposed change with the owner. The digest identifies that review
and carries no permission by itself.

After approval, repeat the command with the digest as a fourth argument.
The tool creates a local review branch and prints its ref. A retry from the
same clean base returns the same branch. It leaves the checkout, database
and deployed store untouched. On conflict, inspect the edits and obtain new
approval. Check the branch diff and build it in isolation. Repeat fresh
quotes with and without discounts in each supported market and purchase
mode. Confirm retained orders and renewal terms before normal review and
deployment. Recheck the approved revision at merge. To reverse a published
change, review a fresh proposal against the current revision.

Upgrades retain your `owned/quote-shipping.ts`. If it lacks the
`ownsDefaultShipping` export, manual staging still works after you confirm
default ownership. Automated proposals and staging refuse with
`shipping_change_owner_required`. To opt in, review the current starter
factory and merge its resolver tracking only for the default shipping path.

For automated staging, use the server exports `proposeShippingChange` and
`stageShippingChange` in the same process as the active default resolver.
Supply its actual callback and configuration, the running base commit,
store, installation, environment, authenticated actor, policy and resolver
revisions, and exclusive Git ownership from a trusted host. Reject mixed
writers. Bind a unique operation ID, target and expiry in Unix milliseconds.
Record the outer proposal digest in a merchant-controlled approval store.
Provide a synchronous lookup that returns true only for the current approval.
Keep the composition stable during staging and supply fresh observations on
each read. Never accept these callbacks or runtime facts from the worker.
The result only confirms a staged branch. Verify fresh quotes separately
and observe deployment before recording activation.
