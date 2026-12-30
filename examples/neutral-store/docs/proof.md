# Verify the starter

Status: current starter verification recipe for stable 1.x. Run from the independent application
root with its exact selected artifacts, Node >=24.22.1 <25 (pinned 24.24.0) and npm 11.21.3. The full recipe
uses Docker with Compose. Install the selected package set using the application's README first;
for a candidate import, `./lifecycle candidate` must finish before `npm ci`.

```sh
npm ci
npm test
npm run typecheck
npm run build
./lifecycle browser
```

Record the package versions, artifact identities, configuration and actual
command exits. Use the application's installation and verification authority;
this recipe supplies no release or deployment authority.

## Extraction identity

Follow the source README's
[extraction input contract](https://github.com/openlup/openlup/blob/main/examples/neutral-store/README.md#extraction-input-contract)
for released, reconstructed and candidate modes. Keep `.starter-origin.json`
and the selected lockfile. Extraction does not install dependencies or establish
purchase behavior; a reconstructed starter retains its explicit reason.

## Fast local loop (no Docker or database)

Use these commands during ordinary edits to check application rules, types, build output and
fixture storefront journeys without starting Docker or PostgreSQL:

```sh
npm test
npm run typecheck
npm run build
npm run proof:fixture
```

`npm test` runs Node's test runner over application tests and intentionally excludes
`owned/client/`, which keeps its own independent test suite when scaffolded. Pure tests,
typecheck, build and fixture proofs check local rules and application composition; they do not
establish durable purchase, upgrade survival or provider delivery. The default
`npm run test:browser` preview cannot qualify a database purchase. Use the database-backed gate
below for that boundary. Never change a required purchase result to `host_binding_required` to
pass a database-less run.

## Fixture preview

On macOS or Linux, install the packages selected by the application's README
and run `npx --no -- playwright install chromium --only-shell` once. The proof
command uses Chromium and runs without Docker or a database. To prove copied
checkout, payment status and recovery, use `./lifecycle scaffold client` after
the root install. The default proof adds their owned build while product and
cart stay managed. To preview live source, run
`npm run dev -- --data-mode fixture` and open
`/api/fixtures/state/cart.with_selection` on the printed development origin.

```sh
npm run proof:fixture
./lifecycle preview --states --json
```

The proof type-checks the store and builds both the client and the fixture
payment module. It runs the storefront runner and any specs under
`owned/browser/` with four workers. It uses the configuration and widths from
`owned/storefront-proof.json` and also runs at 320 pixels. At each width,
`client_action_pending_reload_return` runs and is expected to pass. The runner's
200 ms quiet window fits between the payment form's 250 ms polls. After the buyer
reloads, resumes and submits the form, the fixture captures the existing payment
attempt.

The state command reads the same catalogue as the host and prints each relative
address, surface, expected anchor, route to reach it, and obligations. It needs
installed packages and no running host.

Run `npm run states:sheet` to build the client and fixture payment module and
capture the fixture states at 320 and 1280 pixels on a dedicated loopback host. Open
`.context/storefront-states/index.html` for the screenshots grouped by surface,
or read `index.json` in the same directory. Both include the fixture tier, the
client digest (owned when present), all named client and server build digests, and the facts and actions each state owes. Unavailable states
stay in the index with a warning and no screenshot. Missing or hidden anchors
also produce warnings, which leave the exit status at zero. The command prints
its elapsed time and refers you to `openlup verify` for sell status.

Build the application and its fixture payment module, then start the preview.

```sh
npm run build
npm run build:fixture
npm start -- --data-mode fixture
```

Open `http://127.0.0.1:4319/` to start at `browse.default`, or pass
`--fixture-default-state <state-id>` to choose another state. Use the config and
routes in `owned/storefront-proof.json`. Pass `--port 0` on loopback to let the
OS assign a free port, then use the address printed by the host. Fixture
checkout quotes the owned catalogue and pricing configuration in both purchase
modes. The response includes a Quote V2 estimate with fixture destination and
included-tax evidence. Its per-component VAT allocation can round differently
from the displayed `taxMinor`, which uses the installed inclusive quote's
rounding for original lines, the order discount, and shipping. The price-change
script adds one minor unit to shipping after the first submit so the buyer can
review a different total. Use the PostgreSQL proof to verify prices, tax and
durable purchase behavior.

For a client declared under `host.client`, use the usual fixture proof
command. The starter builds the declared unit and reports the digest of the
owned build beside verdicts that record the serving build for each path.
For a one-off static root, use
`npm start -- --data-mode fixture --static-root <directory>`. The directory
must contain `index.html`. Use a directory that contains only the files you
intend to serve. The host refuses requests for paths outside the build,
including symlinks that lead out of it. Outside fixture mode, when you pass
`--static-root`, startup checks the file paths supplied through
`--quote-acceptance-key-file` and `--catalogue-publication-password-file`, and
the runtime password file path when the runtime credential is mounted. If any
of these paths or their resolved symlink targets are inside the static root,
startup refuses with `starter_host_credential_file_exposed`.

- Open `GET /api/fixtures/state/<state-id>` for a state listed in
  `storefrontFixtureStates`. A cart address uses the proof file's selection
  entry. An existing order opens through the same token URL as the checkout
  recovery email.
- Open `GET /api/fixtures/scenario/<scenario-id>` for a scenario listed in
  `storefrontScenarios`. The selection entry uses the scenario's purchase
  mode. A store that sells only subscriptions opens every scenario with its
  subscription entry. A store that sells only one-time purchases refuses the
  subscription scenarios. Fill the buyer email with the run's subject and drive the normal
  checkout and scripted payment actions.
- Read `GET /api/fixtures/observer?subject=<encoded-email>` with the session
  cookie to fetch the ledger in `value`. A staged address uses the subject
  `address`. Use a separate cookie jar or browser context per run. Opening an
  address again replaces that session, and a host restart clears every session.
  The host keeps up to 256 sessions and discards the oldest when full.

The host sets `X-OpenLup-Data-Mode: fixture` and `X-Robots-Tag: noindex, nofollow`
on its HTTP responses. The host inserts the banner with
`data-openlup-fixture-banner` immediately after the opening `<body>` tag.
If the host cannot find an opening body tag, it returns HTTP 500 with
`starter_fixture_banner_unplaceable`. Include an explicit body tag in every
HTML file you serve in fixture mode. The `application.status` action reports
`dataMode` as `fixture`, `preview` or `database`. The ordinary preview's
offer estimate leaves the authoritative `offer.validate` binding unbound.

Fixture mode refuses `--database-url`, `--database-url-file`,
`--quote-acceptance-key-file` and `--catalogue-publication-password-file` with
`starter_fixture_credentials_forbidden`. The host listens on loopback by
default. To expose it, pass
`--listen 0.0.0.0 --allow-fixture-non-loopback`. Without the second
flag, startup refuses with `starter_fixture_non_loopback_forbidden`. Use access
controls appropriate to the preview if you expose it.

The fixture payment module builds into `.context/fixture-browser/`. Only the
fixture host serves it at `/assets/fixture-payment-element.js`.

Pass `--public-origin https://preview.example.test` to admit that origin in
place of the configured origin or loopback defaults. In fixture mode, repeat
the option once per preview origin. Each origin keeps its own session. The
host uses `Host` for admission and ignores forwarded headers. A database host
uses the store's configured origin. Targets supplied through `--database-url`,
`--database-url-file` or a mounted runtime credential refuse preview origin
and framing options with `starter_host_origin_options_database_forbidden`.

For an embedded fixture preview, pass `--fixture-frame-ancestor
https://editor.example.test`. Every admitted preview origin must use HTTPS.
The host sets a secure, partitioned session cookie and uses that one ancestor
in `frame-ancestors`. Without the option, fixture and database hosts forbid
framing.

Unknown names return `starter_fixture_state_unknown` or
`starter_fixture_scenario_unknown`. The card retry state mounts a scripted
element on the existing attempt after the buyer retries. Element fixture
addresses cover loading, ready, unavailable and load failure. A tax-exclusive
configuration opens `checkout.tax_added` by address or as the default. An
inclusive configuration uses a compatible state such as
`checkout.consent_required` and receives `starter_fixture_tax_adapter_required`
if it requests `checkout.tax_added`.
Each refusal reports the observed condition, cause, fix and recheck.

Run the inner loop from an installed store with Chromium already present. The
command in each fixture verdict finding selects its own scenario and width.

```sh
npm run proof:fixture -- --scenario duplicate_submit --width 1280
```

## Database-backed purchase acceptance recipe

With Docker running and Chromium installed, run this from the installed
starter root **before scaffolding the client**. It uses fresh local
PostgreSQL databases and the shipped `supplements` configuration.

```sh
./lifecycle browser browser/journey.spec.ts browser/storefront-runner.spec.ts \
  --project=supplements \
  --grep 'completes sandbox purchase through the installed engine$|storefront proof reload_pending_attempt at 1280$'
```

Expect two passes. The first test submits a sandbox order and checks for
`paid`. The second reloads the page while payment is pending and checks that
the order reaches `paid` without a second payment attempt. To repeat only
the interruption, use its scenario ID. The longer titles above are Playwright
filters.

```sh
npm run proof:postgres -- --checkout --scenario reload_pending_attempt
```

If you already ran `./lifecycle scaffold client`, check the owned checkout
and account handoff separately. Without both the scaffold and the flag below,
Playwright skips these cases. Look for four passes and no skips.

```sh
OPENLUP_TEST_SCAFFOLD_BROWSER=1 ./lifecycle browser browser/acquisition.spec.ts \
  --project=supplements --grep 'scaffold'
```

With the managed client, `./lifecycle browser` runs all 11 database-backed
Playwright groups. It creates fresh PostgreSQL installations and restricted
hosts for both configurations, verifies purchase, subscription activation,
renewal and recovery, then removes its hosts and containers. Expect several
minutes for the full suite. To run a single affected spec with that same
database setup, pass the spec path directly:

```sh
./lifecycle browser browser/acquisition.spec.ts
```

The generated `.context/database-ui-hosts.json` contains loopback UI origins.
The separate mode-0600 `.context/care-browser/fixtures.json` contains private care
material, matching each project and origin to runtime/owner connections and its
mailbox. Keep it private and outside served assets and public reports. Traces,
screenshots and video stay off. Run configurations with their actual selected
database bindings; UI navigation or a captured sandbox receipt does not qualify
a live provider. See [application setup](../README.md) and the installed guide
at `node_modules/@openlup/core/docs/guide/reference/limits.md`.

## Check the store’s expected prices

An upgrade preserves your expectations and leaves a missing file absent.
If an older owned client reports that `CheckoutSelection` cannot be assigned
to `Cart`, compare `owned/client/src/cart.tsx` with the current
`templates/owned-client/unit/src/cart.tsx`. Port your local edits while
preserving both selection versions. Narrow by `schemaVersion` before using
legacy fields. Run `npm run typecheck` and check both cart modes again.
If needed, copy the template from a fresh extraction of the target version.
Before running full checkout proof, write the agreed amounts in
`owned/commerce-expectations.json` independently of the quote output. Keep at
least one case per offered purchase mode and configuration. When a configuration
sells one-time purchases, include a one-time case with `quantity` equal to
`offer.minUnits` so the probe checks the visible price on the product page. Use
minor units, a unique case ID, the policy revision and an ISO UTC reference date
within the policy.
For a tax-exclusive case, include a fictional `destination` with `country`,
`subdivisionCode`, `city`, `postalCode` and `line1`. The reference date checks
policy applicability. The local database quotes at its current clock.

Run `./lifecycle browser browser/commerce-expectations.spec.ts` on a fresh
local installation. The probe checks the effective seeded price before and
after each quote, its discount, shipping, tax and total, plus the next and
regular charges for a subscription. Playwright annotations identify the
case, the expectations file digest and the observed price digest. Repeat
after a catalogue change even if the build and policy revision are unchanged.
The shipping unit tests preserve the original demonstration separately.

A full local `./lifecycle proof postgres --checkout` includes the checks for
its selected configurations. A single scenario, an external target and
the preview gallery do not provide this evidence. Prices alone do not prove
order creation or settlement.

## Check three renewals after a promotional purchase

In the matching OpenLup source checkout, select the case beginning
`retains the verified channel` in
`tests/postgres/neutralStoreOwnedAdapters.test.ts`. It uses the installed
starter with a scripted card provider and local PostgreSQL.

The buyer pays 6384 XTS minor units. The worker collects 7392, then 7970
twice. The first renewal waits for a delayed signed result across two
worker invocations after the original lease expires. Replaying a result
leaves one settlement for the cycle. An immediate worker repeat creates
no new order or charge.

For an external test, use a supported currency and an approved test account.
Match each order, cycle, payment reference, amount and currency against the
provider’s records. Verify the signed callback and a single capture per paid
cycle. If a reply is missing, keep the original attempt open for reconciliation.
An empty search alone cannot justify a second charge.

## Storefront proof

`npm run proof:postgres` proves the storefront through the declared pages. It
installs, migrates and seeds one disposable PostgreSQL database for the
configuration that `owned/storefront-proof.json` names. It then runs
`browser/storefront-runner.spec.ts` and any specs under `owned/browser/`.
Without the file, the proof uses the shipped values.

The full proof compares fixture and PostgreSQL line amounts, delivery amounts,
discounts, included VAT and totals with currency for the one-time and
subscription selection entries. Both paths price the same cart at the same
instant for a buyer without purchase history. A mismatch names the purchase
mode and the affected SKU or field. The runner skips both comparisons with a
`needs_provider` reason for tax-exclusive configurations. Exclusive fixture
quotes use a fictional 7.5 percent rate on discounted products and charged
shipping. The builder, cart and checkout show the supplied tax and payable
amount, including zero tax. Card forms retain the first order's amounts on
reload and retry.

If your shipping resolver uses a different threshold for subscriptions,
the offline preview cannot call it. For tax-inclusive carts with one purchase
mode (`schemaVersion: 1`), set `offer.fixtureSubscriptionFreeShippingFromMinor`
in your owned store configuration to the same threshold in minor units.
For example, to keep charging delivery on subscriptions, define one constant
of `2_147_483_647` in your owned policy and use it for both the resolver's
subscription threshold and this preview field. Zero means free delivery.
Omit the field to use `offer.freeShippingFromMinor` in the preview.
One-time, per-line and tax-exclusive previews always use the shared threshold.
The preview field has no effect on checkout prices or existing agreements.
Run `npm run proof:postgres -- --checkout` with a subscription whose delivery
fee would differ between the two thresholds. Check the one-time entry too.

Fixture previews evaluate the demonstration bundle and subscription offer.
Like the installed quote, a fixture refuses a subtotal below the configured
product minimum or an enabled subscription offer outside its effective
window. Fixture estimates assume a fresh buyer and the demonstration seed.
Installed catalogue changes and buyer-specific eligibility can change the
PostgreSQL quote.

To run the proof without Docker, provision a fresh PostgreSQL 16 cluster
dedicated to this proof, with an empty database owned by the bootstrap login.
Use the PostgreSQL version pinned in the starter's Compose file.
Use a URL for that login with the database explicitly named. The proof uses
the qualified installation, which creates cluster-wide roles. Give the
proof exclusive use of the cluster and discard the cluster after the run.

```sh
./lifecycle mark-disposable --database-url "$PROOF_DATABASE_URL"
./lifecycle proof postgres --database-url "$PROOF_DATABASE_URL" --static-root dist
```

`mark-disposable` writes the starter demonstration marker only to an empty
database. The proof reads that marker as its first SQL statement and refuses
an absent or different marker. It also checks that the marked database is
still empty before installing. The provisioner owns cleanup, including after
a failed or interrupted installation.

`--static-root` is optional with either database setup. Point it at a built
client directory with `index.html` and regular assets. The host serves that
directory, the verdict digests its files, and the build phase reports zero.
With the option omitted, the proof builds its client locally.

The runner spec runs every scenario of the installed catalogue at every width
of the proof file, each with its control run. A store that sells only one-time
purchases leaves out the subscription scenarios, and the report names them. Every run on
the database buys as a guest: subscriptions too, with no sign-in and no code.
The runner fails when the buyer holds an account session. It writes one verdict per run to
`.context/storefront-verdicts/`. The command reads only the verdicts named in
its own run manifest. It prints the build, install, migrate, seed and run times
in milliseconds, the proof and sell-status summaries, and one line per finding.
It exits 0 only when every verdict is as expected. `not_run` is missing evidence,
never a pass. On the pristine starter:

| Scenario | Result |
| --- | --- |
| `lost_response_reload` | `passed` |
| `lost_response_edited_payload` | `passed` |
| `decline_retry` | `passed` |
| `duplicate_submit` | `safety_only` |
| `reload_pending_attempt` | `passed`: the sandbox driver settles the pending attempt through `checkout.paymentSimulate` after the reload |
| `paid_pending_activation` | `not_run`: the driver declares no `activation_pending` |
| `client_action_pending_reload_return` | `not_run`: the driver declares no `settled_after_element_return` |

To prove one scenario again, run
`npm run proof:postgres -- --scenario <id>`; it runs only that scenario's
runner tests, not the specs under `owned/browser/`. A proof file the kit refuses, an
unknown scenario or an unknown option exits 2 with four parts before any Docker call. In
`./lifecycle browser` the proof is its own browser group, which reads the proof
file only when it runs; a refused file stops that group alone.

## Readiness report

`./lifecycle verify --json` reads the installed packages, the served files in
`dist/`, and the newest parseable workspace verdict for each scenario, tier,
configuration, channel and width. The starter checks each retained verdict
against its run manifest and the current build. A newer refusal keeps its slot,
even if an older run passed. If a verdict lacks a unique manifest entry with an
explicit tier and configuration, rerun the matching proof on the current build,
then verify again. Verify leaves the evidence files untouched. Its default input
describes the database-less composition. Pass `--app` to report a different composition. The report
requires verdicts at 320 and 1280 pixels across the declared configurations.
The PostgreSQL proof command exercises only the configuration and widths in the
owned proof file, so a single green proof run can leave required coverage open.
The sell-status line marks purchase continuation proven once both required
tiers qualify. The PostgreSQL pending-activation gap remains in the report.
The sell-status line also appears in the proof summary and the installed
upgrade proof.

## Occupied file upgrade proof

The installed upgrade proof settles a sandbox order on the predecessor. It
compares the keyed order, line and payment records through the owner socket on
the retained database and volume. It reopens the original receipt in a fresh
session immediately after the documented cutover, before the startup replay or
the mounted renewal, care and checkout recovery commands.
The same check refuses the original order and receipt on a separately initialized
empty store and refuses a second paid receipt paired with the original records.
Proof diagnostics carry only step names, exit codes, and reason codes.

## Rehearse a subscription cutover

For a store with scheduled jobs, pin the launch command and its inputs. On a
trusted, immutable candidate build, call `starterArtifacts()` from the host
server module. Save the result with your release record outside the store.
It covers the starter build inputs and the discovered client outputs,
including the owned server output when present. Verify the runtime image
and installed dependencies separately. Keep the approved store ID, job
build ID and required job IDs from the operating schedule.

### Switch only the application host

Use this shorter rehearsal when both databases stay in place. Keep the public
origin, application build, package lock, migration set, store configuration
and provider bindings fixed. Inventory the commerce database, separate saved
cart database if enabled, private object stores, quote keyring, login delivery,
HTTP routes and every scheduled writer. Confirm the replacement can read the
same private resources without the editor or management service. Keep other
stores, preview environments and their service credentials separate.

1. From the trusted full starter build, inspect the client digests and actual
   job composition. Compare them with the approved release and schedule.
   A missing client output, unknown job or unexpected identity stops the switch.

   ```sh
   node --input-type=module -e "import { starterArtifacts } from './host/server.ts'; console.log(JSON.stringify(starterArtifacts()))"
   ./node_modules/.bin/openlup jobs doctor --app ./host/store-jobs.ts --runner-mode http-cron --json
   ```

2. Stage the read-only release record described below. Independently compare
   each mounted database target with its trusted endpoint and database name.
   Check the connected role, database and a store-specific checkpoint. A shared
   SKU or the same database name on two servers cannot identify a store.
3. Fence incoming writes and scheduler deliveries. Drain or stop the old
   processes, reconcile uncertain provider results by their original keys and
   wait for outstanding leases to expire. Never clear a lease to force takeover.
   Start the replacement with the same configuration, private mounts and port.
   For a default configuration with a file-backed quote keyring, use

   ```sh
   npm start -- --managed-cutover-file /run/release.json --database-url-file /run/runtime-url --quote-acceptance-key-file /run/quote-key.json
   ```

4. Probe through the original origin. Resume an interrupted checkout in the
   same tab. After a lost payment response, read the original status before
   any retry. Verify one settlement. Confirm that a persistent PostgreSQL
   session (`public.platform_sessions`) still reads the paid order and saved
   selection after the host switch and stops working after `auth.signOut`.
   The captured login mailbox stays local to a process and its working
   directory, so fresh sign-in uses the replacement host's delivery. Reject
   expired links, a previous login's cart review scope under a new session,
   signed-out sessions and credentials from another store.
5. Check a fresh sale against its prior review. Confirm the scheduler actually
   reaches the authenticated route and one due renewal settles for the agreed
   amount. Replay must leave the next cycle unchanged. Compare the checkpoints
   and record interruption times. Repeat with management offline. If the
   checks fail, keep both writers fenced until outstanding effects are known.
   After any destination write, reconcile against the current databases before
   routing traffic back.

### Verify a scheduled renewal

Check the exact population in the manifest, for example
`subscription-renewal:demo:supplements`. An unmounted job has no cron
route. A mounted job rejects an unauthenticated POST. Configure one
scheduler to call its advertised path.

If a pass returns `busy`, check the matching skipped run's `error` in
`public.platform_job_runs` and the job's `public.platform_job_controls` row.
Wait for lease release or expiry only if you confirm `lease_active`.
For `job_disabled`, `job_paused` or `inactive_driver`, check the intended
schedule and active driver. If no skipped row appears, another worker
may hold the advisory lock.

Compare the latest successful rows for that job in
`public.platform_job_runs` with the due subscription, order and payment.
For one due agreement expect one update and one settlement. On replay
expect no further update or charge. A successful idle pass alone says
nothing about the previous payment.

To check a missed run, declare the store's `max_success_gap_seconds`
constraint on the renewal job. Supply the latest successful finish time
as `observations[instanceKey].lastSuccessAt` in the trusted jobs mount
and run the same doctor command with `--as-of` one full second past the
limit. The check rounds to whole seconds. For a 900-second limit, use a
timestamp 901 seconds after the last success.
Expect `job_constraint_max_gap_exceeded` for that population. An absent
observation leaves the gap unknown. Verify the actual scheduler and
alert destination separately before relying on them.

### Restore checkout on separate databases

Use this checklist when the data must move too. Keep the application build,
configuration and database profile fixed. Start with a rehearsal on disposable
targets. Name the source, target, operator, cutover window and recovery time
limit. A planned move must lose zero accepted obligations.

1. **Inventory first.** Give every populated resource an owner and a disposition.
   Compare the actual installation with the connected-store inventory. Stop if
   any resource or outstanding effect lacks a recovery path.

   | Resource | Action |
   | --- | --- |
   | Commerce database | Transfer the admitted rows together, including bundle prices and components, paid orders, consent, retry keys, renewal groups, method references, frozen cycles, stock, outbox and private notice records. |
   | Account carts | Install the same cart schema on a separate empty database. Move every `starter_account_carts` row with its configuration, customer ID, revision, selection and absolute expiry. Preserve cleared rows. |
   | Documents and private objects | Inventory keys, versions, access, lengths, metadata and checksums. Copy the pinned versions and verify destination bytes and access. |
   | Target installation | Keep target roles, grants, installation key and migration history. Rebuild derived projections before relying on them. |
   | Identity and external authority | Keep the same identity mapping, original quote keyring, payment account, signing keys and provider bindings under their owners. Reissue demo sessions. Preserve the existing browser continuation key. Moving data grants no charging authority. |

2. **Freeze the source.** Stop checkout, account and administrative writes,
   imports, scheduled work, deliveries and callbacks. Buffer incoming events
   durably. Wait out leases and reconcile pending charges, refunds, notices
   and shipments with their owners. Keep the destination closed. Take one
   consistent backup across both databases and objects under that fence.
   Seal the manifest separately and restrict access to all copies.
3. **Restore and compare.** Verify the seal. Use a pristine target with the
   matching release and privacy declaration. Restore the commerce packet,
   carts and objects. Compare all rows, order and settlement counts, amounts
   by currency and status, renewal dates, consent, queue entries and object
   checksums. Use complete refund evidence for the same installation, account,
   provider, capture and cutoff. Missing coverage leaves the balance unknown.
4. **Before serving**, reapply later erasures from the independent request log.
   Recheck campaign retirement against the restored definition and row version.
   Sign in again and check cart expiry and revision conflicts. Resolve each
   discrepancy. Admit one writer per operation. Verify a new paid sale, a
   refund and a due renewal. Repeat their commands and check that each effect
   occurred once. Record downtime, backup age, recovery time, discrepancies,
   provider status and costs.
5. **Practise both returns.** Before the first destination write, stop the
   target and resume only the source. After a destination write, fence both
   sides. Repair the target in place or reconcile and copy every later change
   back before resuming the source. Never replay a stale snapshot over new
   sales or erasures.

The repository rehearsal lives in `tests/postgres/checkoutRecoveryStore.test.ts`
in a platform checkout with Docker. It uses two disposable PostgreSQL
clusters, a private receipt file and synthetic payments. The connected-store
adapter is repository code. The installed portability helpers cover bounded
rows or objects only. Repeat the procedure with your own hosts, writers and
providers before making a recovery commitment.

For a paid order with two renewal schedules, practise restoring it while
only one subscription is active. Run paid activation repair twice on the
target. Check that the first subscription keeps its ID, the other activates
once and both retain the original payment method and consent. Verify one
settlement for the original amount and one payment attempt. Qualify the
target separately before taking new payments. The mixed test card case in
`tests/postgres/neutralStoreOwnedAdapters.test.ts` covers this interruption
with a simulated provider and two databases.

### Restore or upgrade during a cutover

1. Fence writers and workers. Record the last paid order and account checkpoints
   and back up the database, roles and matching application tree. Keep the
   previous tree available. Test restoration on a separate database host.
2. Restore the dump with the logins named in “Back up and restore the database”
   in `node_modules/@openlup/core/docs/guide/upgrade/database-migrations.md`.
   Another login changes an owner and fails the inventory check.
   Verify the inventory with the migration runner and stop on drift.
   Compare the restored checkpoints before writes. Apply the upgrade and migrations. Check each outstanding job lease and reconcile uncertain payments
   with the original provider. Wait for leases to expire before taking over.
3. Start a fresh process with the same immutable layout. For managed CLI
   launches, mount a trusted read-only JSON record outside the store with
   `configuration` (the configuration ID), `storeId`, `buildId`,
   `requiredJobIds` (a non-empty array) and `artifacts` (the saved result).
   Pin `npm start -- --managed-cutover-file /run/release.json --database-url-file /run/runtime-url`
   in the supervisor, adding `--configuration` for a non-default configuration.
   The host checks the record before database composition. Never regenerate
   it at startup. The supervisor must prevent omission of the flag or
   replacement of the record. The check does not verify lease expiry,
   database identity or external scheduler delivery.
   For programmatic launches pass
   `{ dataMode: 'database', cutover: { storeId, buildId, requiredJobIds, artifacts } }`
   as the fourth argument of `createApplication`. Supply the saved values.
   The opt-in check runs before listen. A missing executable job, different
   identity or changed digest stops startup. Run jobs doctor and probe the
   actual scheduler as well. The default CLI does not enable this check.
4. Verify one renewal at the accepted price and replay it. Check the original
   customer login and a new paid sale separately. For each, record the gap
   from the last acknowledged write to the recovered checkpoint (RPO) and
   elapsed time from interruption to first success (RTO).
5. If checks fail, keep traffic fenced and restore the previous matching set.
   Reconcile any post-backup writes before reopening. Avoid down migrations.

## Published product and quote proof

Run `./lifecycle browser browser/catalogue-products.spec.ts` in the extracted
candidate. Each project publishes its own disposable fixture, including a
sibling beyond the first 24 rows. It verifies an image-free listing and a
localized listing with verified media. At phone and desktop widths the spec
reloads the selected SKU, restores its cart and checks the quote against its
gross price and currency. It also checks missing fixture, disconnected reader,
sibling substitution and private attribute controls. The attempted governed
checkout records its own refusal and checks the order count.

## Subscription editor proof

With the selected packages installed and built, run the component recipe:

```sh
npx --no -- playwright test --config playwright.editors.config.ts
```

Synthetic component responses prove UI behavior only. Durable classic, sized and
API editor journeys use the database gate and its
`browser/subscription-journeys.spec.ts` and `browser/subscription-api.spec.ts`
specs. Keep the installed package's refusal and replay behavior in those journeys.

## Frozen execution evidence

The [complete earlier proof record](https://github.com/openlup/openlup/blob/main/docs/platform/history/neutral-store-proof-2026-11-13.md)
retains all dated runs and their original limits. Those results describe their
recorded artifacts and dates. Use the recipe above for a new candidate and
record new outcomes separately.
