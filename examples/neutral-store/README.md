# Neutral store

This starter is an application inside the OpenLup source repository, separate
from its npm workspaces. It combines public package entries with application-owned
configuration, browser pages and a local demonstration host.

Start your application from the [demo store](https://github.com/openlup/demo-store)
or, if your release has one, from its [starter carrier](../../docs/platform/DISTRIBUTION_EVIDENCE.md#released-starter-inputs)
once it holds its manifest and lock.
This starter application includes both one-time and subscription purchases.

Read the [guide](../../packages/core/docs/guide/README.md), follow the small
[npm tutorial](../../packages/core/docs/guide/start/tutorial.md), or prepare an
[independent starter application](../../packages/core/docs/guide/how-to/build/customize-the-starter.md#prepare-the-application).
Use [starter customization](../../packages/core/docs/guide/how-to/build/customize-the-starter.md),
[routes](../../packages/core/docs/guide/reference/starter-routes.md),
[limits](../../packages/core/docs/guide/reference/limits.md) and
[ownership](../../packages/core/docs/guide/concepts/starter-ownership.md) for reader guidance.
The [verification recipe](docs/proof.md) links current checks and archived development evidence.
The [HTTP endpoint catalogue](../../docs/platform/HTTP_ENDPOINTS.md#starter-actions)
links actions to their handlers, host modes and admission conditions.

The headings below preserve existing links to moved guidance.

## Local UI edit loop

`dev.mjs` owns the polling watcher, separate client build and Node host restart.
The database-free preview does not compose native database actions.

## Current candidate

The owned market registry in `owned/market.config.ts` selects `locales` and
`defaultLocale`; supply copy for every configured locale.

The installed native catalogue and account stores use the runtime connection.
The composition root binds guest checkout, sandbox payment and customer
subscription address and lifecycle changes through public native factories. Host and browser
purchase/recovery proofs run on real PostgreSQL in both configurations. `./lifecycle up` installs
the packaged PostgreSQL history and fictional catalogue before starting the UI.
Default extraction retains local tarball pins; released extraction below selects
an exact npm set and supplied lockfile.
Review grants retain the native fixed thirty-day expiry, with no application time seam.
The unchanged required purchase spec must run against installed PostgreSQL;
the default database-less UI host cannot satisfy it. See [proof](docs/proof.md).

## Qualify a provider test account

The qualification command requires a candidate extraction with the optional
provider profile, Node 24.24.0, npm 11.21.3, and the 1Password CLI (`op` on your
PATH). If you already have that extraction, open its directory and run `npm ci`.
To create one, install the source checkout's dependencies with `npm ci`, then
run the following commands from the root of the clean candidate checkout.

```sh
candidate_dir="$(mktemp -d "${TMPDIR:-/tmp}/provider-qualify-XXXXXX")"
revision="$(git rev-parse HEAD)"
version="$(node -p "require('./packages/core/package.json').version")"
npm --prefix . run packages:check -- --out "$candidate_dir/packs" --release-set "$version"
manifest="$candidate_dir/packs/packages-manifest.json"

node --experimental-strip-types --input-type=module --eval "$(cat <<'NODE'
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { readCurrentPackManifest } from './scripts/packages/pack-manifest-input.ts';

const [candidate, revision, manifest] = process.argv.slice(1);
const packs = readCurrentPackManifest(process.cwd(), manifest, revision);
const read = path => JSON.parse(readFileSync(path, 'utf8'));
const { providerQualification, ...app } = read('examples/neutral-store/package.json');
Object.assign(app.dependencies, providerQualification.dependencies);
const sections = ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies'];
for (const section of sections) {
  for (const name of Object.keys(app[section] ?? {})) {
    if (packs.has(name)) app[section][name] = 'file:' + packs.get(name).path;
  }
}
const input = join(candidate, 'input');
mkdirSync(input);
writeFileSync(join(input, 'package.json'), JSON.stringify(app));
execFileSync('npm', ['install', '--package-lock-only', '--ignore-scripts', '--no-audit', '--fund=false'],
  { cwd: input, stdio: 'inherit' });
const path = join(input, 'package-lock.json'), lock = read(path);
for (const section of sections) {
  for (const name of Object.keys(lock.packages[''][section] ?? {})) {
    if (packs.has(name)) lock.packages[''][section][name] = packs.get(name).version;
  }
}
for (const [name, pack] of packs) lock.packages['node_modules/' + name].resolved = 'file:' + pack.path;
writeFileSync(path, JSON.stringify(lock, null, 2) + '\n');
NODE
)" "$candidate_dir" "$revision" "$manifest"

node examples/neutral-store/extract.mjs "$candidate_dir/application" \
  --mode candidate --set-version "$version" --source-revision "$revision" \
  --manifest "$manifest" --lockfile "$candidate_dir/input/package-lock.json" \
  --provider-qualification enabled
cd "$candidate_dir/application"
npm ci
```

Keep the candidate's `packs` directory available for `npm ci`. The generated
opt-in lock is at `$candidate_dir/input/package-lock.json`.

In an interactive terminal, configure the named variable with a private
1Password reference for the test account's secret key. Set `ACCOUNT_ID` to
the expected test account ID and `KEY_ENV` to the variable's name.

```sh
npm run provider:qualify -- --run --test-mode --account "$ACCOUNT_ID" --key-env "$KEY_ENV"
```

Open the local link when prompted and complete the provider challenge within
five minutes. This command qualifies card behavior using synthetic test objects
and writes a transcript with hashed identifiers. Tax qualification runs in a
separate step after the card qualification. The transcript records `tax: not_run`.
If a write has an unknown outcome, use the original operation in the bound test
account to reconcile it. Run the command again only for a new qualification.

## Start from an exact source archive

Start from the [demo store](https://github.com/openlup/demo-store) or use
the starter carrier of your selected release:
`release-inputs/openlup-core-v<version>/` beside this README on the default
branch. Release 0.43.0 and every release from 1.1.0 have a carrier; 1.0.0 and
releases before 0.43.0 do not. Check the carrier on the default branch for
both `manifest.json` and `package-lock.json` before choosing an exact starter
version. Packages can already be on npm while the starter directory still
holds only the upgrade snapshot. The two installation files are committed
after qualification and remain fixed. You can also use the original pair
from the successful registry qualification run's `starter-carrier` artifact
while it is retained. The demo store follows its own version pins.

Fetch the pair from the default-branch path, the qualification artifact, or
the input commit named in a later upgrade page or in the recipe below. Use
the exact pair with the source archive of the release tag. The recipe below is historical. It
selects `openlup-core-v0.43.0`, source commit
`6facc3e72441ade5813397f65ac7edbe34fd1d0f`, and input commit
`87dadb251b27b72a18718b08ac39951dd4f1fdd0`. The exact
[manifest](https://github.com/openlup/openlup/blob/87dadb251b27b72a18718b08ac39951dd4f1fdd0/examples/neutral-store/release-inputs/openlup-core-v0.43.0/manifest.json)
and [lock](https://github.com/openlup/openlup/blob/87dadb251b27b72a18718b08ac39951dd4f1fdd0/examples/neutral-store/release-inputs/openlup-core-v0.43.0/package-lock.json)
are source-only inputs, omitted from extracted applications. See the
[distribution owner](../../docs/platform/DISTRIBUTION_EVIDENCE.md#released-starter-inputs)
for their producer and identity limits. Preserve historical pairs unchanged.
Do not silently replace this released pair with candidate archives.

`extract.mjs` requires Node >=24.22.1 <25 and Git, copies only owned/managed inventory and
materializes `AGENTS.md` and `README.md` through `sourceMappings`. It creates an
independent repository. Released extraction pins the npm set and commits the
supplied lock and `.starter-origin.json`; `npm ci` installs that exact closure.
The matching source archive retains its released bytes, including older docs.

From a new download directory:

```sh
mkdir openlup-0.43.0
cd openlup-0.43.0
curl --fail --location \
  https://github.com/openlup/openlup/archive/6facc3e72441ade5813397f65ac7edbe34fd1d0f.tar.gz \
  --output source.tar.gz
tar -xzf source.tar.gz
curl --fail --location \
  https://raw.githubusercontent.com/openlup/openlup/87dadb251b27b72a18718b08ac39951dd4f1fdd0/examples/neutral-store/release-inputs/openlup-core-v0.43.0/manifest.json \
  --output manifest.json
curl --fail --location \
  https://raw.githubusercontent.com/openlup/openlup/87dadb251b27b72a18718b08ac39951dd4f1fdd0/examples/neutral-store/release-inputs/openlup-core-v0.43.0/package-lock.json \
  --output starter-package-lock.json
node openlup-6facc3e72441ade5813397f65ac7edbe34fd1d0f/examples/neutral-store/extract.mjs ../my-store \
  --mode released --set-version 0.43.0 \
  --source-revision 6facc3e72441ade5813397f65ac7edbe34fd1d0f \
  --manifest manifest.json --lockfile starter-package-lock.json
cd ../my-store
npm ci
./lifecycle up
```

Use Node 24, npm 11.19.0, Git, curl, tar and Docker with Compose and Buildx. Run from a
parent with no `my-store` application; a nonempty target refuses. The lifecycle
installs the packaged PostgreSQL history and fictional catalogue, then serves
`http://127.0.0.1:4319`. It changes only this local demonstration's database.
`./lifecycle down` stops it and preserves data. Keep the passwordless Compose
network isolated. For customization, recovery and the database-free UI preview,
continue with the [reader guide](../../packages/core/docs/guide/how-to/build/customize-the-starter.md).

Expect `.starter-origin.json.mode` to be `released`, with set `0.43.0` and the
source revision above. Extraction checks the input identities; it does not
verify archive origin or npm provenance. Follow the
[adoption identity checks](../../packages/core/docs/guide/start/adopt-from-npm.md#compare-at-first-adoption-and-upgrade)
for those obligations. If download or extraction fails, check the source and
input commits; never regenerate the lock or silently switch to local candidates.

## Contributor candidate workflow

For an upgrade rehearsal, use an extraction created by `extract.mjs` with
`--mode candidate`, the matching set version, source revision, manifest and
qualified lockfile. Keep all three local archives available. In that extraction,
run `npm ci`, then replace `X.Y.Z` with the set version and run
`./lifecycle upgrade --root /path/to/store --to X.Y.Z --candidate "$PWD" --rehearse`.

The temporary copy uses the candidate lock when dependency pins match.
For custom pins, retain the store's npm v3 lock.
The rehearsal resolves the store dependencies with the three candidate records
and checks their paths and SHA-512 identities before running client proof.
If resolution fails, review npm diagnostics and the store pins, then retry with
the complete extraction. The source store stays unchanged.

From this checkout's root, using Node.js >=24.22.1 <25 (pinned 24.24.0) and npm 11.21.3 after installing the
root dependencies and building the packages, run:

```sh
cd examples/neutral-store
npm run build
npm start
```

This serves the database-free UI at `http://127.0.0.1:4319`. Stop with Ctrl-C.
For a different configuration or port, use
`npm start -- --configuration coffee --port 4320`. On macOS and Linux,
`npm run dev` provides the [watched edit loop](../../packages/core/docs/guide/how-to/build/customize-the-starter.md#edit-and-refresh).
`npm run dev` stays database-free. `./lifecycle up` is the one install command
for the local demonstration, including updated product rules.
Subscription price previews explain `host_binding_required` in the active
language and point to `./lifecycle up` for the installed local demonstration.
One-time estimates still work; installed quotes serve both purchase modes.
Known price refusals explain the repair through the allowlist in
`owned/quote-copy.ts`; unknown failures remain generic. Refreshing withholds the
previous price, including when a superseded success arrives after a failure.

For local development, the default extraction and `./lifecycle candidate` preserve
local tarball pins. This legacy workflow lacks the qualified origin and lock
digest required for an upgrade rehearsal. Start at the repository root.

```sh
node examples/neutral-store/extract.mjs ../candidate-store
cd ../candidate-store
./lifecycle candidate "$CORE_ARCHIVE" "$OUTBOX_ARCHIVE" "$PLATFORM_ARCHIVE"
npm ci
```

Successful `./lifecycle candidate` import ends with `next: npm ci`: import prepares
the lockfile; run `npm ci` to install it before starting the application.

Set the three archive variables to full paths of the selected candidate packages
in core, outbox, platform order. The importer checks package names, equal set
versions and SHA-256 identities against the candidate's exact `file:` references.
These inputs do not claim released identity. Do not substitute them silently for
an adopter's selected release. The [artifact boundary](artifacts/README.md)
retains that rule.

## Extraction input contract

For a released package set, run from the matching source tree's root:

```sh
node examples/neutral-store/extract.mjs ../my-store --mode released \
  --set-version <version> --source-revision <full-source-commit> \
  --manifest ./pack-manifest.json --lockfile ./starter-package-lock.json
```

Supply the existing qualification producer's v2 manifest (`schemaVersion: 2`,
`commit`, `packages` with `name`, `version` and `integrity`). This is an explicit expected-integrity input, not a publication
receipt. Its complete package set and revision must match the source inventory.
Every source package must have the selected exact version. LockfileVersion 3
(npm 11's default) and a `packages` map are required. Every map key must already
be canonical: `""` or a `node_modules/<package>` path, optionally nested through
further `node_modules/<package>` segments, with no trailing slash, `.`, `..`,
empty segments, backslashes or percent-encoding. Keys must be unique after
lower-casing.

For every manifest package P, exactly `node_modules/<P>` must exist with version
V, the expected sha512 integrity and the exact public-registry tarball URL for
P@V. The root entry's dependency sections must match the extracted package.json,
including its exact V pins. Every other non-root entry refuses if its key, name,
resolved URL (also URL-decoded) or any dependency, optional-dependency,
peer-dependency or dev-dependency key or value contains `@openlup/` or `%40openlup`,
case-insensitively. Nested and aliased OpenLup copies are forbidden. All non-root
entries must retain public `https://registry.npmjs.org` resolutions without links,
credentials, query strings or fragments. Refusals use `starter_release_*` names.

For another tag, contributors use the existing
[`prepareReleasedStarter` producer](../../scripts/packages/exact-set-qualification.mjs)
and retain its exact manifest/lock bytes under a new per-tag directory. Adopters
use the committed pair rather than constructing a manifest or lock themselves.
Extraction itself performs no install and makes no registry request. It rewrites
the application's package pins, removes the lockfile ignore and creates an initial
Git commit including `package-lock.json` and `.starter-origin.json`, using the local
identity `Starter extraction <starter@localhost>`. This establishes extraction
identity; qualification on the actual public artifacts is separate evidence.

The identity records mode, set version, supplied source revision, lockfile SHA-256
and content SHA-256. The content digest is SHA-256 of UTF-8 JSON containing sorted
`[relativePath, fileSha256]` pairs for every extracted owned/managed file, after
rewrites; it excludes the lockfile, identity file and Git metadata. The revision
must equal `git rev-parse HEAD` for a source checkout (recorded as `verified`);
for an archive it is recorded as `supplied`. HEAD verification alone does not
verify an archive's origin or establish that checkout files are unmodified.

For source that predates released extraction, invoke this newer extractor with
`--source <old-source-tree>/examples/neutral-store --mode reconstructed` and the
same inputs plus `--reason <explanation>`. The output retains that reason and
cannot claim original released-starter provenance. The 0.41.0 to 0.42.0 development
comparison is a labelled reconstruction; a later released pair needs its own proof.
Without release flags, candidate extraction retains the legacy identity,
ignores its generated local lockfile and creates no initial commit.
Both generated identity files stay outside owned/managed upgrade snapshots;
the upgrade CLI installs nothing. These modes do not establish stable-framework
or supported-installation status.

When the manifest declares `managedEditRoutes`, extraction adds one header to
each managed non-JSON file and lists managed JSON in the extracted ownership guide.
The Dockerfile header follows the first `FROM` line and the HTML header follows
the doctype. Extraction refuses unexpected prefixes and CSS files that begin
with a charset declaration.
A manifest without the map uses the original extraction procedure.
The committed released lockfile stays generated and outside upgrade snapshots;
`./lifecycle upgrade --to <version>` updates managed files and `@openlup/*` pins
in `package.json` without changing `package-lock.json` or installing dependencies.
Use `npm ci` on a fresh extraction where `package.json` and `package-lock.json`
already match; after `--to <version>`, run `./lifecycle upgrade --survival` (or
`npm install`) to refresh `package-lock.json` and install the updated set.
The extraction schema marker lives in the source-only extractor,
and schema version 2 is recorded in the generated released identity.

Run the source-only offline identity checks from `examples/neutral-store`:

```sh
npm test -- test/extract.test.ts
```

These fixtures cover canonical lock keys, the exact OpenLup allowlist, forbidden
OpenLup references in other entries, named refusals, Git source verification,
reconstruction and deterministic hashes. For candidate copies, the proof
removes the expected headers and ownership index before comparing every file with
its source. These fixtures make no network request and do not qualify any
released set.

## Run the local application

`compose.yaml` pins PostgreSQL 16 and publishes the application on loopback,
at `http://127.0.0.1:4319` by default. The lifecycle starts its one-shot
installed migration runner and seed before the application container.

To use another free local port, export `OPENLUP_STARTER_PORT=4320` in the shell
that runs `./lifecycle up` and `npm run catalogue:apply`. Use a decimal port
from 1024 to 65535. With the default origin, exclude [ports blocked by Fetch](https://fetch.spec.whatwg.org/#port-blocking).
An unset or empty value uses 4319, even if Compose has a
different value in `.env`. Use a separate application directory,
`COMPOSE_PROJECT_NAME`, and port for each demo, also when they do not run at the
same time.
A configured `publicOrigin` still governs request authority.

Run `./lifecycle up` and `./lifecycle down` from the same directory. The starter
refuses a project that runs the store of another directory. See
[Run the local demonstration](../../packages/core/docs/guide/how-to/build/customize-the-starter.md#run-the-local-demonstration).

## Host origin and local sessions

The default Host authorities are `127.0.0.1:<listening-port>` and
`localhost:<listening-port>`. `StoreConfig.publicOrigin` replaces that selection;
its validation owner is `assertPublicOrigin` in `shared/config.ts`. The demonstration HBA and
loopback-only Compose publication remain separate from origin selection.

The runtime credential file must stay in owner-only configuration. The starter
validates it at start. `./lifecycle up` records the project in the adopter-owned
`.context/compose-project` file. `./lifecycle down` stops that project and
clears the record before this directory can start another project. `npm start`
without `--database-url` is still the UI-only preview with pending bindings.
The native runtime composition binds customer challenge request/redemption,
sign-out, reduced customer profile/subscription-control and owned order reads,
newsletter read/withdraw, and the reduced operator order control-plane view.
Invoice history, owned captured PDF access, operator document summaries and
shipment reads are also bound, alongside authenticated recovery, scheduled sandbox
renewal and private transactional notices. The full account projection remains a
named refusal. Order-address requests require manual review. For order notes,
email correction and access checks, see [operator access and stock](docs/customization.md#check-operator-access-and-stock).
Guest purchase, account and operator order reads have committed source and
real-HTTP proofs. Separate local real-browser evidence passes the unchanged
required journey and recovery checks in both configurations; those browser runs
are not a committed root-job witness.

By default `host/order-mail.ts` writes sign-in messages to
`/application/.context/captured-messages/identity.jsonl` as `node`, mode 0600.
The [opt-in test adapter](docs/ownership.md#email-delivery-and-preview) instead
sends sign-in mail to the approved address.

The native action bindings are `auth.verify`, `auth.callback` and `auth.operator`;
there is no public operator bootstrap. `host/sessions.ts` limits opaque sessions
to one process, one-hour expiry and capacity 1000; restart loses them. Native
stores recheck operator membership and customer ownership on requests.
Cookies are host-only, HttpOnly, SameSite=Lax, scoped to `/api/actions`, and Secure
exactly for a configured HTTPS origin. The local mailbox is a demonstration
transport, not proof of access to a real mailbox.

Create the first operator once with `./lifecycle operator <e-mail>`. It adds the
administrator and the roster entries that notes, holds and support reads need.
Open `/admin`, request a code for that address and read it with
`./lifecycle sign-in-code <e-mail>`. The same command shows a customer's sign-in token.
The sign-in form requires operator OTP; a mail mode without codes shows the token form.
A customer session cannot open the workspace. Retry a failed workspace read
before signing in again. In Dunning, check the attempt and next eligible time.
A missing time needs review. A queued retry still awaits a result.

`composeAdminPortalActions` in `host/admin-composition.ts` takes separate
bindings for retries, return refunds, privacy export approval, erasure,
invitations and staff removal. The [sandbox retry](#recover-one-unpaid-renewal)
is connected when sandbox writes and renewal processing are enabled. The other
writes remain unavailable until connected. To disable a custom action, remove
its binding, restart and reload the
workspace. Check that the corresponding control explains why it is unavailable.
The fixture simulates these integrations.

In Returns, receiving all approved items records a physical receipt. Handle a
short shipment separately. When `owned/fulfillment-adapter.ts` positively
declares `stockAuthority: 'manual'`, `composeNativeBindings` defaults
`decideReturnStock` to the manual [stock owner](host/return-stock.ts), which
reads `receivedCondition` through `public.commerce_return_contents(uuid)` over
the runtime connection without direct table `SELECT` access on
`public.commerce_return_receipts`. On non-manual hosts (provider-owned,
unmarked, or absent adapter seam), `operator.returnDecideStock` stays disabled
and refuses with `return_stock_owner_required`; use the warehouse directly or
mount a custom `decideReturnStock` binding in `owned/host-mount.ts` (or pass
`decideReturnStock` to `composeNativeBindings`). A custom `{ mode: 'manual' }`
mount may omit `readCondition` to use `public.commerce_return_contents(uuid)`,
while a custom stock owner supplies `readCondition` and `decide` to resolve the
original order item to an eligible stock unit and commit the supplied key,
decision and effect together. Replay the same decision and refuse a conflicting
one even after restart. Only intact goods can return to sale. Check the original
key at the warehouse after a lost response. Removing the binding stops new
decisions. Receipts and stock decisions leave refunds and tax unchanged.

In Communications, [inspect message history](docs/message-history.md) and
request one copy of an eligible parcel notice. Shared events remain read-only.
Older clients receive `starter_template_preview_unavailable` or
`starter_outbox_read_only`. Refresh the tab to recheck event status. Never
reset a business event to repeat an email.

A connected `retryDunning` handler must claim the attempt through
`subscription_retry_prepare` with the supplied `prepareKey`. Queue work only
when the owner returns `execute: true`. Reuse the same request for a replay and
never dispatch it twice. Commit the claim before reporting `queued: true`.
The portal checks the preparation receipt and reports an unconfirmed retry
if the claim is missing. Check the owner’s records before trying again.

See [Buyer requests and staff access](docs/support.md) for pending requests,
the restricted history, invitation acceptance and removal. The privacy list
includes open requests and completed erasures.

With `publicOrigin` set, a probe using the ordinary loopback Host receives
`starter_local_host_required`. Lifecycle's internal probe connects privately and
sends the configured Host; any external health probe must also send that Host.

## Customize and upgrade

`owned/store.config.ts`, `owned/copy.ts` and `owned/fragments.ts` own typed
configuration, localized general copy and the named presentation fragments.
Domain inputs include `owned/renewal.config.ts` (account actions, pause presets, cancellation offers and retry
timing) and `owned/quote.config.ts`, composed in `owned/store.config.ts`. Follow
[the business-configuration convention](https://github.com/openlup/openlup/blob/main/packages/core/docs/guide/how-to/build/customize-the-starter.md#keep-business-configuration-owned).

For each seeded product, set `physical.netContent` to a whole-gram mass and
provide its primary `gs1:gtin` identifier. Keep the issuer and GTIN spelling
when [migrating owned physical facts](https://github.com/openlup/openlup/blob/main/packages/core/docs/guide/how-to/build/customize-the-starter.md#set-seeded-product-physical-facts).

After installing dependencies, discover platform and starter settings by goal with
`npm --silent run settings -- list --goal "<goal>"`, validate owned edits offline
with `npm --silent run settings -- check --configuration <id>`, or expose the
same read-only operations over MCP with `npm --silent run settings -- mcp`. See
`node_modules/@openlup/core/docs/guide/how-to/operate/configure-settings.md`.

`./lifecycle verify` and `./lifecycle upgrade` delegate to the installed public
CLI when it exists. They refuse explicitly before that capability is shipped.
They do not replace it with an application-owned upgrade engine. A real
`openlup upgrade apply` preservation witness remains required.

Existing stores keep their draft validator in `owned/catalogue.ts`. To use
installed rules after an upgrade, copy `owned/catalogue-rules.cjs` and
`owned/catalogue-rules.test.cjs` from a fresh extraction of the target starter.
Move your existing content checks into the bundle, run
`node --test owned/catalogue-rules.test.cjs`, then run `./lifecycle up`.

## Check catalogue definitions

After each change, run `npm run typecheck` from the extracted application root.
Run `npm run --silent catalogue:check:source` to check the packs and fixtures in
`owned/catalogue.ts` with their registered content validators.
The installed recipes in `node_modules/@openlup/core/docs/guide/how-to/extend/catalogue-extension.md`
describe the evidence each check supplies.

For a marked demonstration store, follow [Release, price and activate a demo product](../../packages/core/docs/guide/how-to/build/customize-the-starter.md#release-price-and-activate-a-demo-product).
`catalogue:check:source` is offline. `catalogue:apply` signs in a human operator and can write drafts, prices and publications.
After Activation, `catalogue:apply` verifies live prices. Use `npm run catalogue:apply -- --reprice` to review and change them.

### Verify a SKU and a configurable bundle before launch

1. [Check the store profile](#check-a-store-profile-before-proposing-a-change).
   Compare `declaredOffer`, `taxBasis` and `selection` with the intended market.
   `bundles.configured` counts declared cards. `bundles.cards` shows their codes,
   pricing rules and modes after both clients' shared filters. A missing card
   can mean that selection v2 or bundle sales are off. Introductory offers
   hide recurring boxes. These values cannot establish a live price or stock.
2. Stage the physical SKUs and prices. In Settings, check each component's
   current stock after reservations and renewal protection. Check the price
   list, validity, currency, mode and tax basis. Review the
   [Publish readiness checks](../../packages/core/docs/guide/how-to/build/customize-the-starter.md#make-the-store-ready-to-publish)
   for the selected installation. Require fresh approval when the prepared
   candidate or publication head changes.
3. Follow the [configurable box recipe](../../packages/core/docs/guide/how-to/build/bundles.md#sell-a-virtual-bundle).
   Preview activation with `dry_run` on the bundle write port. Have a human
   review the exact composition and target before committing. A draft cannot
   authorize checkout. Activating a box alone adds no storefront card.
4. Before rolling out, quote one SKU and a complete selection in each test
   client. Check the selected units, initial total and renewal amount. Requote
   after a price or composition change. An unavailable combination must stop
   before payment. Keep the accepted order reference for comparison.
5. To stop new sales, deactivate the bundle and withdraw its card. Verify that
   a new order refuses the previous quote. Preserve the original prices, paid
   allocation and renewal terms for servicing. Keep the component supply
   available for existing obligations.

### Read the private demonstration mailbox

In capture mode, use a private terminal in the starter directory to read the newest
valid code or token for the invited administrator.

```sh
./lifecycle sign-in-code operator@example.test
```

Enter only the matching token at the hidden prompt.

Sign-in code issuance is rate-limited to 1 code per minute and 5 codes per hour per
address while the HTTP endpoint always returns `202` to avoid account enumeration.
Reuse an authenticated session or Playwright `storageState` across repeated local runs
so you do not hit the hourly cap.

## Install-only fictional catalogue

`./lifecycle up` calls `installation/install.ts` in a one-shot container before
starting the host. The installed bootstrap obtains a dedicated install connection and
applies one transaction using `owned/demo-seed.ts` and the owned acquisition
registry. The catalogue builder reads the same
`StoreConfig` as the UI: deterministic product/SKU/list/price identifiers and
parameterized catalogue upserts populate `catalog_products`, `catalog_skus`,
`price_lists` and `price_entries`. Repeating installation updates the same rows.
When acquisition is enabled, installation also seeds the introductory
subscription offer. Operators manage catalogue drafts, bundle drafts,
compositions, target prices and activation through native writers.

For a local trial in the standalone tax-inclusive profile, sign in as an
administrator and [schedule a promotion](docs/customization.md#schedule-a-promotion-from-the-operator-panel).
Use **Promotions** to schedule or withdraw the installed introduction or a
separate percentage code for one-time orders. No code is seeded.

The following legacy fixture illustrates an unmanaged row in
`commerce_promotion_definitions` for one redemption. Its `definition.id`
matches the promotion ID and `<country>` stands for the profile’s
`market.country`. The operator panel cannot manage a manually inserted code.

```json
{
  "id": "trial-percent", "name": "Trial", "code": "SAVE10", "status": "active",
  "trigger_type": "coupon_code", "discount_type": "percentage", "discount_value": 10,
  "applies_to_kind": "order_total", "applies_to_payload": { "cart_mode": "one_time" },
  "stacking_rule": "exclusive", "eligibility": {}, "region_availability": ["<country>"],
  "valid_from": "2026-01-01T00:00:00.000Z", "valid_to": "2027-01-01T00:00:00.000Z",
  "promotion_engine_version": "promotion-engine.v1", "benefit_lane": "product",
  "benefit_kind": "percentage", "benefit_value_bps": 1000, "benefit_value_minor": null,
  "v2_mirror_of": null, "redemption_limit_global": 1, "redemption_limit_per_customer": null
}
```

Submit `promoCodes: ["SAVE10"]` with the same cart to `offer.validate` and
`checkout.create`. Use the returned `quoteAcceptance` and `expectedTotal`.
A valid quote does not reserve the last use. The order transaction reserves it.
Inspect the original order and its claim before retrying. Use **Withdraw now**
for a scheduled code. Only the installation owner should deactivate an
unmanaged fixture. Never delete existing claims or reuse a promotion ID for a new cap.


The bootstrap must mark a newly created demonstration database with database
comment `openlup-neutral-store-demo-v1`. The applier reads that marker from
PostgreSQL, checks both login and current role against the dedicated install
identity, refuses either runtime identity and closes the connection after its
transaction. It never marks an arbitrary existing database as a demo.
A `test_store` configuration has its own comment, `openlup-store-v1:test_store:<id>`.
`starter_installation_binding_required`, `starter_seed_runtime_role_forbidden`,
`starter_seed_install_role_required` and
`starter_seed_demonstration_database_required` name the refusal boundaries.
The missing-binding refusal applies only when the installed migration API is absent.
The complete history uses explicit `qualified-v2` / `installer-managed` selection.
PostgreSQL and the one-shot installer share the Unix socket. The application
uses the project’s read-only runtime credential bind. The database port stays
unpublished. TCP admits the runtime and publication roles using separate
credentials. Keep this Compose configuration in the local demonstration.
An existing unmarked database fails closed before role or schema changes. Only
a successful database creation in that invocation can set the marker. An
interruption between creation and marking deliberately leaves a refused database.

The install writes one product document per catalogue product, with a `variants`
list shared by checkout and the editors. Each variant carries its SKU identity,
physical trade-item facts, demand per unit and exclusions; sizes share the same
catalogue product. Both readers verify the selected SKU against the current
product document. The install also supplies exact physical SKU facts and identifiers. It writes the configured
`subscription_minimum_base_units`, `subscription_sized_intro_phase` and the
demonstration subject fixture to `commerce_settings`. The public native stock
writer records the configured fictional observations. Clients are not seeded.
Subscription renewal terms, term lines and method states belong to the native
purchase path and must never be hand-written by this application. After the
catalogue seed, purchase uses zero hand-written business rows. This data step
is not a schema installer, price editor, promotion engine or customer import.

## Published storefront products

The native host adds active `classic` publication SKUs after the seeded
catalogue. Keep the `?sku=` selection in product links to reopen the same
variant. The cart and the server quote use that exact SKU and quantity.
The [reader guide](../../packages/core/docs/guide/how-to/build/customize-the-starter.md#show-published-products-in-the-starter)
covers public copy and copied storefront pages. See [starter limits](docs/limits.md#published-catalogue-and-quote)
for shared capacity, document schemas and governed checkout.

## Customer subscription editors

The host mounts `subscription.preview`, `subscription.command` and
`subscription.catalog` under the existing customer session. Preview/apply receive
`{ request: <package request> }`; the session supplies actor/client identity and
the `Idempotency-Key` header supplies command identity. The account response adds
the narrow `subscriptionEditors` projection, including stored composition
constraint, offer version, frozen line amounts and edit eligibility. This is
separate from the still-unavailable full account projection. The host checks the
selected offer again under its transaction's subscription lock before pricing.

From an installed store, sign in and open **Edit package** on one active agreement
before its cutoff. Compare the current and proposed items, cadence, price and
first affected renewal. For a choice box, each group keeps its own count. A
two-plus-four box accepts two substitutions in the first group and still needs
four units in the second. Review again after a price, template or renewal date change. A
refused or unconfirmed save is never a success message. Reload the account to
check the selected agreement and leave other agreements and paid orders intact.

For grouped edits, `packageEdit.shipping` reports the current and proposed
delivery amounts already included in the recurring totals. An absent breakdown
means shipping was not itemized. For net-fixed boxes the preview is before
destination tax. The renewal calculates tax on its own lines, so even an
equal-price swap can change rounding. The original refund uses paid allocations.

For an existing copied client, compare `owned/client/src/account.tsx` with
[the current account block](templates/owned-client/unit/src/account.tsx).
Port the conditional `editPackage` link and its localized label. Use the
selected subscription ID and the existing managed classic or sized route.
Keep merchant changes. To withdraw access, remove the link and unmount the
editor bindings while preserving command receipts and renewal workers.

Seven exact commands are API-only: `swap_base_line`, `add_addon`,
`remove_addon`, `update_addon_quantity`, `update_base_mix`, `update_plan_length`
and `update_portion`. There are no portal controls for them. Demand-driven
plan-length and portion resizing refuse with
`starter_subscription_resize_unconfigured`. The classic package form supports
eligible extras through the whole-package command. Classic and size-aware
cadence choices preserve explicit counts. If the new cadence requires a different
quantity, adjust it before reviewing. A size-aware catalogue refresh starts from
the latest saved package if another edit changed its version. See the [named limits](../../packages/core/docs/guide/reference/limits.md).

`owned/subscription-editing.ts` builds the typed neutral values carried by
`StoreConfig.subscriptionEditing`: minimums, bounds, plan choices, sizes,
cadences, portion identifiers/factors and seeded subject facts. The fixture's
explicit current-empty exclusions override inherited exclusions. Candidate,
preview and apply read that installed fixture; the apply port locks its row and
compares exact snapshots on the same transaction connection. It also rereads
all selected SKU catalogue facts through the shared document reader and compares
them in canonical UUID order with sorted exclusion keys. Catalogue rows remain
read-only and unlocked; this comparison does not serialize concurrent catalogue
publication (the named publication-fence limit). There is no need-entry form. Classic candidates use active subscription
SKUs with the configured product role. The demonstration has no separate
classic exclusion facts.

`host/editor-mail.ts` exports `composeSizedPaidEmailNote`, compatible with the
paid-email handler's `describeParcel` callback. It composes quantities and exact
physical identities from the frozen order and the renewal cycle's frozen
cadence. Unprovable facts omit the note. The mounted renewal command below runs the
paid-email handler through `host/paid-mail.ts` with this callback. Proven sized
renewal parcel notes appear in its private captured receipts when the stored
subscription binding is sized at send time. Classic bindings and acquisition
receipts omit the note.

For a quick check after a build, run
`npx --no -- playwright test -c playwright.editors.config.ts -g 'bundle compares'`.
This checks a synthetic response, including a refused quote and a lost reply.
Native subscription purchase materializes its editable lines and price context.
Existing subscriptions without that template refuse with
`starter_subscription_template_unavailable`; there is no fallback read or
fixture backfill. See [editor proof](docs/proof.md#subscription-editor-proof).

## Neutral inputs and local transport

Both fictional catalogues use the ISO test currency `XTS`, fictional country
`ZZ` and timezone `UTC`. Amounts are illustrative test units, with no exchange,
pricing, tax or jurisdiction claim. Polish and English remain UI content; money
formatting uses the selected locale ID directly.

Direct host startup reads its options from flags. Pass
`--configuration <id>`, `--port <number>` and `--listen <address>` after `npm start --`.
The port defaults to 4319 and accepts the full range from 1024 to 65535.
Pass `--port 0` on a database-less loopback host to let the OS choose a free port.
The listen address defaults to 127.0.0.1 and also accepts 0.0.0.0. Unknown/duplicate flags,
missing values, invalid ports/addresses and unknown configurations refuse by name.

Pass `--data-mode fixture` to preview scripted states and optionally set the
initial state with `--fixture-default-state <state-id>`. To expose the fixture
host with `--listen 0.0.0.0`, also pass `--allow-fixture-non-loopback`. See the
[fixture preview recipe](docs/proof.md#fixture-preview).

Compose passes the container listen/port flags and publishes only host loopback.
Lifecycle accepts the optional configuration flag for `up`; the same selected ID
reaches the one-shot installer through arguments and the child host through a
stdin Compose command override.
The documented no-flag `./lifecycle up` remains the one-command target.

## Operator support roster and catalogue authoring

`host/operator-composition.ts` passes the activated human principal as
`operatorRef`. The native customer support read additionally checks
`platform_communication_operators(principal_id, active)`; the database owner
owns that roster. Installation cannot seed it before the human principal exists.

The separate `operator.support` receipt queue in `host/admin-composition.ts`
requires active admin access and does not consult the communication roster.
The roster grants neither human membership nor sign-in authority. The host
checks active native human membership on every request **before** the support action. A roster row alone admits no request;
no session, customer sessions, inactive human members and supplied actor IDs
cannot become operators. Do not seed this table during installation: the human
principal does not yet exist. Native `customer_support_read_failed` intentionally
hides the SQL cause; the UI names the roster prerequisite without asserting that
every read failure means not provisioned. No second authority is built here.

#### Commerce operator roster for hold and release admission

Require active `admin` membership and no `platform_control_operators` row of any
state; distributors do not qualify. The resolver never inserts this row. Never
delete the Commerce row: withdraw access by revoking the human membership through
the identity owner instead. `commerce_order_holds.created_by` uses ON DELETE SET
NULL; deleting the row would make a human `fulfillment_exception` hold appear
system-created and eligible for automatic release. This existing hazard is
reported, not repaired. The starter resolves this roster before every hold or
release command and replay.

With the runtime connection, operator customer search/detail and bundle
list/detail/commands plus catalogue draft list/detail/create/revise/abandon are
composed. Bundle commands and catalogue draft writes are restricted to a native
human admin session, rechecked per request; actor identity and command
key come only from the accepted host context. `owned/catalogue.ts` owns the
fictional authoring type. The support port is constructed per request for that
operator and closed in `finally`, including failed reads; it has no operator cache.

Drafts stay separate from the storefront. For an active bundle, match its
composition and price to an [enabled storefront card](docs/customization.md#offer-a-virtual-bundle).
Recheck the server quote and component stock before accepting an order.

## Acquisition and unbound operator actions

With the runtime connection, acquisition.submit is a public durable write through
the native acquisition case port and an install-seeded fictional location choice.
Only email, application
consent and the choice are collected; names are not stored. The owned registry
in `owned/acquisition-addresses.ts` follows the acquisition migration's
owner-loaded opaque reference contract in
`packages/platform/sql/20260816140000_acquisition_case_foundation.sql:16-17`.
It is applied only in the marked demo
installation, never by the runtime host. Conflicting registry data fails install
loudly. Replace this fictional registry and its onboarding for a customer environment.

## Guest purchase and later sign-in

The native recovery port issues 256-bit tokens and stores only SHA-256 hashes.
Initial-checkout, reminder and signed-in recovery continuation expires 24 hours
after order creation. Expiry-notice recovery ends 30 days after creation.
Operator issuance revokes earlier checkout links and caps authority at the earlier
of issuance plus 24 hours or creation plus 30 days; payment-case rotation is
separate. Indexed hash lookup makes no constant-time guarantee.

The committed continuity proof consists of the source continuity test and the
clean-index root proof, which needs only npm ci and the three-package build,
without a starter build or browser. A real-browser second-submit check was
confirmed in a local run that is not part of the committed suite.

## Native quote and acquisition composition

The native host uses the installed quote engine with current catalogue documents,
exact price-list entries, a canonical subscription policy and native promotion
reads. Catalogue, builder, cart and checkout projections read `offer.validate` on the
native host. Failed refreshes withhold the previous money. The local preview
estimator remains available only for explicit database-less one-time estimates
and configuration characterization; it delegates unit arithmetic to the package. The install seed
retains compatibility mode-price entries for every seeded SKU and adds or forward-rotates the subscription
policy revision, current shared product-document pointers, physical trade-item facts and one standalone
acquisition definition. Forward policy rotation requires strictly advancing both `revisionNo` and
`effectiveFrom`; conflicting policy, document or promotion initialization refuses and rolls back.

`owned/quote.config.ts` supplies neutral acquisition rates, effective dates,
document identity and graduation cadence. Product physical facts remain owned
catalogue data. `owned/store.config.ts` sets shipping to 640 minor units and the
free-delivery threshold to 1,000 minor units in both demonstrations. The native
quote evaluates product payable after product discounts; equality is free.
Renewals retain the accepted shipping agreement and freeze each cycle's calculated
amount. Current configuration cannot reprice a retained agreement.
The second-delivery display uses the retained quote's list basis and configured
promise through the package adjustment engine.

The browser explicitly declares `subscription-acquisition.v1`. Unsupported
subscription callers receive `acquisition_terms_capability_required` before
contact, order or payment effects. A private host keyring file may be supplied
with `--quote-acceptance-key-file`; it contains the existing helper's `current`
and optional `previous` keys, each at least 32 characters. Keep it outside served
assets and browser configuration; never commit it. Customer environments supply
their own keys. In the demonstration Compose installation, the application
container checks the existing database demonstration marker, creates a private
`.context/quote-acceptance-keyring.json` with mode 0600 if absent, and passes its
path to the host. Restarting the same container reuses the file. `down` followed
by `up` recreates the container and generates a new key; unsubmitted old quotes
then require refresh. The key is generated at runtime, never in the image.
A host started without the key-file flag refuses subscription quotes with
`starter_quote_acceptance_key_required`; one-time checkout still works.
Acceptance binds the request, money,
policy, second promise and delivery terms. An equivalent refresh keeps the
customer's reviewed token, payable amount and original deadline. Changed terms
or an expired deadline require fresh review and consent.
After an uncertain checkout response, an unchanged retry under the same command
key returns the saved order and, while it is unpaid, a further continuation
token. A refreshed acceptance for the same stored terms is the same purchase;
changed details are refused, never applied. `checkout.continuation` resumes or
abandons that order by its key. The managed checkout page runs on
`createPurchaseContinuation` through `shared/storefront-bindings.ts`: it keeps
one key per purchase in tab storage, across reloads and changed details, and
repeats a create whose answer was lost once by itself. Changed details send
nothing; the page shows `starter_checkout_changed` and a panel offers to pay or
cancel the earlier order. It starts a new key only after that order is closed
or no order can still arrive, or the buyer explicitly starts a different
purchase, which it offers whenever an answer names the earlier order as not
payable. An expired order keeps the key. Other forms prepare a fresh key when the input changes or the
buyer starts a new action. The server still validates acceptance before any new
draft is admitted.

Before enabling governed quote issuance, verify the compatible v1 reader and
checkout controller on every serving and replay replica and each rollback
image. Prove key and purpose isolation for the reference BFF, or deploy the
compatible reader to it and every other verifier in the shared domain. The
reference BFF continues to accept only incumbent quotes. Verify current and
previous key overlap, cross-replica verification and exact receipt replay.
For rollback, stop issuance across the fleet first. Keep both readers, the
controller and key overlap until the last issued seal expires, up to the
existing 72-hour token lifetime. Keep exact pending and completed receipt
replay available after that window.

The local predecessor seam loads the package eligibility and transactional
admission factories. Missing exports refuse admission by name. All mounted checkout modes use the
transaction adapter; acquisition terms never reach a direct lower-level writer. Alias evidence cannot grant a customer session or
account reads. The host freezes the installed retained-renewal contract in the
server quote: original mode-price units and full line evidence, the second-delivery
amount/rate/basis, configured minimum and graduation cadence, and the accepted shipping agreement.
Acceptance binds those promise values; observation timestamps are not promise
identity. The full retained evidence is excluded from the browser projection.
After sandbox capture, the installed purchase-renewal writer records those terms
before activation. Missing or inconsistent retained evidence refuses creation
with `starter_quote_refresh_required`. This composition does not itself qualify later renewal or invoicing.

Purchase and sign-in share `purchase.inputLimits.email`, capped at 160 characters
by configuration validation. Both demonstrations use 160. Longer purchase e-mails
receive `starter_email_invalid` before contact resolution. Checkout and subscription
address changes share the configured phone and postal-code limits; configuration
cannot exceed the native destination bounds. Browser fields use those same limits.

The owned `subscriptionOffers` input defines subscription cadences, defaults and
per-SKU quantity rules; `offer.cadenceDays` is a derived UI projection. Configured
days are whole numbers from 1 through 3660, using `MAX_CADENCE_DAYS` from
`@openlup/core/subscription/limits`. The original `@openlup/core/subscription` export remains available. Apply the complete native migration catalogue,
including `20261122190000_subscription_cadence_bound.sql`, before using longer cadences.
Checkout admits at most 50 selected lines and
99 units per line within the configured total. Stock and seeded unit prices fit
PostgreSQL integers; each offered mode must have a positive seeded unit price.
Tax legal-basis text is at most 200 characters and the shared legal revision is
trimmed, nonempty text of at most 64 characters. Configuration rejects values
outside these native boundaries before composition.

Replayed checkout uses its saved quote and compares the complete request binding;
current observation times cannot silently alter its draft fingerprint. Renewal
registration uses original quote line prices rather than allocated paid prices.
Order UUID matching and the native response spelling remain unchanged.

## Recovery admission and private capture

The capture is a developer mailbox with no real recipients. Rendered messages
stay under the git-ignored `.context/captured-messages` directory. Operator and
scheduled notices share [NoticeArtifactV1](host/notice-artifact.ts), with one
version, kind discriminator and validating reader/writer through private capture. The filename is the SHA-256 of the message key; permissions
are 0700 for the directory and 0600 for each file. Publication uses an exclusive
temporary file, file sync, exclusive link and directory sync, followed by
committed readback. Identical writes reuse the artifact; differing or corrupt
material refuses. A later claim must refuse a missing artifact and cannot
regenerate its bearer. Preserve these private files separately when moving a
store; database transfer alone does not preserve them.

### Edit a US account phone

For a US market, [the owned account policy](owned/acquisition-policy.ts)
accepts ten local digits or the same number prefixed with +1. The account
editor saves the normalized international number. The other demo markets use
the same United States format. Upgrades preserve the store's fixed `customerAccountPolicy`.
To opt into market selection, export `accountPolicyForMarket(country)` from
`owned/acquisition-policy.ts` and return a complete policy for each country.
Shipping destinations have separate validation.
Saved addresses in the shipped policy take a ZIP code (10001 or 10001-1234) and
a ten-digit phone, and the account page says so.

### Finish a paid sandbox subscription

With runtime database access, run
`./lifecycle activation-gaps --configuration supplements` for the selected profile.
If `truncated` is true, repeat the command with `--cursor` and the returned
`nextCursor`. Pages reflect live state. Restart the scan to catch earlier changes.
Use the CLI repair only when `nextAction` is `repair-activation`.

For a grouped purchase, open the order in `/admin`. Review the first payment,
up to 20 recent payment events, each cadence and its paid line numbers and quantities.
The timeline records operator requests. Check the current group status for the
outcome. The latest failed attempt can include a database error code.
Connected-store transfer does not cover the internal order notes used for
this history. Retain the source database when planning a transfer.

A Commerce operator can use **Retry pending groups**. The host checks the
accepted purchase and original payment before registration. Registered groups
resume from their saved terms. Active groups keep their subscription IDs.
If the reply is lost, reopen the order and retry only if it still offers repair.
The paid positions and payment events remain visible after repair.
If the original payment scope no longer matches, the order is read-only for
group activation. A dispute or an unallocated provider refund blocks retries.
After a full refund, unresolved groups still show the original paid positions.
Both retry and hold are unavailable for a fully refunded order.
Escalate these cases, missing evidence or unavailable methods with the order ID,
cadence and blocker. Never submit another checkout to repair activation.

**Hold for refund** permanently blocks activation of the selected pending group,
including after a delayed payment event. Confirm its paid positions first. Send
the order ID, cadence and positions to the refund operator for separate settlement.
The hold sends no payment request. A group stays in `refund_required`
until the operator closes it, even when its balance has reached zero.
[Check the refund and tax correction](docs/customization.md#reconcile-a-refund-against-the-original-order)
before closing the group.
Reopen the customer's order history to verify the same group states.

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
provider. Route a refusal to the merchant for review. Only the opt-in test job can check a newly enrolled
temporary decline. Inspect `saleReviews` for current facts. Historical exceptions can already be resolved.
The report shows the first 100 rows per list. If `truncated` is true, inspect
the remaining records with the operator. Never charge, refund or restock
from this report alone.

If `checkout.read` reports `paid` with `activationPending: true`, keep the
same order and follow [Repair a paid sandbox subscription](../../packages/core/docs/guide/concepts/checkout.md#repair-a-paid-sandbox-subscription).
The [activation handler](host/acquisition-predecessors.ts) reuses the accepted
quote and recorded payment. The operator command `./lifecycle repair-activation`
exits with 0 for completion, 1 for a pending attachment and 2 for a refusal or
error. Status reads leave activation unchanged.

### Scheduled sandbox renewal checkpoint

The installer and public configuration share [the owned renewal configuration
object](owned/renewal.config.ts). Structurally unready renewal invocations do not
claim renewals. Returned batches record actual checked, updated, failure and
deferred counts. An invocation that throws without a batch result marks counts
unavailable; it does not guess partial progress. The native ledger's lease
range is 60–3600 seconds; unsupported values refuse before any claim.

[Sandbox composition](host/renewal-sandbox.ts) uses frozen renewal money and the
current server-owned method. A retry begins an attempt on the original intent,
persists a simulator observation and reads that exact attempt before handing
source evidence to the native recovery owner. An ambiguous prepared attempt is
read again after restart and never dispatched again. This is local simulation;
it does not qualify a real payment method or provider.

The opt-in [card provider server composition](host/provider-portable.ts) shows the native
provider rail with the complete catalogue. The host selects and authenticates
its payment ingress and method setup, then passes the returned subscription
ports to its single native binding. It preserves frozen money, method authority,
prepared-attempt replay and attributed dunning. The starter does not select it;
its real-payment actions retain their unconfigured refusals. Offline
PostgreSQL proof does not activate a provider or qualify a live account.

The account response adds a narrow `renewal` projection from owned action,
payment, alignment and frozen/retained charge facts. Charge dates are distinct
from promised arrival; unavailable arrival promises remain explicitly unavailable.
Effective address outcomes come from the owning native event. Other rich account
sections keep their existing refusal.

For a failed renewal, ask for the **Renewal reference** shown on the customer's
subscription. Open **Dunning & Failed Renewals** in the operator panel and match
that reference and the customer's email. The list includes unpaid renewals
without a dunning case. Use the page controls for older entries. For a US
net-fixed renewal, manual handling is the default. There is no operator retry
button. The optional test job can check a newly enrolled temporary refusal. If an attempt is pending
or its outcome is uncertain, reconcile that exact attempt with the provider
before taking any further action. Never initiate a second payment to test it.
The list shows **Payment under review** while a prepared attempt awaits its
outcome. It shows **Review required** with the decision's reconcile cause, such
as `failure_evidence_inconsistent` or `attempt_history_gap`, when the recorded
evidence about an earlier attempt is late, contradictory or incomplete. The
buyer's recovery link then sends the buyer to support and starts no payment.

The default US test profile cannot reuse its tax calculation for a retry. The
calculation expires after one hour. Even the shortest retry delay starts
one hour after refusal. The pending tax transaction belongs to the original
calculation. A replacement quote cannot be substituted in place. Changing the retry schedule cannot unlock collection.

For a separately enrolled test renewal, inspect the account, the operator
list or the original purchase with
`./lifecycle order-evidence <order-uuid> --configuration supplements`. An agent can read `saleReviews` in that JSON
or `sale` on an authenticated `operator.dunningList` item. Match the obligation
and revision. Only the scheduled job may verify payment and tax. If the
payment was received, check the tax posting and never collect again.
After a restart run the same authorized job with the same storage. Keep
the original payment and calculation history. See the platform guide
under **Check a declined US renewal** for the test profile and rollback.

Use the original renewal reference to reconcile the provider account, attempt,
currency, authorized amount, destination and tax calculation. Verify the actual
capture time with the provider. A timestamp adjusted for tax posting cannot
prove timely capture. Escalate a late success or missing evidence for payment
and tax review. A changed amount or authorization requires applicable new
confirmation before any charge. The starter has no automatic path for that case.

For a stock, delivery or tax block, check availability, the prior delivery or
the calculation respectively. A deferral before an operation exists appears
only in the worker result. A customer may need to confirm payment or update a
saved method. A final refusal stops retries on the refused method. For an
eligible temporary decline, the date is the earliest possible attempt. The
worker rechecks eligibility. A changed retry cadence does not grant consent
or rewrite the current schedule.

Install the ordered SQL through `20261219231801_subscription_retry_decision`
before updating this host. The projection uses existing receipts and verified
outcomes. It sends no messages and enables no new provider or collection path.

### Recover one unpaid renewal

1. In a disposable sandbox, enable renewal processing (`enabled: true`) in
   [the owned renewal configuration](owned/renewal.config.ts). By default,
   `sandbox.initial` is `'declined'` and `sandbox.retry` is `'succeeded'` so local
   rehearsals exercise decline and retry recovery; set `sandbox.initial` to
   `'succeeded'` alongside `enabled: true` when testing passing initial sandbox
   renewals.
   Restart the host and schedule the [renewal pass](#private-paid-order-receipts)
   for the same configuration. The three entries in `retryBackoffHours` are
   delays after consecutive failures. With database policy authority, the
   worker and screens use the installed `subscription_retry_schedule`. The
   recorded next eligible time includes any quarantine. The starter hides
   that date when the simulator cannot use the frozen authorization, payer
   or current method evidence. A missing payer reference is allowed.
   Unavailable methods leave retry slots open for other orders.
   A change to the method or its evidence before preparation blocks the
   stale request. After preparation, dispatch uses the evidence recorded
   on that attempt.
2. Open the private recovery link from the [care pass](../../packages/core/docs/guide/how-to/build/customize-the-starter.md#run-a-bounded-background-pass)
   and sign in as the buyer. Check the subscription, order, amount, failures
   and next eligible time. Confirming requests one retry on that order and
   may bring the attempt forward. An expired link needs a fresh notice.
   If a method is unavailable, use trusted setup for this agreement or contact
   support. Changing an account default does not authorize an unpaid renewal.
3. In **Dunning & Failed Renewals**, match the renewal reference. **Retry
   renewal** submits the displayed attempt on a due gross sandbox renewal.
   The server rechecks the mandate and stock, commits the preparation and
   readback lease, then dispatches only if it won. If stock evidence or
   the lease expires while waiting on locks, the server rolls back the
   attempt. The preparation receipt uses `operator-dunning:<principal>:<obligation>:<sequence>`. Custom handlers
   retain `operator-dunning:<obligation>:<sequence>`. Customer confirmation
   and the scheduled job use the same obligation.
4. Refresh after another renewal pass. While the payment is pending, check
   the existing attempt even if the request lost its reply. Run the renewal
   command with `--diagnostics` for the worker's next step. A prepared retry
   never dispatches again. A confirmed capture settles the original order,
   which the paid fulfillment handler can hand off once. This demonstration
   does not send a parcel. With a connected payment provider the same job
   cancels the earlier payments of the renewal before each retry. See the
   [limits](../../packages/core/docs/guide/reference/limits.md#failed-renewals-with-a-payment-provider).

The [notice binder](host/lifecycle-notices.ts) renders copy for every
configured locale through the separately owned private capture module and M04 receipt owner.
It preserves one artifact and frozen token expiry per native notice command;
access-grant references contain the native token UUID. The [mounted care command](../../packages/core/docs/guide/how-to/build/customize-the-starter.md#run-a-bounded-background-pass) uses this binder. No parallel
subscription-notice outbox handler is registered. The separate paid-order
handler below does not dispatch subscription notices. Signed opt-out retains its separate pending binding. The care command also selects native reminders, at-risk warnings and operator escalation with owned timing and caps; it activates no other retention planner.

A payment retry and a message retry have separate clocks. A temporary delivery
failure reschedules only the message. Before binding a repair link and again
before sending, the worker checks the lease and current case. It skips a stale
failure or exhaustion alert after payment, cancellation or a newer attempt.
A case has one exhaustion notice. A later failed replacement cannot reuse it.
The host omits a native retry date when payment requires customer action or the
installed database lacks `subscription_retry_decision`. If a pending failure
message no longer matches the saved body, binding fails before transport.
Check the case and delivery receipt before handling an expired lease. Once a
transport accepts a message it cannot be recalled. Keep its idempotency key
when reconciling a lost reply. Recovery uses one confirmation per case, subject
to the existing recipient policy and freshness window.

### Reconcile failed renewals

This optional read uses the [settlement reader](../../packages/core/docs/guide/concepts/orders.md#read-a-bounded-settlement-report).
In the server options to `composeNativeBindings`, supply `recoveryReporting`
with a dedicated read-only `pool` for the same installation and a trusted
`scope` containing the installation, provider, mode and provider account.
For a local simulation use `{ installation: 'demo', provider: 'sandbox', mode: 'test' }`.
The host owns the pool. In addition to settlement reads, grant that reporting
role read access to retry obligations, receipts and dunning cases, execution
of `subscription_retry_decision` and `SELECT (id, payment_id)` on
`public.payment_provider_states`. Include the corresponding rows in its read
policy for that table, `payment_provider_attempts` and
`payment_provider_attempt_evidence`. Keep reporting access separate from the
storefront role. Ensure row-level policies permit this role to read all settlement
evidence for the installation. A filtered result can conceal a refund. Test the
role against a known refunded order before using the report.

As an administrator call `operator.dunningList` with
`{ "includeRecovery": true, "page": 1, "pageSize": 25 }`. If you receive
`starter_recovery_reporting_required`, configure the reporting pool first.
For `starter_recovery_report_unavailable`, check its access and retry the
read. Omit `includeRecovery` to keep the ordinary work list.

- Use `recovery.totalCount` to page through all original retry obligations.
  The work list has a separate count and includes earlier preflight blocks.
  Match each `obligationId` to one renewal reference and one order.
- Compare `recovery.pageTotals` with the returned `recovery.obligations` by
  first failure cause, settlement channel, currency and state. A webhook cause
  comes from the verified, processed event for the original failed attempt.
  Missing or mismatched evidence leaves the cause `unclassified`. A later
  attempt or settlement does not change the first failure cause. Amounts are
  decimal strings in minor units. Age starts at the first decline. Each page
  reads one snapshot of at most 100 obligations. Refresh by replacing that page.
  This is offset paging. Concurrent changes may duplicate or omit obligations
  across pages. Do not sum pages during writes. Use a stable reporting snapshot
  for a complete reconciliation and verify unique IDs against the count.
- `outstanding` and `exhausted` are unpaid. Exhaustion stops automatic attempts
  and can still accept a late payment. Keep paused and cancelled cases separate.
  `unresolved` includes attempts under review, missing cases and payments outside
  the configured scope. Check the original order before acting.
- Count only `recovered` and `operator_assisted` as observed payments in the
  configured scope. The latter requires a successful recovery linked to the
  exact operator retry preparation. The starter cannot identify offline
  write-offs or attribute a payment to a particular email. A later refund
  leaves the original amount visible. `refundedMinor` and `afterRefundMinor`
  stay null when any balance in the group lacks consistent evidence.

### Private paid-order receipts

The [background worker](docs/ownership.md#background-worker) writes these receipts while the store runs.
Its renewal job mounts the package’s paid-order email
handler through [the paid-mail host](host/paid-mail.ts). For one pass by hand, with the recorded project and selected configuration, run
`docker compose --project-name "$(cat .context/compose-project)" exec -T application ./lifecycle renewal --configuration "$CONFIGURATION"`.
The pass handles `commerce.order.paid.email` and selected
[post-purchase notices](host/post-purchase-mail.ts).
The Core vocabulary includes the sibling `commerce.settlement.settled` fact.
It stays pending without a handler or message record and cannot block the paid
receipt even when it sorts first on the same order aggregate. This uses the
known-type claim policy; no host override, acknowledgement or dormant seed is added.
For a paid order with a resolvable contact and its emitted paid-mail event, the
pass produces one [private receipt record](host/paid-mail-artifact.ts) under
`.context/captured-messages`. It reads the order's contact, frozen lines and
catalogue/discount/charged totals from the installed native tables. Replay and
reclaimed events reuse the original record. This local default needs no provider.
See [email delivery and preview](docs/ownership.md#email-delivery-and-preview)
for the optional single-recipient test route and producer inventory.

Subject and summary labels live in the per-locale `paid` values in
[owned notice copy](owned/renewal-copy.ts). Locale selection uses the same
`renewal.notices.locale` and `countryLocales` as subscription notice copy.
Copy for every configured locale must be complete and nonempty. The paid receipt
port refuses unrelated methods with `starter_paid_mail_method_not_selected`.

## Subscription care candidate

The command invokes finite auto-resume, drains the native notice dispatcher and
runs winback only. The [background worker](docs/ownership.md#background-worker) repeats it. It creates no HTTP endpoint. A session lock and the
native job ledger exclude another care invocation. Message bodies and bounded
run outcomes are private files in `.context/captured-messages`; native delivery
receipts retain idempotency. The default uses private capture. See
[subscription care ownership](docs/ownership.md#subscription-care-ownership)
for preview steps, timing settings, receipt keys and the single-recipient
test route. Operator escalation
uses active native critical-notification recipients and a narrow binder containing
only the notification, template and case references. Recipient provisioning remains
the existing native operator capability, never a starter seed or a customer action.

Captured reminders link to the localized account with the owned subscription
selected. At-risk links also open its payment section. Sign-in preserves that
local account destination and rechecks ownership. Captured winback links open the
localized account, where a cancelled subscription requires the same reactivation
confirmation. The account displays the native recorded winback status, refusal
and delivery reference, including `consent_missing`.

From this application directory, with the selected package set installed, run
`./lifecycle browser`. It reads the selections from `browser-groups.mjs`. Each
group gets a fresh pair of throwaway PostgreSQL 16 databases with the public
qualified installation and owned demo catalogue, plus two restricted hosts.
The eleven groups include subscription care, portal, recovery extension, payment
retry and the storefront proof. One group combines operator operations, returns
portal and shipment operations. Another combines payment guidance, account
preferences, embedded browser and billing profiles. Two pending-attempt groups
advance the status re-read's gaps on the page clock. The catalogue products group
and the remainder each get a seeded template database for journeys that clone it. The storefront
proof group installs one database and host, for the configuration that
`owned/storefront-proof.json` names; see [the storefront proof](docs/proof.md#storefront-proof). They run every test selected by `playwright.database.config.ts` once,
with one worker. The command
creates both the UI-origin file and the private
`.context/care-browser/fixtures.json` required only by the database subscription
care group. The default preview browser command excludes that group. It tears down
only its own hosts and containers; database storage is temporary. Docker, Node >=24.22.1 <25,
Chromium and the application dependencies are prerequisites. Captures and fixture
connections stay in private `.context/care-browser` files. Traces, screenshots and
video are off. Fixture clocks adjust timestamps in these synthetic databases;
subscriptions and payment cases are created through their native purchase and
renewal commands. Separate operator/document proof recipes retain their own
fixtures and scope. The candidate changes below retain the local-preview release boundary.

### Checkout and account candidate changes

The account now edits first name, last name and phone through the installed
account mutation port. Email remains read-only. Failed saves keep the draft;
profile replay returns current state. The demonstration phone policy accepts
ten local digits, or the number with +1. These values in `owned/acquisition-policy.ts` make no
real-market claim. Current invoice entries offer a correction request with
reason, requested fields and optional note. The response acknowledges a stored
account event visible to staff for review. The invoice and payment stay unchanged.
Retrying the same request with the original key returns the same reference.

Owned pending orders offer signed-in recovery. The native actor entry selects
the exact order or initial declaration and supplies the account/fresh-checkout
fallback. It sends no mail and preserves earlier checkout links. Operator
order detail offers copy or queued email, expiry and refusal results. Eligible
expired one-time orders must match a fresh native quote before a link is issued. Its native
issuer deliberately revokes earlier checkout links and caps the new link at
issuance plus 24 hours or order creation plus 30 days, whichever comes first.
The communications operator
roster documented above is also required for this command. Queued email is not
a delivery claim.

`host/paid-mail.ts` composes the native job lease, first/final wave producer,
canonical expiry and initial-checkout sweeps, reconciliation and the existing
outbox handlers. Private messages reuse the atomic local capture protocol.
Preview [checkout reminder rules](docs/ownership.md#checkout-reminders) with
`./lifecycle checkout-recovery --configuration supplements --preview`. Draft
marketing stays disabled. When a first wave is configured, only a confirmed
send in the selected profile qualifies the final wave.
Checkout expiry links inspect the source and recovery lineage. Live pending-order
links support original-order sandbox continuation payment. Dedicated token pay,
exact cookie-authorized inline retry and the embedded-browser buyer-link control
are bound to native sandbox execution. The scheduled mail pass never mints a cookie.

Run the candidate portal journeys with `./lifecycle browser
browser/acquisition.spec.ts --grep 'portal '`, or include them in the complete
`./lifecycle browser` recipe. Both configurations and languages run on real
PostgreSQL with one worker and traces, screenshots and video off. No production,
provider or release activation is included.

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

## Inspect a purchase and follow up

In the managed `/admin` workspace, search Orders by order number, ID, source
reference or customer email. The matching count covers the filtered list.
Attention, holds, readiness and payment issues describe the displayed page.
CSV uses the same filters and order across pages in one database snapshot.
Narrow the search if more than 5,000 orders match. If a page fails to load,
use **Retry** to read that page again with the same filters.

Inspect an order to see its buyer, accepted bundle components and one-time
items, recurring groups, payments, returns and parcel history when available.
Compare the accepted items with the order line totals. Activation describes
the purchase. Subscription shows the current state, with a scheduled next
cycle only for active subscriptions. An order cycle can be the first paid
cycle. Check the payment intent status for settlement. The drawer separately
shows the latest captured and indeterminate events when available, even
when settlement is still pending.

The buyer link opens recent orders and subscriptions. Consent is unknown
when the host has no evidence. Order and customer links use `?order=<uuid>`
and `?customer=<uuid>` and require an operator session. Links to the support,
shipment, return and invoice tools prefill the reference for review.

Internal notes stay in the operator timeline. Marking a note customer-visible
records a visibility choice only. It sends no message. After an action,
verify its result and the refreshed order before starting the next one.

## Unpaid cancellation and manual refund records

In the installed starter, open `/admin`, inspect an order and review the order
number, amount and effects. Enter a reason and confirm. Cancel the review to
leave the order untouched. **Record completed external refund** records the
whole order as refunded only after reimbursement elsewhere. It moves no money,
sends no refund email and creates no fiscal reversal. The database-free
preview leaves both transitions disabled.

If you lose the reply after placing or releasing a hold, cancelling an order
or recording a refund, retry that decision in the drawer. Reopen the order to
verify its status and timeline before making another change. Missing Commerce
access leaves order details readable and disables changes, including notes.
To roll back the UI, restore the previous managed build. Keep the audit rows
and verify any completed decisions in the order history.

Each command and replay rechecks the human admin and resolves the existing Commerce
operator row. Caller identities, missing confirmation, invalid reasons, stale
order status and conflicting commands refuse. Reasons use the package's trimmed
1–2,000 character contract. Native durable receipts own replay. The two formerly
unavailable actions are bound; physical-return, tracking and account limits stay separately
listed until their own complete bindings exist.

## Sandbox token payment and exact continuation

The continuation codec purpose-derives its signing key from the private
keyring root supplied by `--quote-acceptance-key-file`. This composition uses
the native order UUID for the opaque checkout journey. The owned
`embeddedCheckoutBrowserMarkers` constant in `owned/quote-copy.ts` contains
presentation hints only.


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

## Check a store profile before proposing a change

Run `node host/capabilities.ts supplements --json` in the installed application.
In a skeleton run `node _managed/host/capabilities.ts supplements --json`.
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
blocks scheduling. Gross V2 checkout defaults to the sandbox. One non-US
test profile can instead pair a one-time box with one loose unit. Bind
`grossBoxPayment` on the native host to its installation and test card
account. A proposal alone cannot verify the account or the installed SQL.
Renewal and recovery describe
scheduled work on retained agreements. A net renewal defaults to manual recovery.

Use `renewalStock.operation` to investigate a shortage. In the native operator
portal, open Settings and compare the latest warehouse sync with the last
check of the waiting cycle. A stale feed needs a new observation. A missing
waiting list means that the host has no report. Only an empty first page
with zero total cases confirms there are no waiting cycles.

Read `customerAccount.routes` for each locale. Check the client declaration
in `owned/storefront-proof.json`. If the report returns
`starter_client_declaration_invalid`, follow its repair instructions for
`host.client` and rerun the command. In a generated React client the next renewal
card lives in `owned/client/src/account.tsx`. Keep the existing renewal facts,
cutoff and action handlers when adding a local component. For managed routes
use the owned configuration and copy. A renewal date is not a delivery promise.

Check `activeReschedule` for the active subscription policy. Its `file` points
to `owned/renewal.config.ts` in a full starter and `owned/store.config.ts` in a
skeleton. Check `supportContact` for a missing profile binding. The report never displays the
address. A configured address cannot prove message delivery. For an identity
refusal sign in as the owner. For a stale agreement reload before confirming.
For unavailable integrations verify the host binding with its owner.
Rerun the command in the installed app after editing. Check both an eligible
and a blocked action and read the result after refresh. A saved report cannot
establish current eligibility.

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
only supports literal thresholds in the starter's `inputs` object.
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
