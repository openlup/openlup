# Customize the starter store

Requires starter 1.4.0 or later; check `.starter-origin.json`.

Change the starter's identity, presentation and offer rules in your application.
Start with owned configuration and fragments. Own the client when the change
reaches a page's structure or workflow. To create a new store from a description,
[start it from a brief](../../start/store-from-a-brief.md).

## Prepare the application

Do not assemble the store from the packages. From the folder that will hold
the store, run:

```sh
npx @openlup/platform create my-store
```

The command downloads the starter of the release you run, extracts it into its
own Git repository and installs the packages from the release lockfile. It then
prints the start command and the addresses of the shop, the customer panel and
the operator panel. The directory must be new or empty. A release becomes
available here some time after npm; until then the command names the newest
release it can create, for use with `--release`.

Use Node >=24.22.1 <25 (pinned 24.24.0), npm 11.21.3, Git, tar and a running Docker daemon with
Compose and Buildx. Check `docker compose version`, `docker buildx version`
and `docker version` from the same shell. Check free disk space for the
images and a writable npm cache. If the default cache is unavailable, choose
a private writable directory with `npm_config_cache`.

Open the new application directory. Follow its `AGENTS.md`. To start with your own
brand, products and prices, [write a brief](../../start/store-from-a-brief.md) and use
it for the first start. To work from the example store instead, change the
example products and brand in `owned/`. Check the selected profile before
the first local purchase. Run `./lifecycle up --configuration supplements`
for a database-backed store. Use `npm run dev` for layout preview only.
For structural UI changes, start with [your own client](own-the-client.md).
You do not need to extract another store to change an existing one.

The database-login, project-record, and lifecycle settings steps in this
guide apply to starters extracted from this release or later. For the 1.1.0
demo store, follow its README.

In a starter extracted from a release after 1.4.0, `./lifecycle origin` prints
the starter version the store was extracted from, read from
`.starter-origin.json`. An upgraded store still reports its extraction version.

### Create the store by hand

Use this alternative when you cannot run the command. For the version you
chose, use its release source archive together with the
original `manifest.json` and `package-lock.json`. Find the pair on the
default branch under `examples/neutral-store/release-inputs/openlup-core-v<version>/`
or in the retained `starter-carrier` artifact from the successful registry
qualification run. See [adopting from npm](../../start/adopt-from-npm.md#select-the-packages)
for the checks that extraction and `npm ci` run. If you start from the demo
store, follow its README and check the package versions in its lockfile.

Follow the [released starter instructions](https://github.com/openlup/openlup/blob/openlup-core-v1.26.0/examples/neutral-store/README.md#start-from-an-exact-source-archive)
for the source archive, manifest and lock. Choose one supported version for
all three inputs. If an input is missing, choose a complete release or wait
for its qualification inputs. Review the [adoption identity checks](../../start/adopt-from-npm.md#compare-at-first-adoption-and-upgrade)
before running downloaded code. Configure your Git author before your first
personal commit.

### Historical extraction example

For the historical **0.43.0 starter recipe** below, use Node 24, npm 11.19.0,
Git, curl and tar. Start in a directory with no application named `my-store`.
The extractor refuses a nonempty destination.

This historical recipe selects the 0.43.0 source commit
`6facc3e72441ade5813397f65ac7edbe34fd1d0f` and the manifest/lock pair from input commit
`87dadb251b27b72a18718b08ac39951dd4f1fdd0`. The inputs were added after the release;
they are ordinary public source files, not release assets. Keep the pair and
source revision together. No author checkout, workspace install or package
packing is needed.

Use the [repository's released-starter entry](https://github.com/openlup/openlup/blob/openlup-core-v1.26.0/examples/neutral-store/README.md#start-from-an-exact-source-archive)
for the download commands in `examples/neutral-store/README.md`, under “Start
from an exact source archive”. Those commands download the exact source archive
and both inputs at the commits above. In the download directory, after unpacking
the archive, run:

```sh
node openlup-6facc3e72441ade5813397f65ac7edbe34fd1d0f/examples/neutral-store/extract.mjs ../my-store \
  --mode released --set-version 0.43.0 \
  --source-revision 6facc3e72441ade5813397f65ac7edbe34fd1d0f \
  --manifest manifest.json --lockfile starter-package-lock.json
cd ../my-store
npm ci
```

The extractor copies only owned and managed files, materializes `AGENTS.md` and
creates an independent Git repository with an initial commit. It pins the exact
npm set and commits the supplied lock unchanged. `.starter-origin.json` must
record `mode: released`, `setVersion: 0.43.0` and the source revision above;
archive revision verification is recorded as `supplied`. Extraction checks the
manifest revision, complete package set, npm integrities and lock root, but does
not verify archive origin or package provenance. Follow the
[adoption identity checks](../../start/adopt-from-npm.md#compare-at-first-adoption-and-upgrade)
for those separate obligations.

The release preflight also uses candidate extraction with retained, complete
local packs verified by their manifest and SHA-256/SHA-512 digests. That mode
admits local resolutions only for the verified set entries and records
`candidate, local digest-verified`; it does not weaken the released recipe
above or establish published provenance.

A mismatch refuses with `starter_release_*`; a nonempty destination refuses
with `starter_extract_directory_not_empty`. Stop and check the selected source
and input pair. Do not silently replace them with local tarballs, regenerate the
lock or switch to candidate mode. The source archive and installed 0.43.0 docs
retain their original instructions; use this recipe for acquiring this pair.
Local candidates belong to the source starter README's separate contributor
workflow; they do not replace these released inputs.

## Run the local demonstration

For a database-backed demonstration, install Docker with Compose and Buildx and run from
the prepared application directory:

```sh
./lifecycle up
```

This builds the image, starts PostgreSQL, applies the packaged migration history
and fictional seed, then serves the application at `http://127.0.0.1:4319`.
To use another owned configuration, pass `--configuration <id>` at the first
install and at each later start. One database serves one demo.
To use another free local port, export `OPENLUP_STARTER_PORT=4320` in the shell
that runs `./lifecycle up` and `npm run catalogue:apply`. Use a decimal port
from 1024 to 65535. With the default origin, exclude [ports blocked by Fetch](https://fetch.spec.whatwg.org/#port-blocking).
An unset or empty value uses 4319. A port in
`.env` does not configure either lifecycle command. Use a separate application
directory, `COMPOSE_PROJECT_NAME`, and port for each demo.
A configured `publicOrigin` still governs request authority.

The runtime credential file must stay in owner-only configuration. The starter
validates it at start. The adopter-owned `compose-project` file under
`.context` reserves the selected project for this directory. To switch projects, run
`./lifecycle down` for the recorded project to clear the record, then start
the new project. From a running application's directory, load the recorded
name before running the local Compose commands below.

```sh
PROJECT=$( (cd .context && cat compose-project) 2>/dev/null) && [ -n "$PROJECT" ] ||
  { printf '%s\n' 'Run ./lifecycle up first.' >&2; exit 1; }
```

Use `./lifecycle up --json` for the final installation report on stdout. Progress
goes to stderr. The report lists adopter packs as `installed` or `unchanged`.
On a refusal, `packs: []` means there is no confirmed install report. The SQL
transaction may already have committed.
Use `./lifecycle refusals` or `./lifecycle refusals --json` to look up remedies.
Restore a missing rules bundle before rerunning the
[pack installation recipe](../extend/catalogue-extension.md#install-a-pack-in-the-starter).
For a disposable demonstration with damaged storage, see
[Reset an interrupted first install](#reset-an-interrupted-first-install).
`./lifecycle down` stops the project while preserving its data.
[`./lifecycle backup` and `./lifecycle restore`](../../upgrade/database-migrations.md#back-up-and-restore-the-starter)
keep a copy of the data and bring it back. Use the demo’s
Compose file for local operation only.
Use fictional contacts and `.test` addresses. A healthy configuration response
does not establish a completed purchase; read the [starter limits](../../reference/limits.md).

For a database-free presentation preview, run:

```sh
npm run build
node --experimental-strip-types host/server.ts
```

This host does not compose the database-backed actions. Pass `--configuration`
and `--port` to select your configuration and listener; the [host CLI](https://github.com/openlup/openlup/blob/openlup-core-v1.26.0/examples/neutral-store/host/server.ts)
owns their defaults. Stop with Ctrl-C before reusing the port. Use the
[edit loop](#edit-and-refresh) while changing the presentation.

### Keep local stores separate

Give each store its own directory, `COMPOSE_PROJECT_NAME` and free port.
`npx @openlup/platform create` writes a separate name to `.env`. In another store,
add the line yourself before the first start, and keep it. Do not add a new name
to a store that has data: it would start with an empty database.

One project holds the containers and the data of one store directory. If the
containers of the project were started from another directory that still holds a
store, `up`, `down`, `operator`, `sign-in-code`, `jobs`, `backup` and `restore`
refuse with `starter_runtime_project_other_store` and name that directory. This also happens
when the shell still exports the name of another store. An exported name wins over
the file. Unset it before you work in another store.

If you copy a store's directory for a second store, then in the copy, before its
first start, change the name in `.env` and delete `.context`. To continue the same
store in a new directory, stop its containers first, with `./lifecycle down` in
the old directory or with the command that the refusal prints. Both keep the data.

After `down`, the starter can't tell to which directory the volumes belong.
Before you use a name again, look for it in `docker volume ls`.

While a lifecycle command runs, a second one in the same directory is refused.
Let the first command finish, then repeat the second. After an interruption,
retry from the same directory.

`./lifecycle down` keeps the volumes, and the next `./lifecycle up` in the same
project uses them again. This also applies to a store that an earlier starter
created, whether it runs or is stopped during the upgrade.

Except for the case below, keep the `volumes` entries in `compose.yaml`
unchanged. If the settings of an existing volume differ, Compose asks
`Recreate (data will be lost)?`. Answer no and restore the earlier entries.

Do not name another database volume in a Compose override. The installer would
update the volume that the override names, but the application starts from
`compose.yaml` and uses the original one. `up` refuses this with
`starter_compose_storage_unsupported` before it changes anything, and names both
volumes. Other application settings in an override, such as `ports`, have no
effect.

An earlier starter did not refuse, so your orders can be in either volume. Delete
neither. If the store is running and shows your orders, this command prints the
volume or directory that holds them. Set `PROJECT` to the store's Compose project
name:

```sh
: "${PROJECT:?Set PROJECT to the existing Compose project name}"
docker inspect --format \
  '{{range .Mounts}}{{if eq .Destination "/var/lib/postgresql/data"}}{{or .Name .Source}}{{end}}{{end}}' \
  "$(docker compose --project-name "$PROJECT" ps --quiet database)"
```

Then make both use this volume, and run `./lifecycle up`:

- **The volume of the override:** in `compose.yaml`, change the `database:` line
  under the top-level `volumes`, the last one in the file, as shown below. Use the
  volume name from the refusal. Then remove the volume and any mount of it from the
  override. Keep the changed line after every upgrade.

  ```yaml
  volumes:
    database: { external: true, name: volume-from-the-refusal }
  ```

  If the override mounts a directory instead of a volume, put that mount in place
  of `database:/var/lib/postgresql/data` in `compose.yaml`.
- **The volume of `compose.yaml`:** remove the volume and any mount of it from the
  override.

If the store is stopped or does not show your orders, back up both volumes and
take the first way. If your orders are not there, undo it and take the second.
Neither way deletes a volume, but `up` can create an empty store in a volume that
has none.

## Database login

Before stopping the application, save its existing Compose project name,
active configuration ID, and listener port. Follow the
[adjacent-release starter upgrade](../../upgrade/README.md#starter-upgrade-order)
and reconcile locally changed Compose or installation files. Set `PROJECT`,
`CONFIGURATION`, and `PORT` to the saved values. From the application directory,
run the updated lifecycle to provision the runtime credential on the existing
database volume:

```sh
: "${PROJECT:?Set PROJECT to the existing Compose project name}"
: "${CONFIGURATION:?Set CONFIGURATION to the active configuration ID}"
: "${PORT:?Set PORT to the active listener port}"
COMPOSE_PROJECT_NAME="$PROJECT" OPENLUP_STARTER_PORT="$PORT" \
  ./lifecycle up --configuration "$CONFIGURATION"
```

Verify application health. If startup reports a credential-source problem,
restore access to the private project credential and rerun the same command.
Run connected settings and the local renewal, care, and checkout recovery jobs
through the recorded project.

### Rotate the runtime credential

Use an exclusive maintenance window. Set `CONFIGURATION` and `PORT` to the
active configuration ID and listener port. For a default installation, use
`supplements` and `4319`. Run these commands from the application directory.

```sh
PROJECT=$( (cd .context && cat compose-project) 2>/dev/null) && [ -n "$PROJECT" ] ||
  { printf '%s\n' 'Run ./lifecycle up first.' >&2; exit 1; }
: "${CONFIGURATION:?Set CONFIGURATION to the active configuration ID}"
: "${PORT:?Set PORT to the active listener port}"
COMPOSE_PROJECT_NAME="$PROJECT" OPENLUP_STARTER_PORT="$PORT" ./lifecycle down &&
  rm -- "$HOME/.local/state/openlup/neutral-store/$PROJECT/runtime-password" &&
  COMPOSE_PROJECT_NAME="$PROJECT" OPENLUP_STARTER_PORT="$PORT" \
    ./lifecycle up --configuration "$CONFIGURATION"
```

Verify application health and a fresh database read. If startup fails after
updating the database, retry with the updated starter and the same volume.

### Recover a stale database lock

If startup reports that the PostgreSQL lock is held, keep the data volume.
A server can still own it even when it gives no answer. During an exclusive
maintenance window, disable anything that could start a container on that volume.
Set `VOLUME` to the exact name in the refusal. Use
`docker ps --filter "volume=$VOLUME"` to identify all running owners, including
paused containers. Unpause any paused owner, then stop every owner normally
where possible. A normal shutdown clears the lock. If shutdown was unclean and the lock remains, set
`DATABASE_IMAGE` to the PostgreSQL image configured for the project. Run:

```sh
: "${VOLUME:?Set VOLUME to the reported data volume name}"
: "${DATABASE_IMAGE:?Set DATABASE_IMAGE to the PostgreSQL image for this project}"
docker volume inspect "$VOLUME" >/dev/null || exit 1
OWNERS=$(docker ps --quiet --filter "volume=$VOLUME") || exit 1
if [ -n "$OWNERS" ]; then
  printf '%s\n' "A running container still mounts $VOLUME. Stop it before recovering the lock." >&2
  exit 1
fi
docker run --rm --network none \
  --mount "type=volume,source=$VOLUME,target=/var/lib/postgresql/data" \
  --entrypoint /bin/sh "$DATABASE_IMAGE" -ec '
    if ! test -f "$PGDATA/postmaster.pid" || test -L "$PGDATA/postmaster.pid"; then exit 1; fi
    archive=$(mktemp "$PGDATA/.postmaster.pid.stale.XXXXXX")
    mv -- "$PGDATA/postmaster.pid" "$archive"
  '
```

The command archives only the stale lock. Retry `./lifecycle up` for the same
project, configuration, port, and volume. PostgreSQL replays its own recovery.

## Choose the store mode

Set `mode` in each configuration in `owned/store.config.ts`:

| `mode` | Use it for | Database marker |
| --- | --- | --- |
| `demo` | A local demonstration with fictional data | One demo marker, shared by all demo configurations |
| `test_store` | A separate store that takes no real payment | One marker for each configuration ID |
| `live` | Not available in this version. Startup refuses with `store_live_not_available`. | None |

A [store from a brief](../../start/store-from-a-brief.md) has its own marker in
both modes. That marker also carries a digest of the products, prices, stock,
plans and market, so such a store never shares a database.

The marker is the comment of the database. Only the local installer writes it,
when it creates the database. The host, the scheduled commands, the operator
commands, connected settings and the installer compare it with the configuration
before any other database statement. A difference stops the command with
`store_marker_missing` or `store_mode_mismatch`. Use the database that belongs to
the configuration. Do not edit the comment, and do not change `mode` to match a
database.

A demo database cannot become a test store. After a change from `demo` to
`test_store`, start under a separate Compose project name, or
[reset the disposable demo](#reset-an-interrupted-first-install). A restored
database keeps its comment only with `pg_restore --create`, which uses the original
database name. After any other restore the store refuses the database.

In a `test_store`:

- Each page and each e-mail starts with "Test store. No real payment is taken."
  in the language of the page or message. Each response asks search engines not
  to index it. A page without an explicit `<body>` tag is refused.
- The payment simulator is the only payment method. An adapter in
  `ownedPaymentAdapters` or `providerBindings.paymentAdapter`, or
  `paymentRailMode: 'live'`, is refused with `payment_test_key_required`. The same
  rule applies to `mode: 'demo'`.
- `publicOrigin` needs HTTPS unless it is a loopback address.
  `purchase.taxExclusive.mode` must be `test`.
- `features.acquisition` must be `false`, because the fictional address list
  belongs to a demo.
- `./lifecycle proof postgres` creates its own database. It refuses
  `--database-url` and `--target-url`. `./lifecycle browser` works only with
  `demo` configurations.

A local `test_store` from `./lifecycle up` is disposable. It uses the same seed
as the demo, and its stock rows still use the `starter-demo:` source key.

These checks prevent mistakes. They are not a security boundary against someone
who can edit the application, own the database or change the process environment.
These routes stay unchecked:

- `npm run settings`, the packaged `openlup` command, with an address that you type
- a host that you write around `composeNativeBindings` or `createApplication`
- a payment adapter that such code passes directly to `composeNativeBindings` or
  `runScheduledRenewal`

With `npm run dev` and an owned client, the client's own development server sends
the pages. The host cannot add the sign there.

### Keep a store from an earlier release

A configuration with `legal.demoOnly: true` and no `mode` keeps working. The host
and the scheduled, operator and settings commands print one line that starts with
`warning:` when the database has no marker, or when the store mounts a payment
adapter. With `./lifecycle up`, read it in the log of the application container.
The store is warned, not protected.

Set `mode: 'demo'` and remove `legal.demoOnly` only when the local installer
created the database and no payment adapter is mounted. The checks are then
strict. This version has no supported move for other stores. A configuration
with both fields is refused.

## Reset an interrupted first install

An interruption after database creation but before its demonstration marker is
written leaves an unmarked database. Startup refuses with
`starter_seed_demonstration_database_required` rather than adopting it. For a
`test_store` the code is `store_marker_missing`.
From its application directory, set `PROJECT` to the exact name selected for
the failed startup. Read the project record if it exists.

`./lifecycle down` recognises another store only while that store has containers.
After a `down` in that store, these commands can delete its volumes without a
refusal. Make sure that the name belongs to this directory before you run them:

```sh
: "${PROJECT:?Set PROJECT to the project name of the failed startup}" &&
  COMPOSE_PROJECT_NAME="$PROJECT" ./lifecycle down &&
  docker compose --project-name "$PROJECT" down --volumes &&
  COMPOSE_PROJECT_NAME="$PROJECT" ./lifecycle up
```

If `./lifecycle down` refuses, the commands stop there. Do not remove the volumes
yourself: the project can belong to another store. The volume removal destroys
all data in that demonstration project. A fresh startup creates and marks a new
demonstration database. Use this procedure only with the owner's approval for a
disposable demonstration, including when correction of an invalid seed issuer
changes its retained digest.

## Change the currency or country

Prices and orders in a local demonstration keep the currency they were
created with. A changed `market.currency` or `market.country` does not match
that database, so `./lifecycle up` stops during installation. A new currency
usually reports `starter_price_seed_conflict`. A new country can report another
installation error. Set the product
prices, shipping and tax inputs for the new market first. Then follow
[Reset an interrupted first install](#reset-an-interrupted-first-install) to
create the database again. The reset deletes all demonstration customers and
orders. Choose the market before you enter data that you want to keep.

## Edit and refresh

From the root of your extracted application, with dependencies prepared, run:

```sh
node --experimental-strip-types dev.mjs
```

The local edit loop runs on macOS and Linux. Edit configuration, fragments or
`client/style.css`, wait for a successful client build or host restart, then
refresh the browser manually. If the terminal reports an error, resolve it and
wait for the host to listen before refreshing. With the starter's `build` and
`start` package scripts, restart the host after a configuration edit and rebuild the client
after a fragment edit. Changes to public media need a manual refresh; they are
not watched. The watcher polls even while idle. A restart loses process-local
sessions, and client and configuration changes do not reload atomically.

## Set seeded product physical facts

In `owned/store.config.ts`, set each seeded product's `physical` field to its
original gram weight and primary unit identifier.

```ts
import type { CatalogQuantity } from '@openlup/core/catalog';

const physical = {
  netContent: { dimension: 'mass', unit: 'openlup:g', unscaled: '250', scale: 0 } satisfies CatalogQuantity,
  primaryUnitIdentifier: { scheme: 'gs1:gtin', issuer: 'demo', value: '0000000000017' },
};
```

Use a decimal digit string for `unscaled`, from `'1'` through `'2147483647'`,
with no leading zero. Supply a valid GTIN check digit and keep all authored
digits, including leading zeros. The issuer must contain 1 to 240 UTF-16
code units with no surrounding whitespace, NUL or unpaired surrogate.
In `owned/subscription-editing.ts`, use the same gram range as a number for
each editor catalogue `physicalSize`.

Both physical-fact findings identify the affected SKU as Subject.

During upgrade, replace a pristine `owned/store.config.ts` with the candidate
copy. In a customized file, convert each old `netWeightG`, `unitGtin` and
`issuer` in place using the shape above. Keep the weight, GTIN digits and
issuer exactly as authored where the values satisfy the new domain. The
installer projects these inputs into the existing product documents, so an
unchanged entry can replay against the retained document.

For `OPENLUP_E_STARTER_PRODUCT_PHYSICAL_INVALID`, migrate the relevant entry
and correct its values from verified facts. If correcting the issuer changes
a retained digest, see [Reset an interrupted first install](#reset-an-interrupted-first-install)
for an owner-approved rebuild of that disposable demo in the same Compose
project. The procedure removes all data in the demo volume. For
`OPENLUP_E_STARTER_SYNTHETIC_PHYSICAL_SIZE_INVALID`, correct the named SKU's
`physicalSize` from the verified whole-gram size. Restart and recheck
`/api/config` after either repair.

## Make the store ready to publish

Run `./lifecycle up` for the marked demo. The installer preserves its base
prices and closes the exact old explicit subscription entries, retaining their
history. On a fresh demo, it seeds the bases and the subscription policy.
Checkout derives the same subscription unit prices from that policy. The
installer also installs the one-time bundle and tries to register the starter
catalogue watchdog control-plane principal. The database-backed host starts
the promotion claim sweep and watchdog in the background. It continues serving
requests when either job is unavailable. Allow the initial pair to finish
before trying Publish.

A fresh marked demo passes Publish readiness when both jobs provide current
evidence. A price refusal on a retained demo can mask a sweep or watchdog
refusal. Recheck after repairing the price list.

This recipe is for a configuration from an earlier release, with
`legal.demoOnly: true`. A configuration with `mode` does not start on an unmarked
database. For an unmarked installation, the owner can register the non-human watchdog
principal from the installed starter using the authenticated installer
`psql` connection. Set `configuration` to the owned configuration ID.

```sh
configuration=coffee
if principal_id="$(node --input-type=module -e '
  import { selectConfiguration } from "./owned/store.config.ts";
  import { catalogueWatchdogPrincipalId } from "./host/catalogue-readiness-jobs.ts";
  process.stdout.write(catalogueWatchdogPrincipalId(selectConfiguration(process.argv[1])));
' "$configuration")"; then
psql -X -v ON_ERROR_STOP=1 -v principal_id="$principal_id" <<'SQL'
BEGIN;
INSERT INTO public.platform_control_operators (principal_id, active)
SELECT :'principal_id'::uuid, true
WHERE NOT EXISTS (
  SELECT 1 FROM public.platform_human_principals WHERE principal_id=:'principal_id'::uuid
)
ON CONFLICT (principal_id) DO NOTHING;
SELECT principal_id AS verified_principal
FROM public.platform_control_operators
WHERE principal_id=:'principal_id'::uuid AND active
  AND NOT EXISTS (
    SELECT 1 FROM public.platform_human_principals WHERE principal_id=:'principal_id'::uuid
  )
\gset
COMMIT;
SQL
else
  printf '%s\n' 'Could not resolve the watchdog principal. Check the configuration ID.' >&2
  false
fi
```

An inactive principal or a human identity collision stops the recipe. Ask the
control-plane owner to reconcile that identity before rechecking. For
`starter_price_seed_conflict`, restore the original owned price, discount and
rounding inputs if you changed them after seeding. A price that an operator
changed in the panel never causes this refusal. Editing an
installed price, or a price that replaced it, directly in the database does. The
exception is a store with explicit package prices, which checks its installed
prices only at the first installation. Ask the pricing owner to
reconcile divergent retained rows, close other active or open explicit rows,
or withdraw pending rows while preserving price history. You can also rebuild
a disposable demo. Use `./lifecycle up --json` or `./lifecycle refusals` for
the remedy. For `starter_promotion_seed_conflict`, ask the promotion owner to
reconcile the retained demo data, then rerun the installer.

For a Publish refusal at `pricing.readiness`, follow its fix and recheck.
Use these steps for the marked demo.

| Reason | Starter step |
| --- | --- |
| `bundle_5_policy_invalid` | Run `./lifecycle up` to install the marked demo bundle. Ask the promotion owner to reconcile conflicting retained definitions before rerunning it. |
| `catalog_1490_legacy_1340_invalid` | Verify the effective list and each eligible SKU’s base and subscription prices with the pricing owner. |
| `promotion_claim_sweep_not_ready` | Verify `promotion-claim-sweep` is enabled with the `scheduler` driver. Wait for the next scheduled tick on the database-backed host and verify a successful run. |
| `promotion_watchdog_not_ready` | Verify the starter catalogue watchdog control-plane principal using the recipe above. Repair any failed jobs using the table below and verify a healthy watchdog run. |

For failed job names in `promotion_watchdog_not_ready`, load the recorded
project name and set `CONFIGURATION` to the matching owned ID.

| Failed job | Action |
| --- | --- |
| `subscription-renewal:<owned-population>` | `docker compose --project-name "$PROJECT" exec -T application ./lifecycle renewal --configuration "$CONFIGURATION"` |
| `subscription-care:<id>` | `docker compose --project-name "$PROJECT" exec -T application ./lifecycle care --configuration "$CONFIGURATION"` |
| `starter-checkout:<id>` | `docker compose --project-name "$PROJECT" exec -T application ./lifecycle checkout-recovery --configuration "$CONFIGURATION"` |
| `promotion-claim-sweep`, `platform-watchdog` | Wait for the next scheduled tick on the database-backed host. A restart starts an initial tick. |

For a nondefault local port, add `--port "$OPENLUP_STARTER_PORT"` to `renewal`,
`care` and `checkout-recovery` so locally generated links use that port. A
configured `publicOrigin` takes precedence.

Run an auxiliary job still in use until its latest ledger status is
`success`. Ask the job owner to identify failures with no reported name or
an ambiguous renewal population. Only the job owner can disable the exact
ledger control for a retired job or a job disabled in owned configuration.
For `job_disabled` or `inactive_driver` on the sweep or watchdog, the job owner
checks ownership and lease state before restoring enablement or assigning
`scheduler`.

If a restart interrupted a job, the first tick may skip it while the previous
lease expires. The lease lasts up to five minutes. Look for fresh evidence
after the next scheduled run.

After the repair, wait for a successful tick.
Recheck by sending the same approved Publish body and command key while the
approval, draft and head still match. Sweep evidence must be successful
within 15 minutes and watchdog evidence must be healthy within six hours.

## Show published products in the starter

Set `presentation.title` in the builder input or `product.sharedContent.presentation.title`
in a saved draft to a nonblank product name. Use the optional `shortName` map for
localized display names. The starter uses the title when
a locale has no short name. Set `mediaRef` to a local `/media/` filename to
show an image with the display name as its alt text. Start the filename with
an ASCII letter or digit and use only letters, digits, dots, underscores and
hyphens thereafter. Omit `mediaRef` to show the product without an image.

For example, use this presentation for an article with an English short name
and an existing starter image.

```json
{
  "title": "Published article",
  "shortName": { "en": "Article with image" },
  "mediaRef": "/media/collection.svg"
}
```

The platform also admits `routePath`, `advertisedWeightsG` and `accent`.
The starter uses its own product routes and display layout. Treat all
authored presentation fields as public.

After activation into `classic`, open the catalogue and select a SKU. Reload
its product URL with `?sku=<encoded SKU>`, add it to the cart and check the
same SKU and currency in the server quote. See the [published catalogue limits](../../reference/limits.md#published-starter-catalogue-limits)
for capacity and document schema.

Published SKUs need one-time selling enabled and a positive tax-inclusive
one-time price in the market currency. The starter excludes a SKU without
one-time selling with `starter_catalogue_one_time_required`. The shipped home
and catalogue cards show the one-time amount in either cart mode. The product
and cart use the server quote for the selected mode.

If you copied an earlier managed storefront page into application source,
reconcile its product selection and cart with the installed version. Keep the
SKU query parameter in localized links, preserve the saved SKU through a failed
read and verify the server's SKU, quantity and currency before showing amounts.
Owned `productCard(context, product)` customizations still receive a `Product`.
Use the exact localized `productPath(product.slug, context.locale)` as the card's
anchor `href` so the starter can append `?sku=<encoded SKU>`.

## Select your configuration

Add a configuration satisfying `StoreConfig` from `shared/config.ts` to the
owned registry in `owned/store.config.ts`, which exports `configurations`,
`defaultConfigurationId` and `selectConfiguration`. The host and
lifecycle use that default unless you pass `--configuration <id>`; an unknown ID
refuses with `starter_configuration_unknown`. IDs use lowercase letters and
digits separated by single hyphens, within the length bound checked by
`assertConfig`.

The configuration contains identity, localized copy, theme colors, media,
products, offer rules, subscription cadences and market inputs. Preserve these
required settings when adding a configuration:

| Setting | Required content |
| --- | --- |
| `documents.sandbox` | An `enabled` boolean and a nonempty `providerRef` |
| `returns.reasons` | Nonempty choices with unique codes and labels for every configured locale |
| `orderControls.holdReasons` | Nonempty choices with unique native hold reason codes and labels for every configured locale |

Invalid document, return or hold settings refuse with
`starter_order_controls_configuration_invalid`, except a missing or blank
return or hold label for a configured locale, which refuses with
`starter_locale_copy_missing`. A control being absent from a
page does not make its configuration optional.

In the 1.2.0 starter, set `market.locales` and `market.defaultLocale`
in `owned/market.config.ts`, composed by `owned/store.config.ts`; the starter
derives its `Locale` type and required copy locales from this registry. The list
must be nonempty and unique (`starter_locales_invalid`), use only platform-supported
`en`/`pl` (`starter_locale_unsupported`), and contain the default
(`starter_default_locale_invalid`). Supply every configured locale in UI, product,
email and notice copy; startup refuses missing or blank text with
`starter_locale_copy_missing`, naming the key and locale. A Polish-only registry
`{ locales: ['pl'], defaultLocale: 'pl' }` works; requests fall back to the configured
default, and notice preferences outside the list do too. Restart after editing.
Adding a platform language requires a separate audit of durable SQL constraints.

## Keep business configuration owned

Before editing a business setting, search platform and starter keys by goal by
passing `list --goal "<goal>"` to your starter's `settings` script (or running
`./node_modules/.bin/openlup settings --app ./owned/settings-host.ts list --goal "<goal>"`)
and inspect the key's owner, schema and frozen-record rules. After editing owned
configuration, pass `check --configuration <id>` to the same script to validate
the change offline before restarting or running full tests. See
[Configure settings](../operate/configure-settings.md) for discovery, check,
preview and MCP usage.

In the 1.2.0 starter, set
`subscriptionCreation: { editWindowHours: 72 }` in `owned/store.config.ts` to
choose the edit cutoff for newly activated subscriptions. Startup requires an
integer from 1 through 720 and refuses with
`starter_subscription_creation_invalid`; the supplied default is 72. Ordinary
checkout, acquisition and recovered checkout activation pass this trusted host
value, including when it equals 72, so the starter opts in to the new SQL
functions and their EXECUTE requirement. It freezes on each subscription row,
so changing configuration leaves existing subscriptions unchanged.
See [activation and edit windows](../../concepts/subscriptions.md#freeze-the-edit-window-at-activation)
for the required native migration and cutoff semantics.

The source starter also owns `checkoutRecoveryReminders` in `owned/store.config.ts`:
abandoned-cart stages default to `first` at 1h, `gentle` at 24h and `last` at 72h;
checkout recovery defaults to `first` at 1h and `last` at 20h. The explicit
installation step installs this schedule; startup reads it and refuses
`starter_installed_policy_drift` on revision, stage or hour differences. After
editing, deliberately reinstall before starting. See [reminder stages and
hours](checkout-recovery.md#install-reminder-stages-and-hours) for the 1.2.0
migration, runtime grant and independent checkout-window limits.

In starter releases from 1.1.0 onward, keep one owned configuration entry per domain,
such as `owned/renewal.config.ts` or `owned/quote.config.ts`, and compose it in
`owned/store.config.ts`. Browser and host read that same input. Managed policy
helpers hold selection and validation mechanics, with business values in owned
files. `shared/policy.ts` supplies `set`, `range` and text `choice(default, ...allowed)`;
`assertChoice` checks a nonempty, duplicate-free subset of the domain vocabulary
whose default belongs to that subset. These helpers remain starter-local.

Use static data for maps, sets, ranges, windows and ladders. Use a side-effect-free
callback only for an algorithm that normalizes or refuses input; it must not
authorize, write or read mutable state. Keep such callbacks in an owned module
imported by the host, outside `StoreConfig`. Each domain assertion runs once
from `assertConfig` at startup and refuses invalid data or unsupported database
bounds with a named error code.

For saved-address formats in the 1.2.0 starter, edit
`savedAddressValidation` in `owned/acquisition-policy.ts`, already imported by
the host. Its `local` callbacks accept a United States ZIP code or ZIP+4 and a
ten-digit phone for the configured country (`ZZ` in the demonstration). A store
created from 1.2.0 keeps postal codes with two letters followed by four digits
and eight-digit phones until you change that file.
Keep those algorithms outside `StoreConfig`; the platform retains country
aliases, length bounds, foreign formats and field messages. Callback throws
refuse the affected field. See [saved-address policy and defaults](../../concepts/starter-ownership.md#saved-addresses-billing-and-preferences).

## Configure cancellation offers

Edit `subscriptionCare.retention` in `owned/renewal.config.ts`. Run
`npm --silent run settings -- show renewal.subscriptionCare.retention --json`
in your extracted app to see the effective policy and the source location.

Omit `offerPresentation` for `ask_permission_first`. After a customer chooses
Yes, the native account requests one offer of the configured `defaultOffer`
kind (`skip`, `reschedule`, or `pause`). Set `offerPresentation: 'off'`
to turn off the prompt. Use `retentionReasons` for optional reason-only
feedback after cancellation in either mode. Keep `offerByReason` for any legacy
composition that uses it. Its keys must still belong to `retentionReasons`.

The native server returns the eligible pause presets with their configured
durations. It falls back to the first admitted choice when the preferred one
is unavailable. Reschedule adds `rescheduleOfferDays` in UTC days to the exact
retained date and offers the result only within the current slide bounds.
A save offer requires dates in 1970–9999. The offer path also limits its timing
operands to 36,500 days, 1,200 months and 876,000 edit-window hours. Existing
values above those limits can stay in your settings. For those values the
account receives no offer.

Cancel stays available for active and paused subscriptions, including during
dunning, independently of the configured action lists. Native payment and
lifecycle fences continue to apply. A lost response can be recovered with the
original request and key. If feedback reports
`starter_cancel_feedback_setup_required`, apply the native forward or restore
the runtime's permission to execute the feedback routine, then retry feedback.

## Configure account actions and pauses

In the 1.2.0 starter, `renewal.subscriptionCare` is composed from
`owned/renewal.config.ts`. Its `actions.active`, `actions.paused` and
`actions.cancelled` lists choose account controls; `whilePaymentBlocked` and
`whilePaymentExpired` narrow those choices during payment recovery. Use only
`skip`, `slide`, `order_now`, `pause`, `cancel`, `resume` and `reactivate`.
Empty lists disable choices. Unknown or duplicate actions and missing lists
refuse startup with `starter_subscription_actions_invalid`.

Set `pausePresets` with the starter-local `choice(default, ...allowed)` helper.
The native preset vocabulary is `2_weeks`, `1_month` and `indefinite`; durations
still come from owned lifecycle `terms`. `assertChoice` refuses an empty,
duplicate or unknown selection, or a default outside it, with
`starter_pause_presets_invalid`. The ordinary pause form preselects `default` (`2_weeks` in the demonstration).
If set, `retention.pausePreset` must belong to `allowed`. The native save offer
uses that choice or the ordinary default, subject to the offer admission above.

The managed host binds the same data through
[command admission](../../concepts/subscriptions.md#admit-account-commands).
Fresh disabled actions throw `starter_subscription_action_not_admitted` and
unavailable presets throw `starter_pause_preset_not_admitted` before any write;
the host returns these named refusals. Completed matching receipts replay even
after you remove a choice. Restart after changing owned configuration; no
installation write is needed. Keep managed host, shared and account-page files
unchanged when customizing these values.

Native state and payment fences still apply. Reactivation keeps its own payment
and confirmation checks and remains available for a cancelled subscription
despite historical account payment messages. The starter's saved-address
selector is a separate port, outside this action vocabulary. No skip-count
limit is introduced.

## Sell only subscriptions or only one-time purchases

Set `permittedPurchaseModes` on every product in `owned/store.config.ts` to the
one mode you sell. The cart then starts in that mode, and the storefront offers
no other for these products. A product published from the database catalogue also
permits one-time purchases. A saved cart in the other mode stays until the buyer
changes or removes it.

A store that sells both modes starts the cart with one-time purchases. An empty
cart takes the mode of the first product when that product permits no one-time
purchase.

No other setting is needed. In particular, a store that sells only subscriptions
does not need `purchase.deliveryAlignment`.

## Require automatic delivery alignment for new purchases

In the source starter, add `deliveryAlignment: 'auto_align'` to `purchase` in
`owned/store.config.ts` to require automatic alignment for new subscriptions
and mixed carts. Omit the field to keep current checkout behavior. Any other
value fails startup with `starter_purchase_configuration_invalid`.
Run `npm --silent run settings -- show purchase.deliveryAlignment --configuration supplements --json`
with your configuration ID. The result shows the file requirement (`null` for
omission). The settings command only reads configuration.

If you opt in before the first `./lifecycle up`, the local demo installer
selects `auto_align` in the database it creates. It waits for migrations to
finish and checks the locked control row. It changes only `off`. Wait until
installation finishes before explicitly selecting `off`, since during first
setup that value looks the same as the migration default.

On an existing demo database, the installer only reads the mode. This also
applies if setup stopped after marking the database and before changing the
mode. Run `./lifecycle up` again to finish installation. Check
`deliveryAlignment` in the progress output on stderr. A value of `null`
means the control row is missing. Ask the database operator to investigate
the installation before accepting new recurring purchases.

Check `SELECT public.subscription_delivery_alignment_get_mode()` on the
intended store database. The native migration default remains `off`.
Before an operator selects `auto_align`, verify the renewal admission
binding and review paid history and outstanding deliveries as described
under [Control modes](../../concepts/subscriptions.md#control-modes).
Removing the configuration field leaves the database mode unchanged.

### Configure delivery protection on an installed starter

Use the local installer command with the configuration ID of the running
store. The first command shows the effective mode, configurations requiring
automatic alignment, open cases, readiness and up to 50 recent changes made
through this command. Direct SQL changes and initial installation do not
generate history entries.

```sh
./lifecycle delivery --configuration supplements
./lifecycle delivery preview auto_align --configuration supplements
```

Choose `off` to stop opening new cases, `shadow` to observe only,
`protect` to hold renewals for outstanding deliveries or `auto_align`
to also extend the cycle after eligible delivery. Review paid history and
outstanding parcels first. A routable port and enabled database triggers
do not establish that the carrier provides reliable evidence.

Preview writes nothing. To accept the effect, run the exact `apply` command
it prints. A stale revision requires a fresh preview. Read the mode again
after any interruption. To reverse a change, preview and apply the former
mode. Existing cases retain their captured mode. No command changes an
existing renewal date or records arrival.

The setting affects the entire database, including both shared demos.
A configuration requiring automatic alignment blocks other modes. Enforcing
modes require a routable port, the renewal admission routine and enabled
arrival and cycle guards. Restore missing prerequisites before retrying.
This uses the installed configuration in the installation container. Run
`./lifecycle up` after changing local files. Other hosts use the
[database controls](../../concepts/subscriptions.md#control-modes).

### Check parcel routing

Automatic alignment holds a renewal until the last paid order has a
delivered parcel. The store must therefore be able to record parcels. The
local installer adds a manual port, `starter-manual`, to
`public.fulfillment_ports` on every start and reports `manualFulfillmentPort`
in the progress output. It never enables a port that an operator turned off.
In **Orders**, choose **Prepare the first parcel**, then record the label,
the handoff and the delivery. No carrier is contacted. If the order will
never be sent, choose **Release renewal** once the renewal is due and waits,
and record the reason. The next
renewal then charges the customer. In a database that the local installer
does not manage, register the port of your own fulfillment before you select
`auto_align`.

When the requirement is set, the native storefront lists recurring offers
only while the database reports `auto_align` and has a fulfillment port that
accepts parcels. A subscription-only store
can have an empty catalogue. The account and existing payment routes remain
available. If the catalogue read fails, reload the page after restoring the
connection. Buyers can remove unavailable items or explicitly choose another
eligible mode. [Update an owned client](own-the-client.md#keep-a-mode-per-cart-line)
before enabling this requirement.

The native host checks the mode at quote time and again for a new order,
holding the control row through draft commit. A missing row, another mode or
a store without a port that accepts parcels
returns `purchase_mode_unavailable`, even if the cart still displays the offer.
Verify the database and request a fresh quote before retrying. One-time carts
and existing orders can continue. This check covers admission only. A later
mode change can affect new delivery cases.

## Configure subscription offers

In starter releases from 1.0.0 onward, edit `subscriptionOffers` in
`owned/store.config.ts`. The released archive above retains its original behavior;
these additions need the matching starter release and admission ports.
Since 1.1.0, the managed `shared/policy.ts` helper accepts sets and stepped ranges:

```text
{ days: set(28, 56), defaultDays: 28, minimumBaseUnits: 6,
  checkoutMinimumBaseUnits: 1, maximumUnits: 120,
  maximumBaseLines: 6, maximumAddonLines: 12,
  bySku: {
    'SAMPLE-A': [{ days: set(28), quantities: set(1, 2) },
      { days: set(56), quantities: set(2, 4) }],
    'SAMPLE-B': [{ days: set(28, 56), quantities: range(1, 99, 1) }],
  } }
```

Each line must satisfy both the plan's cadence domain and its concrete SKU rule.
List each variant explicitly; missing rules refuse. Overlapping cadence rules
and defaults outside the domain refuse configuration. Optional `checkoutDays`
and `preferredDays` distinguish acquisition choices and visible recommendations
within `days`. Defaults and recommendations never grant admission. One-time
purchases keep their own purchase-mode and cart limits.

Startup accepts `offer.maxUnits` up to 100 and each SKU quantity domain up to
99; exceeding either refuses with `starter_units_above_representation`.
In each subscription offer, `maximumBaseLines + maximumAddonLines` may total
50; exceeding it refuses with `starter_lines_above_representation`.
These are fixed [representation bounds](../../reference/limits.md#quantity-and-line-representation);
choose lower business limits in owned configuration. Completed receipts and
paid-order reads remain valid after those limits are lowered.

The same input derives checkout choices, editor candidates and quantity controls,
and admits the full resulting set through the classic, exact and sized ports.
Changing cadence preserves quantities. Existing active commitments remain as
agreed; completed matching receipts replay before fresh offer admission. New
commands still require current rules, authentication, locks and quote/fact guards.
Graduation retains its own cadence and must admit the purchased lines separately.

Reapply the demonstration installation and restart after changing the servicing
minimum; runtime admission refuses installed-minimum drift. Since 1.1.0, the
starter admits whole-day cadences from 1 through `MAX_CADENCE_DAYS` (3660).
Apply the complete native catalogue, including
`20261122190000_subscription_cadence_bound.sql`, before using longer cadences.
Use the matching installed package's migration guide.

## Compose shipping quotes

Since 1.0.0, `owned/quote-shipping.ts` owns shipping quote
composition. The released 0.43.0 archive above retains its original managed
composition. Use the matching starter release for this hook. `host/quote-composition.ts`
calls the typed factory and stays managed, as does `shared/config.ts`.

### Change the free shipping threshold

Select the profile explicitly when the application has multiple configurations.
For example, run
`npm run settings -- show offer.freeShippingFromMinor --configuration coffee --json`
with your own configuration ID. Edit `offer.freeShippingFromMinor`
in `owned/store.config.ts` in minor currency units. Review fresh quotes
just below the threshold and at it after discounts. Confirm the delivery
amount and total on both sides. Changing the setting preserves shipping
terms on existing orders.

For a supervised review branch, see “Preview a shipping threshold change”
in the extracted starter README when available. Confirm that the default
resolver owns this policy. A custom resolver may override the setting.
Review the effective policy and obtain approval again after any revision
change. Older starters can use the manual process above.

### Compare an agent change with a manual change

Start both trials from the same committed store and installed versions.
For a US profile with a $5 flat fee, confirm USD, the active shipping
resolver and the selected SKU's purchase modes. In starters that report
`declaredOffer`, `both` counts locally configured products with both
modes. Inspect the active catalogue and the phone and desktop views.
Keep an existing selector if it already offers both choices.

1. For starter 1.15.0 or later, use the shipping preview command from
   the installed README for your layout. Supply your profile ID and
   `6000` minor units. Confirm `default` only for a literal threshold
   controlled by the default resolver. For another source, use its owner's
   preview. A review digest alone grants no permission.
2. After approval, repeat with the digest as the fourth argument.
   Compare the parent and tree of each review branch with
   `git show -s --format="%P %T" <ref>`. Manual and automated approvals
   have different scopes. An automated client must use the active resolver
   and an independent approval lookup in the trusted host. If either is
   missing, keep the review manual. Never construct a substitute resolver.
3. Build the proposed revision separately. On each, check fresh one-time
   quotes with discounted merchandise of $59.99, $60 and $60.01. Expect
   $5, $0 and $0 shipping respectively. Verify destination tax and the
   persisted total. Test a subscription separately without a promotion.
   Confirm that the next charge retains the terms of a pre-change order.
   In the current starter account, check the retained merchandise, discount
   and shipping together. For example, $36 in goods and $8 in shipping on a
   net-priced agreement give a $44 estimate before tax. The customer may
   owe more once tax is fixed. A pending payment shows the frozen total.
   Preserve an unavailable amount when evidence is incomplete. Starter pack
   estimates can show the next and regular totals without an itemized split.
   After a lost response resume the original order with the same key.
4. Cancel an unapproved proposal without changing the store. A changed
   base needs a new review. To reverse an applied edit, propose the old
   threshold against the new base. Staging never authorizes deployment.

The default factory wires `createQuoteShippingPromotions` to the host's promotion
ports and the shipping policy from `offer.shippingMinor`,
`offer.freeShippingFromMinor` and `quote.policy.effectiveFrom`. The free threshold
uses the product amount after discounts. The quote retains shipping terms for
acceptance and later delivery pricing. To retain the threshold when reusing the
quote helper in a replacement resolver, supply the `commerceSettingsPort` with
the threshold in its shipping policy.

Keep carrier configuration and clients in the owned server file or its
application-owned adapters. Read credentials from private runtime inputs there;
never commit their values or expose them to the browser. The starter request
carries destination input in `request.checkout`; validate its country and resolve
trusted weight facts before carrier I/O. To mount a resolver, set the factory's
`resolver` default to your application resolver using its `config` and `deps` arguments.
Its typed return binds the existing public `resolveQuoteShippingPromotions`
callback; no managed-source copy or shared configuration extension is needed.
That callback replaces shipping **and** promotion evaluation. Compose the
automatic and code policies, free threshold and retained shipping/acquisition
terms deliberately; returning a carrier fee alone drops those policies.
`ShippingRateDataPort` manages an administrative flat rate and audit, not a
carrier quotation. See [carrier quote composition](../extend/provider-adapters.md#quote-a-carrier-shipping-rate-by-weight-at-checkout)
for the public contract and trusted destination/weight responsibilities.

In a full extraction with the selected packages installed, run
`node --experimental-strip-types --test test/quote-shipping.test.ts`.
Keep its frozen default transcript unchanged when relocating composition.

A skeleton combines the owned shipping factory into `owned/policies.ts`
and omits the full extraction's test directory. Inspect that factory and the
managed caller in `_managed/host/quote-composition.ts`. For a committed
skeleton using the default resolver, preview a different threshold with
`node _managed/host/shipping-change.ts coffee 1001 default` using your
configuration ID and target in minor units. The preview samples the default
rule. Verify actual discounts and totals separately with fresh quotes.

An offline adapter must prove the rate
in the final total for both purchase modes and refuse an unsupported country
before any carrier or data-port call in its resolver. The public quote engine
reads catalogue and prices before invoking this hook; that resolver witness
does not establish zero database reads for the whole checkout request.

## Validate a checkout destination

Use `destinationV2Capabilities` from `@openlup/platform/commerce/server/destinations`
with the host rail and actual installation and issuance state. Readiness
discovery must use the same registry that runs privacy operations: set up the
[personal-data contributor registry](../../concepts/personal-data.md#personal-data-coverage)
with `destination-receipts` and `destination-documents` as required contributors
and pass it as `privacyRegistry`. The experimental schema and policy validator
run offline. Fresh v2 destination issuance requires
an installed native writer. A native host reports `destination_v2_unavailable`
for `destinationAddressV2` until the writer is installed, issuance is enabled
and both required destination contributors are registered.
Managed hosts continue to support v1 checkout and saved addresses. They report
`destination_v2_unsupported_rail` for `destinationAddressV2`. Keep installed
readers and exact replay available when disabling fresh issuance.

`savedAddressV2` reports `destination_v2_unsupported_rail` on every rail. Use the
v1 address book. Versioned saved addresses are not available in this release.

1. Parse `commerce.checkout_command.v2` with `createCheckoutCommandV2Schema` and
   the host's SKU schema. The command uses `line1`, optional `line2`, `city`,
   optional `subdivisionCode`, `postalCode` and `countryCode` under `shippingAddress`.
   `line1`, `city` and `postalCode` are always required.
2. Select one immutable `AddressPolicyV1` by market and destination country in
   server composition. Run `npm run settings -- show shipping.addressPolicy` to
   find the binding instructions.
   Set the revision on the policy data. Postal alternatives are full-length
   sequences of `"digit"`, `"letter"` or literal tokens such as `{ literal: "-" }`,
   where a literal is any single printable ASCII character, subject to normalization.
   A lowercase literal with `upperAscii` enabled, a space literal with
   `stripAsciiSpaces` enabled, or a space at either end makes an alternative unreachable.
   Keep alias source keys out of `allowedSubdivisionCodes` after ASCII case
   normalization and point each alias to an allowed code. A classification rule
   uses a `key` with either a canonical `subdivisionCode` from
   `allowedSubdivisionCodes` or a literal `line1Prefix`.
   Each operand except an alias source must be reachable within its normalized
   field bounds, with at least one reachable postal alternative and prefixes
   that start without a space and leave room for a byte after any trailing space.
   Every required field must be satisfiable, so requiring `subdivisionCode` needs
   a nonempty allowed set.
3. Call `validateDestinationAddressV2` from `@openlup/platform/shipping` with the
   submitted address and selected policy. Use the normalized address, policy
   reference and revision, and sorted classification keys on success.

For `destination_dialect_invalid`, submit the advertised checkout version. For
`address_invalid_input`, correct the reported field and resubmit. For
`address_policy_unavailable`, bind a policy for the requested market and country.
For `address_policy_invalid`, correct the selected policy definition and reload
the binding. For `address_subdivision_required` or
`address_subdivision_unrecognized`, enter a policy-admitted subdivision. For
`address_postal_invalid`, correct the full postal code for the destination.

### Read a retained order destination

Use the experimental native destination port in server code after authenticating
the order owner. Supply the host's executor, the authorized destination context
and the binding recorded with the original order.

```ts
import {
  createPostgresDestinationPortV2,
  type DestinationBindingV2,
  type DestinationContextV2,
  type DestinationQueryExecutor,
} from "@openlup/platform/commerce/server/destinations";

export async function readRetainedDestination(
  db: DestinationQueryExecutor,
  context: DestinationContextV2,
  orderId: string,
  originalBinding: DestinationBindingV2,
) {
  const port = createPostgresDestinationPortV2(db);
  const result = await port.read(context, "order", orderId, originalBinding);
  if ("outcome" in result && result.outcome === "refused") {
    return { status: "refused", code: result.code, field: result.field, fix: result.fix } as const;
  }
  return { status: "verified", evidence: result } as const;
}
```

Retained order and shipment reads return `documentPurpose: "subscription"`
and `evidenceExpiresAt: null` for a document issued to a subscription. A
checkout-issued document, including one inherited by a renewal, returns its
original `evidenceExpiresAt` timestamp.

If the binding differs, recover the original binding from the order's sealed
checkout evidence or retained renewal preparation through the authorized order
workflow and repeat the read.
Keep destination documents, original commands, receipts and infrastructure
causes server-side. For `OPENLUP_E_DESTINATION_INFRASTRUCTURE`, use the error's
checklist to verify the native binding, driver, connection and TLS, runtime
`CONNECT`, schema `USAGE`, function `EXECUTE` and installed migrations. Retry
the same operation after fixing the cause.

Keep fresh issuance disabled. For exact snapshot replay, submit the original
command and digest. The validated projection can be omitted, and an authorized
erased receipt can return only `{ evidenceDisposition: "erased" }`. Run
`snapshot` and `registerOrder` in the host's own `READ COMMITTED` transaction.
Use `registerOrder` only to replay an existing order binding. Roll back any
outer transaction before publishing a refusal. Fresh claim and fresh-order
binding are unavailable to adopters and stay disabled.

## Compose post-renewal policy

Since 1.0.0, `owned/renewal-policy.ts` is the second and last
owned composition hook, beside shipping. Edit its exported `renewalPolicy`
callback to select application policy after native renewal and retry work.
The released 0.43.0 archive retains its original managed composition. Use a
matching starter release for this hook. `host/renewal-job.ts` and
`host/scheduled-renewal.ts` stay managed.

The default callback does nothing: it adds no query, pause or other business
effect. Renewal remains disabled until selected in `owned/renewal.config.ts`.
The scheduled host supplies `db` (the session holding population exclusion),
`result` (the completed native pass), `createCommands` (the public
`createPostgresSubscriptionCommands` factory) and `withTransaction` (a lazy
transaction on that same session). These are trusted server dependencies,
never request fields. The hook runs under both the population advisory lock
and ledger claim, before `finishJobRun`.

For pause after exhaustion, copy the complete transaction-bound
[`owned/renewal-policy.ts` recipe](../../concepts/subscriptions.md#pause-a-subscription-after-failed-renewal-retries-are-exhausted),
derived from the PostgreSQL witness `neutralStoreRenewalPolicy.test.ts`.
It includes native lock order, durable recheck, replay keys and refusal rollback.
Authorize candidate selection through trusted application evidence. The
population lease does not fence customer recovery; a native pass result or a
null retry alone cannot authorize a pause. Read the
[retry-timing boundary](../../concepts/subscriptions.md#durable-retry-timing)
before selecting a cadence: `retryBackoffHours` reaches fresh native failure
recording, while provider-result recording still uses the SQL default ladder.

An exception escapes the hook and marks the run failed; native work already
committed before the hook remains committed. A later run can retry the policy.
Keep provider execution and SQL definition changes outside this callback.

From the extracted application with selected packages installed, run
`node --experimental-strip-types --test test/renewal-policy.test.ts test/renewal.test.ts`.
Keep a frozen default run transcript and query count. Add local PostgreSQL
witnesses for actual pause, command replay, concurrent repair/recheck and
refusal rollback when composing your application policy. Mocks do not
establish those transaction and locking guarantees.

## Change identity and an offer rule

Edit `brand.name`, its localized `brand.strapline`, `offer.layout` (`list` or
`cards`) and `offer.minUnits`. Refresh after the build or restart. Try a selection
below the new minimum: both the builder and host admission use `validateCart`
and refuse with `minimum_units`. Do not duplicate the minimum in a click handler.
The host also validates SKU, quantity, purchase mode, cadence and accepted terms;
a stale or unaccepted terms revision refuses with `starter_terms_required`.
Changing displayed amounts cannot change the authoritative package quote or
settle a payment. A valid selection below the minimum stays in the browser cart
across reloads and storage updates. It remains ineligible for checkout until
the minimum is met; saved selection state is not an order quote.
If your store has a storefront proof file, also raise the quantities in its
selection links when you raise a minimum; the starter's tests open those links.

Add product images below `public/media/`, update the product's `media` and
localized `mediaAlt`, and add the file to the owned inventory. Product media
must start with `/media/`; remote product images refuse with
`starter_product_invalid`. Theme colors use the required hexadecimal color shape; invalid tokens
refuse with `starter_theme_invalid`. The starter uses system fonts.

Keep configured cadence days and their default within the native whole-day
bounds. Cart validation also bounds selected lines, units per line and the
configured total. Stock and seeded per-mode prices must fit PostgreSQL integers,
and each offered mode needs a positive price. Keep tax legal-basis text and the
trimmed, nonempty legal revision within `assertConfig`'s limits. Configuration
validation runs before composition; do not rely on browser controls to enforce
these limits.

Read the configuration validator in `shared/config.ts`
and cart validator in `shared/offer.ts` for exact
text, color, cadence, cart, stock and price bounds.

## Replace a presentation fragment

Edit the `fragments` object in `owned/fragments.ts`:

Select `offerIntro`, `productCard` or `checkoutSummary` for the offer introduction,
product presentation or checkout summary.

Each function receives `PageContext` and returns a DOM element; the card also
receives its product and the summary its quote. Keep fragments about
presentation. Hiding a button grants no authority. Use the DOM helpers' text
nodes for configuration and copy rather than interpreting them as HTML.

If your customized `checkoutSummary` renames or restructures the total row,
put `data-quote-payable` on the element that renders `quote.totalMinor` for
exclusive fixture state sheets. The starter marks the standard summary row, which uses
`context.t('total')` in its `dt` and `context.money(quote.totalMinor)` in its `dd`.
Keep the labelled tax amount and the quoted total visible at both capture widths
(320 and 1280 pixels). If the sheet reports a hidden marked amount, show the
total inside the marked element at the reported width.

### Put an existing bundle on a product detail page

Bundle cards require `offer.purchaseSelectionVersion = 2` in
`owned/store.config.ts`. Setting `offer.bundleSales = false` hides all cards.

In the managed client, add `productBundleCodes?(sku: string): readonly string[]`
to `CustomizationFragments` in `owned/fragments.ts`. If you configured a `PAIR`
card containing `ITEM-01`, define this function above the exported `fragments`
object. Add `productBundleCodes,` before `offerIntro(context)` inside that object.

```ts
function productBundleCodes(sku: string): readonly string[] {
  return sku === 'ITEM-01' ? ['PAIR'] : [];
}
```

The method selects visible cards from `offer.bundleOffers`. It leaves the
catalogue and existing pricing, mode, cart and checkout rules in place.
Omit the method to keep the catalogue alone. Unknown codes and cards without
this SKU are ignored. Once the catalogue loads, cards appear once in
configuration order. With multiple
variants on a slug, select one explicitly using `?sku=`. Test the purchase
starting at `/products/<slug>` at 320 and 1280 px. Confirm that a different
SKU has no unintended action. A client you own needs its own rendering.

## Check a staged renewal price

For a single starter agreement with an introductory second delivery, compare
the checkout schedule with the active account and upcoming reminder. Both
show the next estimate and the regular estimate for the third cycle. The
regular amount includes the retained shipping policy and the planned items
after graduation. An edit can change the projection. Additional tax can
still be due. Once payment is pending, show the frozen obligation instead.

A custom host can call `readStarterRenewalEstimate` from
`@openlup/platform/subscriptions` with the signed-in principal and client,
subscription ID and scheduled instant. Use server records for these inputs.
If the schedule no longer matches or no projection is available, refresh
the account. Never use an estimate to collect a payment.

## Configure subscription editing

`owned/subscription-editing.ts` derives `StoreConfig.subscriptionEditing` from
the owned subscription offers above. Keep physical-size preferences, portion modes
and synthetic need/exclusion facts in that file. The extra editor catalogue is installed for
servicing; it does not add a size-aware purchase flow to checkout.

Installation writes `subscription_minimum_base_units` as text in
`commerce_settings`, together with the introductory phase policy and synthetic
subject facts. The editor resolves those installed facts for the authenticated
customer and locks them when applying a change. An explicit `currentExclusions`
array takes precedence over inherited exclusions, even when empty. Do not
substitute browser-supplied facts. Demand-driven resizing refuses with
`starter_subscription_resize_unconfigured`; there is no need-entry form.

The demonstration supplies grouped variants, physical sizes, demand units,
exclusions, verified product documents and fictional stock through the native
stock writer. Replace the fictional data and fact resolvers for your own
application. Product labels and illustrative coverage are not usage advice.

## Edit a customer subscription

Open the appropriate editor from the signed-in customer's subscription card.
In the classic editor, change exact base quantities or add selectable base
products. Remove an agreed extra, then use its restore control to put it back
at its saved quantity. The minimum banner and edit-window, payment and cycle
notices explain why a change cannot proceed.

Choose review before confirming. Review shows the server's current and new
recurring prices, their signed difference and the effective next-cycle date.
Confirmation submits the whole desired set with the accepted quote and then
reads the account again. The recurring price applies from the shown cycle;
it excludes the one-time introductory promotion.

A classic customer can enter the size-aware invitation without changing the
subscription. Even unchanged contents require priced review and explicit opt-in
consent. Leaving the invitation keeps classic servicing. In the size-aware
editor, select a group's exact size for its full count, change counts separately,
or change cadence while keeping counts. Repair conflicting selections before
review. The coverage summary uses synthetic fixture units and gives no usage advice.

Refreshing the size-aware catalogue clears confirmation while retaining
recoverable quantities. Review the refreshed selection again before applying.
After an uncertain save, read the account before requesting another preview;
a failed response alone does not establish whether the change committed.
The size-aware editor attempts that readback and blocks review until it succeeds.
The classic editor clears its review after an error; return to the account and
check the saved subscription before retrying an uncertain result.

## Set the support contact

Set optional `supportEmail` in the owned configuration, for example
`help@example.test`, then restart the host. Invalid input refuses with
`starter_support_email_invalid`; use a bounded ASCII email address without
whitespace, HTML or a URL scheme. Omit the field to show the unconfigured-contact
message. Both localized support pages display the value as plain text and link
to the account page; they add no email link or contact form.

## Show developer output on buyer pages

By default, buyer pages show plain localized text. They format money and dates,
label saved details, and show the order, return or case reference a customer
needs. A database with a nondefault `DateStyle` keeps its own date text, because
its day and month order is ambiguous. Buyer pages leave out field names, minor
units and internal identifiers. A refused action keeps its message and codes.
Only a failed account read after a saved subscription change has another text,
because the change is recorded.

To inspect answers in a demo store, set optional `demoDiagnostics: true` in the
owned configuration and restart the host. Buyer pages then show each answer
with its field names, the field paths of a refusal, and the starter's named limits.
The field accepts only a boolean. Any other value refuses at startup with
`starter_configuration_invalid`. No URL or browser setting turns it on.

The host sends the configuration to every browser, so all visitors of that
store see this output. Remove the field before real customers use the store. The
operator panel and the limits page always show this output.

## Set the public origin

For your TLS terminator, set `publicOrigin` to the external origin, such as
`https://store.example.test`. Preserve the original `Host` header. Forwarding
headers do not establish the admitted origin. Restart after an edit; setting
this field does not publish the application or provision DNS or a certificate.
The lifecycle validates configuration before starting containers and the host
validates it again on startup.

Use canonical lowercase ASCII or already encoded punycode, within the
origin parser's 256-character input bound. A root slash and an
explicit default port normalize to the URL origin. Userinfo, whitespace,
wildcards, trailing dots, paths, query strings, fragments, other schemes and
parser repairs such as uppercase or Unicode host input refuse. Host matching
is exact, including IPv6 brackets and nondefault ports. Choose the full external
origin, including a mapped port; writes send its canonical form without a slash
or explicit default port.

Non-loopback HTTP requires `allowInsecurePublicOrigin: true`; prefer HTTPS.
The HTTP exemptions are exactly `localhost`, `127.0.0.1` and `[::1]`, without a
DNS lookup. IP literals and loopback origins on another port can be selected.
Both optional fields belong to your owned configuration.

| Refusal | Check |
| --- | --- |
| `starter_public_origin_invalid` | Invalid URL shape or input length |
| `starter_public_origin_not_canonical` | Input requires an unaccepted parser repair |
| `starter_public_origin_flag_invalid` | Insecure-origin opt-in is not boolean |
| `starter_public_origin_tls_required` | Non-loopback HTTP lacks the opt-in |
| `starter_local_host_required` | Host is absent, ambiguous or outside the selected authority |
| `starter_same_origin_required` | Ambiguous Origin, or a write without the exact Origin, `X-Starter-Request: 1` and JSON content type |
| `starter_command_identity_required` | Supply an `Idempotency-Key` of 16–100 ASCII letters, digits or hyphens. Reuse it for the same intent. |
| `starter_input_invalid` | Send a JSON object with the fields and formats the action accepts. |
| `starter_response_invalid` | Correct the binding's serialized success. Keep the command key and reread the affected state before repeating an action that can write. |
| `starter_operation_unknown` | Choose an action from the installed starter's operation list. |
| `starter_fixture_subscription_product_required` | Use a configuration with a product that permits subscription purchases to preview the signed-in fixture account. |

All methods other than GET and HEAD receive write admission, including paths
outside the action API. Missing, null or mismatched Origin cannot authorize a
write. A duplicate or comma-separated Origin also refuses on reads.

## Change a page or add a route

For complete layouts, new workflows, navigation or application-specific routes,
follow [Own the client](own-the-client.md). The store owns accessibility,
testing, and compatibility for the client and any localized routes it adds.

The schema-backed store operation mount is available from the next starter
release after 1.7.0. Retained 1.7.0 hosts use the legacy `parseInput` mount.
See the [examples for both mount forms](own-the-client.md#choose-the-mount-form-for-your-starter).

For a store-owned action that proposes a revised cart and quote, see
[Propose an order bump](own-the-client.md#propose-an-order-bump).

## Check preservation when upgrading

Record hashes of owned files and commit your application's customization before
upgrading. Use the installed application's upgrade procedure, then compare the
owned files, restart, and repeat a below-minimum refusal and an admitted sandbox
purchase. Record package and schema identities and the observed browser result.
Unchanged copied bytes alone do not establish working behavior. See
[Upgrade application files](../../upgrade/application-files.md).

## Protect local sessions and messages

Sessions are held in process memory; restarting loses them. The [session store](https://github.com/openlup/openlup/blob/openlup-core-v1.26.0/examples/neutral-store/host/sessions.ts)
owns expiry and capacity; a full store refuses with
`starter_session_capacity_exceeded`. Customer ownership and operator membership are rechecked against
native stores. Replace this session storage for a production application.

The demonstration captures sign-in messages privately rather than sending mail.
Read `identity.jsonl` through the application container's filesystem as its
`node` user; the [capture binding](https://github.com/openlup/openlup/blob/openlup-core-v1.26.0/examples/neutral-store/host/native-composition.ts)
defines its private location.
The [capture binding](https://github.com/openlup/openlup/blob/openlup-core-v1.26.0/examples/neutral-store/host/native-composition.ts)
creates the file with owner-only permissions. Access exposes sign-in tokens; keep it
private. HTTP serves only built assets, not the mailbox.

The separate quote-acceptance keyring is generated only for a marked
demonstration database. The same container reuses it on restart; recreation
requires fresh quotes. Supply your own private keyring with
`--quote-acceptance-key-file` outside served assets and browser configuration
when composing your own environment.

## Separate catalogue drafts from offers

The installer seeds live products, SKUs, price lists, prices and promotions.
An operator can administer catalogue drafts and bundle composition, target
prices and activation through native writers. Neither draft authoring nor
bundle activation adds a product to the starter's configured storefront or
checkout selection.

In standalone tax-inclusive starters with **Promotions**, an administrator
can schedule or withdraw the installed introduction or a separate one-time
order code. See **Schedule a promotion from the operator panel** in the
starter’s customization guide. If the **Apply** reply is lost, use
**Retry confirmation** before leaving or reloading that page. Wait for
**Saved revision** before refreshing the shop. The legacy coupon example
in the starter README is an unmanaged fixture outside the panel’s control.

With the quote keyring installed, submit one code of 1–64 ASCII letters, digits,
underscores or hyphens. Store the code in uppercase. The native starter
accepts one whole-order percentage (1–99) on an eligible tax-inclusive
one-time cart. Stacking, line targets, bundles, subscription purchases,
per-customer caps and fixture checkout refuse with
`starter_promotion_codes_unsupported`. Omit the field for regular pricing.

The server checks eligibility again on submission and reserves capacity
against the promotion ID. Cancellation releases an outstanding reservation.
Payment redeems it. A refund leaves the redemption in place. The
**Refund** section of the order allocates a refund from the actual discounted
amounts, with or without a v2 purchase selection. Never treat a displayed saving as a reservation.

Replace the fictional `starter:item@1` registry and content validator in
`owned/catalogue.ts` for your application. Draft payloads cannot install
executable validators. The operator can create, revise, abandon, list and read
drafts; the host supplies the actor and command key. Provision and deactivate
support access through the [operator roster](#provision-operator-rosters).

### Change a product rule

To add a product type for the demonstration, follow
[Install a pack in the starter](../extend/catalogue-extension.md#install-a-pack-in-the-starter).

In a fresh extraction of the starter, edit
`owned/catalogue-rules.cjs` and add an accepted and a refused example to
`owned/catalogue-rules.test.cjs`. If your upgraded application still uses
`owned/catalogue.ts` to validate drafts, copy both rule files from a fresh
extraction of your target version and move your content checks into the
bundle's `validateContent` hook.

The test loads your rule bytes with `loadCatalogRules` under the same execution
limits as installation. Keep hooks pure and bundle dependencies ahead of time. Use the
supplied evaluation context for time, locale or time zone and pass locale and
time zone explicitly when formatting. Tests can pass a fixed evaluation context
as the second argument to `loadCatalogRules`. Hooks have no access to
`require`, Node process or filesystem APIs, `Date`, `Math.random`, or runtime
code generation.

From the extracted application root, run the rule test:

```sh
node --test owned/catalogue-rules.test.cjs
```

After each change, run `npm run typecheck` from the extracted application root.
The bundled test accepts a draft with a title such as `Fictional item` and
expects `title_required` for a blank title. In the publication-shaped example,
the hook reports `presentation.title` within the shared content.

Run `./lifecycle up` from the same directory to install the updated rule
version in the demonstration database and start the host. Sign in as an
operator, open **Catalogue drafts**, and choose **Load draft example**. To
check the bundled title rule, clear `product.sharedContent.presentation.title`
in the JSON and choose **Save**. Expect `title_required` at that field. Restore
the title, save, and choose **Prepare saved draft** with the saved draft ID and
revision. Earlier saved drafts keep their installed rule version.

### Release, price and activate a demo product

With dependencies installed, run this from the extracted application root to
compute the `starter:item` publication version from the local owned definition
and rules bytes. You can do this offline before starting the demo.

```sh
node --experimental-strip-types --input-type=module -e '
  import { readStarterCatalogueRules, starterCataloguePack } from "./host/editor-catalogue.ts";
  const rules = readStarterCatalogueRules();
  if (!rules) throw new Error("Restore owned/catalogue-rules.cjs and retry.");
  console.log(starterCataloguePack(rules).types[0].version);
'
```

The result predicts the installed version for those source bytes. Run
`./lifecycle up` on the same tree after editing the rule sources. To verify a
running demo, sign in and choose **Load draft example** under **Catalogue drafts**
to read `product.type.version`.

In `owned/catalogue.ts`, keep the installed pack declaration, add the example
below, and export `const catalogueProduct = demoCatalogueProduct(version)` using
the computed number. Keep the draft UUID stable and reserve an unused internal
GTIN sequence. For variants, see [Author a product](../extend/catalogue-extension.md#author-a-product).

```ts
import { catalogInternalGtin, type CatalogProductInput } from "@openlup/platform/catalog";

export function demoCatalogueProduct(version: number) {
  const grams = (unscaled: string) => ({ dimension: "mass", unit: "openlup:g", unscaled, scale: 0 } as const);
  const product = {
    namespace: "starter", type: { key: "starter:item", version },
    slug: "field-notebook", name: "Field notebook", presentation: { title: "Field notebook" },
    skus: [{ code: "FIELD-NOTEBOOK", title: "Field notebook", options: {},
      netContent: grams("100"), grossMass: grams("120"),
      identifiers: [{ scheme: "gs1:gtin", issuer: "starter:internal",
        value: catalogInternalGtin(203), packagingLevel: "unit" }],
      sell: { oneTime: true, subscription: false }, logisticsRef: "starter:fulfilment/notebook" }],
  } satisfies CatalogProductInput;
  return {
    draftId: "d9176a9d-274b-4a4a-90d8-2a0db738f181",
    product,
    basePrices: { "FIELD-NOTEBOOK": 1900 },
    copyPresentation: { title: "Field notebook, second edition" },
  };
}
```

Give each authored SKU exactly one initial gross one-time price in minor units.
To include an image, put it in the starter's `public/media` folder and set
`product.presentation.mediaRef` to its local path, for example
`/media/field-notebook.png`. Run `./lifecycle up` after adding the file so the
running demo has the same image when you apply.
Run `npm run --silent catalogue:check:source` to check the pack fixtures offline.

Both apply variants require an interactive terminal, a running marked demo and
verified administrator sign-in. Start the demo with `./lifecycle up`. On a fresh
demo, create the first administrator from the starter directory:

```sh
./lifecycle operator operator@example.test
```

The command runs the
[first-administrator bootstrap](../../concepts/identity.md#first-administrator-bootstrap)
as the runtime login. As the database owner it then adds the Commerce and
communications roster entries for that one invited or active administrator. Run
it again for an administrator whom you invited later. It refuses with
`starter_operator_exists` when the store has administrators and none has this address.

Bootstrap creates the invitation. Normal mailbox sign-in activates it and
creates the session. On an initialized demo, use an existing administrator or
the [invitation recovery procedure](../../concepts/identity.md#first-administrator-bootstrap).

Run the selected apply command below with the same `--configuration` as the
running host when using a nondefault configuration. Apply checks that the database
belongs to the configuration before requesting a challenge. Enter the email for the active administrator
account or its current invitation. After requesting a token, read it in a
separate private terminal from the same directory:

```sh
./lifecycle sign-in-code operator@example.test
```

If a new matching message appears, enter its token at the hidden prompt within
ten minutes. If none arrives, confirm the address and retry with the same apply
flags once both rolling limits allow it. The limits are one issued challenge per
minute and five per hour per address.

- `npm run catalogue:apply -- --prepare-only` signs in, then on a fresh proposal
  saves and prepares the Release draft. It writes the draft and stops before
  approval, publication and price writes.
- `npm run catalogue:apply -- --json` runs the full workflow. Check the saved
  revision, expected head, currency and proposed gross one-time amounts for
  each SKU. Type `approve` when you intend to publish Release and again when you
  intend to publish Activation. Check the reported initial price receipts
  between the two publications. On refusal, use the reported fix and recheck and
  confirm the selected price list and affected SKU before resuming.

After Activation, the default command verifies the publication receipts and
live prices and reports the effective subscription figures. Verification
checks those saved receipts and amounts. To confirm that the SKU can be
purchased now, request a quote from the running storefront.
Use `--copy` to review and publish the first presentation-only successor.
Declared amounts must match the live amounts. To keep the live prices, restore
those declarations and retry. To change them, follow the
[authorized price-change procedure](#change-a-products-price). Use
`npm run --silent catalogue:apply -- --json` for a single machine-readable
report on stdout.

After a readiness refusal, follow its Fix and Recheck. Exact `catalogue:apply`
retry requires the original administrator and unchanged proposal bytes. After
Release, the CLI cannot recover a proposal with changed evidence. If a
promotion job is unready, check its readiness before running the command again.
A missing initial price can be supplied through the authorized price action. Retry the same approved
Publish body and key once the intended price is ready.

- `catalog_publication_media_readiness_unproven` means the reviewed media
  evidence could not be verified. Check the selected draft's media reference,
  asset list and exact image bytes, including filename case. If the running
  image is stale, rebuild the same demo with `./lifecycle up` using the reviewed
  bytes, then retry the unchanged proposal.
- `starter_catalogue_media_invalid` calls for a nonempty local file under
  `public/media` that matches the reference and its case. For
  `catalog_publication_media_validation_unavailable`, check file access and
  retry once verification is available.

### Quote the same published SKU in both modes

Use the [Release and Activation procedure](#release-price-and-activate-a-demo-product)
with `sell: { oneTime: true, subscription: true }` for `FIELD-NOTEBOOK`.
Before you type the second `approve`, which publishes Activation, have the
operator count the product under **Settings**, **Record stock**, because the
rebuild below records no stock for it.
Keep the initial gross one-time amount at 1900 minor units. With an effective
subscription price policy for the selected list and channel, the starter
derives the subscription amount from that base. Read the effective figure
and policy revision in the catalogue apply output.

After Activation, add `FIELD-NOTEBOOK` to the host's owned `offer.products`
with both purchase modes, its published SKU and product facts, and a quantity
in `purchase.stock.quantities`. Use the same SKU in the editor catalogue.
The demonstration's `subscriptionEditing` helper derives that entry from
`offer.products`. Keep physical identity and localized fields consistent with
the published product. Add a rule to `subscriptionOffers.classic.bySku`
in `owned/store.config.ts`, preserving the other SKU rules. This example
admits one unit on the coffee profile's 28-day cadence.

```text
"FIELD-NOTEBOOK": [{ days: set(28), quantities: set(1) }],
```

Check that the cadence belongs to the plan's checkout domain and the quantity
meets the SKU minimum and plan limits. The Compose image contains a copy of
the owned source. Rebuild and recreate only the application service so the
running host sees your edits and continues to use the published SKU and live
price in the existing database.

From the extracted application root, run `docker compose ls` and set `PROJECT`
to the existing starter project for that directory. Set `PORT` to the port
used at installation. The example uses `4319`. Leave the database and application
running so the rebuild can reuse the application's start command and healthcheck.
These keep the active configuration and, when configured, the public origin's
Host header. The example stops before rebuilding if either contains a dollar
sign that Compose might interpolate.

```sh
export PROJECT=your-starter-project
export PORT=4319
(
  set -e
  : "${PROJECT:?Set PROJECT to the existing starter project}"
  : "${PORT:?Set PORT to the installed listener port}"
  RUNTIME_SOURCE="$HOME/.local/state/openlup/neutral-store/$PROJECT/runtime-password"
  export OPENLUP_STARTER_RUNTIME_SOURCE="$RUNTIME_SOURCE"
  export OPENLUP_STARTER_PREFLIGHT_HANDOFF=/dev/null OPENLUP_STARTER_PORT="$PORT"
  APPLICATION=$(docker compose --project-name "$PROJECT" -f compose.yaml \
    ps --status running --quiet application)
  case "$APPLICATION" in
    ''|*[!0-9a-f]*)
      printf '%s\n' 'Select a project with exactly one running application container.' >&2
      exit 1 ;;
  esac
  PROJECT_DIR=$(docker inspect --type container --format \
    '{{index .Config.Labels "com.docker.compose.project.working_dir"}}' "$APPLICATION")
  if [ "$PROJECT_DIR" != "$(pwd -P)" ]; then
    printf '%s\n' 'Run this from the selected project’s application directory.' >&2
    exit 1
  fi
  APPLICATION_CONFIG=$(docker inspect --type container --format \
    '{"command":{{json .Config.Cmd}},"test":{{with .Config.Healthcheck}}{{json .Test}}{{else}}null{{end}}}' "$APPLICATION")
  OVERRIDE=$(printf '%s\n' "$APPLICATION_CONFIG" | node -e '
    const [port] = process.argv.slice(1);
    function refuse(message) {
      console.error(message);
      process.exit(1);
    }
    let configuration;
    try {
      configuration = JSON.parse(require("node:fs").readFileSync(0, "utf8"));
    } catch {
      refuse("Could not read the running application command and healthcheck.");
    }
    const { command, test } = configuration ?? {};
    const isVector = value => Array.isArray(value) && value.length > 0 &&
      value.every(item => typeof item === "string" && item.length > 0);
    if (!isVector(command) || !isVector(test) || test.length < 2 ||
        !["CMD", "CMD-SHELL"].includes(test[0])) {
      refuse("Use a running starter with a command and an active healthcheck.");
    }
    const portFlag = command.indexOf("--port");
    if (!command.includes("serve-demo") || portFlag < 0 ||
        portFlag !== command.lastIndexOf("--port") || command[portFlag + 1] !== port) {
      refuse("Use the running starter and its installed listener port.");
    }
    if ([...command, ...test].some(item => item.includes("$"))) {
      refuse("The running command or healthcheck contains a dollar sign that Compose could interpolate.");
    }
    console.log(JSON.stringify({ services: { application: { command, healthcheck: { test } } } }));
  ' "$PORT")
  if [ ! -r "$RUNTIME_SOURCE" ]; then
    printf '%s\n' 'Restore access to the project’s existing runtime credential file.' >&2
    exit 1
  fi
  docker compose --project-name "$PROJECT" -f compose.yaml -f - \
    up --build --no-deps --force-recreate --wait application <<EOF
$OVERRIDE
EOF
)
```

This runs the demo host with the project's existing runtime mount and skips
the one-shot installation and seed.

In the running storefront, put one unit of the new SKU in the cart, then
request a fresh quote in each mode. In browser network tools, inspect the
response to `POST /api/actions/offer.validate`. Check the exact SKU and
currency in both replies. The one-time line should have `unitMinor: 1900`.
The subscription line should have the effective amount shown in the apply
output and retain 1900 as `baseUnitMinor`. Compare line money separately from
shipping and promotions. Copy the full JSON request bodies from the two
successful requests into `one-time-quote.json` and `subscription-quote.json`
using fictional demo data.

On a disposable demo, remove only that SKU rule and rerun the application
rebuild above. Keep both modes in the owned product declaration. The cart
validates the subscription selection locally and may stop before it calls
the server. To check the mounted route independently, send both saved bodies
to the same origin shown in the browser's successful request URLs. This example
uses the default loopback origin.

```sh
ORIGIN=http://127.0.0.1:4319
for BODY in one-time-quote.json subscription-quote.json; do
  curl --silent --show-error --request POST "$ORIGIN/api/actions/offer.validate" \
    --header "Origin: $ORIGIN" \
    --header 'Content-Type: application/json' --header 'X-Starter-Request: 1' \
    --header "Idempotency-Key: $(node -p 'require("node:crypto").randomUUID()')" \
    --data-binary "@$BODY"
  printf '\n'
done
```

The one-time response should still quote the SKU at 1900 minor units. The
subscription response should have `ok: false` and `code: "quantity_invalid"`
because the owned rule cannot admit the selection. Restore the rule and
rebuild again before offering that mode.

For a virtual offer composed of several physical lines, follow the
[fixed-price bundle recipe](quote-prices.md#price-a-fixed-one-time-offer).

### Change a product's price

Any active administrator can change an eligible SKU's live gross base price
after Release and Activation, including for SKUs sold by subscription.

1. In `owned/catalogue.ts`, edit the SKU's amount in `catalogueProduct.basePrices`.
   Use whole minor units.
2. From the extracted application directory, run
   `npm run catalogue:apply -- --reprice` in a terminal and sign in to the
   marked demo. Use the same `--configuration` as the running host.
3. Review the live bases, replacement amounts and labelled subscription
   estimates. Type `approve` to authorize the base amounts.
4. Check each receipt for its effective subscription figure and policy revision.
   Verify the current figures with the same flags, omitting only `--reprice`.

During price review, the command reports SKU-local price findings and checks
the remaining SKUs. Other refusals end the run immediately. Either kind of
finding prevents writes from that review. Once approved, the batch stops at
the first refusal and retains its confirmed receipts.
If an apply or its readback fails, follow the cause-specific guidance and the
commands in the report to verify committed prices read-only, then review any
remaining change. For example, if
you used `--configuration coffee`, run `npm run catalogue:apply -- --configuration coffee`
to verify, then `npm run catalogue:apply -- --configuration coffee --reprice` to
start a fresh review. Keep any other flags from the original invocation. For
machine-readable output, keep `--silent` on npm and `--json` after `--`. A receipt
marked “committed; figure not verified” needs this readback.

If the session cannot be verified, use the printed restart command with the
same flags under an active administrator. A receipt tied to another administrator
requires its original issuer. The report retains publications and prices whose
checks have completed.

### Save a first variant from the operator panel

In a tax-inclusive starter with catalogue rules installed, sign in as an
administrator. Choose **Catalogue drafts → New product**. Enter the slug,
SKU, GTIN and issuer. Select the size and whole unit, enter both names in
each language and supply the image path, net quantity, gross weight and
warehouse reference. Choose **Use store default** for the displayed tax
category. A registered tax class override needs the full editor.

Select **Save product draft**. Keep the draft ID and revision. Saving reserves
the SKU code without adding warehouse stock or listing the product.
**Preview saved revision** checks that exact revision. Use `openlup:g` for
net mass from 1 to 2147483647 whole grams. Gross weight must equal or
exceed net mass. You can save a count in `starter:each` on the first draft,
but the preview requires net mass even if you enter gross weight.
If an upgrade retains a type without size choices, the form reports
`starter_catalogue_declaration_required`. Use the full editor until you
install a catalogue type with size choices.

If the reply is lost or you see `catalog_revision_conflict`, choose **Open
product draft** with the same ID and compare the latest values before saving
again. **Abandon draft** closes the draft and keeps its SKU reservation.

For `starter_catalogue_media_invalid`, choose an existing file under
`/media/`. For `duplicate_sku_code`, use an unused SKU. For
`starter_catalogue_advanced_draft`, read the full draft in **Bundle
administration** to preserve fields outside this form.

For one tax-inclusive SKU, reopen the saved draft and choose **Check
publication**. Verify the revision and approve **Release without sale**.
Preview and confirm the initial gross price in minor units. Ask the warehouse
to sync the same SKU. Check the available quantity and last observation,
then choose **Save activation draft**. Check publication again, review
the activation and approve that revision before choosing **Activate sale**.
The panel checks a fresh one-time quote. Reopen the same draft after a lost
response and repeat only the missing step.

### When order history blocks a price check

**Release without sale** publishes the draft. Selling a size still requires
a price, fresh stock, activation and a successful quote. Both initial pricing
and [price changes](#change-a-price-for-new-sales) check orders across the
store. The code identifies the failed check. It cannot tell you which order
triggered it.

Give the order team the exact code and the time of the check. Keep customer
details out of the report. Ask them to compare the original records privately.

- For `native_order_guard_unverified`, compare recent orders with the saved
  quotes, draft receipts and payment records. Check that the corresponding
  order creation events are present. For a one-time purchase using purchase
  selection schema version 2, check that the quote and draft carry the same
  `selectionAcceptanceDigest`. For a new subscription without a welcome
  discount, check `subscriptionAcceptanceDigest` on both records. Verify that
  the saved consent, paid cycle and completed renewal setup all belong to
  that purchase, even if the buyer has another subscription. A previous
  welcome discount belongs to the original order only.
  Upgrade the checkout host and apply the
  platform migrations together. An earlier order may lack this evidence.
  Leave it intact and recheck after the order is more than 24 hours old.
  If a new purchase still blocks pricing, escalate with the check time and
  reason code. Keep tokens and internal digests private.
- For `native_order_claim_guard_unverified`, also compare the discount and its
  redeemed promotion record. For a one-time purchase with a discount code and
  no purchase selection, check that the quote and draft carry the same
  `promotionAcceptanceDigest`. An order from before the host upgrade lacks it.
  Recheck after that order is more than 24 hours old.
- For `native_order_admission_unverified`, verify the original checkout
  submission and its matching receipt. Missing history and unsupported
  purchase paths can both prevent verification.
- For other order checks, follow the panel's guidance on amounts, offer
  policies or promotion records. Involve the promotions team for discounts.

Keep the original history intact. If records are missing, have the order team
check the source or a verified backup. Never reconstruct acceptance from
today's prices. For a comparison, run a [separate fresh demo](#run-the-local-demonstration)
with the same configuration. Release a test SKU and preview its initial price
before placing any orders. Expect a confirmation step. A successful preview
there leaves the original store's history unverified.

After verification, reopen the saved draft and choose **Check publication**,
or choose **Review again** for a price change. If the panel reports that it
recorded the price, check the current entry before making another change.

### Sell a second size and manage each SKU

In the tax-inclusive starter with **Add size**, keep the original draft open.
The simple form supports one extra size for one-time sale. Both sizes share
the product names, slug, image and default tax category. Use the full editor
under **Bundle administration** for additional variants or other draft fields.

1. With the first SKU active, choose **Check publication → Add size**. Select
   a different size. Enter an unused SKU, a distinct unit GTIN and its issuer,
   net mass, gross weight and warehouse reference. **Variant name (all languages)**
   sets one title for the new size across all locales. This size requires
   `openlup:g`. Enter 1 to 2147483647 whole grams net and at least that many
   grams gross. If the form refuses a weight, correct it and retry on the same
   revision.
2. Choose **Save new size**. Repeat the release, price, stock and activation
   steps above for this SKU. Review **Other size** before each approval.
3. In the storefront catalogue, follow the new size's link. Verify the SKU
   and price, choose **Add to cart** and complete a one-time demo purchase.
   Keep the order ID and the link with `?sku=` to check withdrawal.

You can correct the second size only before **Release without sale** succeeds.
If review or release fails, reopen the draft and
choose **Check publication → Correct new size**. Keep the reserved SKU.
For a duplicate GTIN, verify the barcode and issuer against the packaging.
Enter the corrected values, choose **Save new size** and review the new
revision before approving it. The original size remains on sale.

For each change below, choose **Check publication** on the same draft and
use the control beside the intended SKU. After saving or preparing, choose
**Check publication** again. Review the saved revision and the other size,
then choose **Approve saved revision** before publishing.

- **Change a warehouse reference.** Verify the new reference with the
  warehouse for that active SKU. Edit **Warehouse reference**, choose
  **Save mapping**, compare the old and new values and choose **Publish mapping**.
  Check the published reference. The form cannot verify the warehouse's records.
- **Reverse the latest mapping change.** While that publication is current,
  **Prepare correction** retrieves the previous reference for the same SKU.
  Confirm it with the warehouse before **Publish correction**. This issues a
  compensating publication and preserves both receipts. After a later publication,
  use **Save mapping** with a verified reference if the SKU is active.
- **Stop new sales of one size.** Keep another size active. If necessary,
  activate or restore another size first. Choose **Prepare withdrawal** for
  the target SKU, then **Withdraw this size**.
  Reopen the saved link and check that the buyer sees a support link and
  cannot buy that SKU. Remove it from any saved cart before checkout. Verify
  the other active size still accepts a quote. To service a past purchase,
  search **Orders** by order ID and open the original order.
- **Resume sales.** Choose **Prepare restoration**. After checking publication,
  verify the current gross price and fresh positive stock for the withdrawn SKU.
  Choose **Review activation**, approve, then choose **Restore this size**.
  Check the new one-time quote. A stock sync alone cannot restore a size.

To stop all sales of the product, use the full editor to prepare a version 4
product withdrawal. Set `set_product_lifecycle` to `withdrawn` with the current
product state and every SKU in `children`, sorted by SKU code with its current
`expectedState`. Review and [publish the advanced draft](#publish-a-saved-catalogue-draft).

### Offer a size by subscription

Use an active, individually sellable SKU in the tax-inclusive starter. Check
its recurring price and stock, and connect a payment method that supports
unattended renewals. A one-time sale alone does not enable subscriptions.

1. Choose **Check publication → Review subscription** beside the exact SKU.
   Check publication again. Compare the SKU, quantities and delivery intervals
   with the installed classic offer. Choose **Approve saved revision**, then
   **Allow new subscriptions**.
2. In the storefront builder, select subscription, an offered interval and an
   allowed quantity. Check the first payment, later amounts, renewal dates
   and change deadline before accepting. A changed offer needs a fresh quote.
3. After a successful test purchase, open the agreement in the account and
   preview a quantity change. Verify the selected size and its next price.
4. To stop new subscriptions, choose **Review removal** beside that SKU.
   Check publication, approve and choose **Stop new subscriptions**. Check
   that a fresh one-time purchase is still available. Existing agreements
   retain their terms. Use the account editor for a separately agreed change.

The published `starter-classic-v1` membership uses the installed classic
rules without rebuilding for each new SKU. Keep explicit per-SKU rules in
the store configuration for custom constraints. This form does not configure
sized boxes or change their contents.

### Change a price for new sales

In the product panel choose **Change price** beside the active size. **Prices**
lists the products in the storefront, including those that the store was installed with.
A later `./lifecycle up` or upgrade keeps the new price.
Check the gross price in minor currency units, the price list, entry,
effective time, recurring discount and rounding rule. A pending price
blocks a replacement. Review again when it takes effect.

Enter a new unit price and choose **Preview price change**. Compare the
amount per payment with the total for two units over 56 days. The example
separates the product, recurring discount and shipping. Tax is included
in the gross price. A larger payment can cover more days. The example
does not enable a new plan or predict a particular customer's bill.

The agreement counts are read-only. No existing agreement migrates.
Review unresolved terms separately. **Confirm price change** takes effect
immediately for new sales. A changed price, policy or population requires
a new review. After a lost reply use **Retry confirmation** to recover
the same receipt, then check the current entry. Previously accepted orders
and renewal obligations keep their prices.

### Publish a saved catalogue draft

If you change an input, follow [Change a product rule](#change-a-product-rule)
or [Correct a price-list refusal](#correct-a-price-list-refusal) for its checks.

Run `./lifecycle up` to install the catalogue rules and provision the private
publication connection for the demonstration host. Sign in as a human
administrator. The following actions use the same verified operator session as
the draft editor. Send JSON to `POST /api/actions/<operation>` from the starter
origin with the matching `Origin`, `X-Starter-Request: 1`,
`Content-Type: application/json` and an `Idempotency-Key` header. Use a fresh
UUID for each new request unless retrying a command.

1. Send `{action: "get", draftId}` to `operator.catalogDrafts` to read the saved
   version 3 or 4 draft and its revision. Send `{action: "prepare", draftId, expectedRevision}`
   to `operator.catalogDrafts` using the saved revision. Review the returned
   `issues` and `preparation`. The response includes the `expectedHead` resolved
   from the saved product. Prepare reports a missing or ineffective price list
   in `issues` at the affected field, for example
   `skus.0.priceOperations.0.priceListId`. Correct the issue before approval.
2. Have the administrator review the proposed effects and send
   `{action: "approve", productId, candidateRef, candidateDigest, postStateDigest}`
   to `operator.catalogPublication`. Use the product ID and digests from
   preparation. Keep the decision receipt.
3. Send the reviewed publication to `operator.catalogPublication` with a
   distinct key. Keep the request body and its key until you have the receipt.
   Choose the body that matches the saved draft.

   - For a release without sale, a mapping change, its correction or an advanced draft, send
     `{action: "publish", productId, candidateRef, candidateDigest, expectedHead, changes: []}`.
     Advanced drafts can include lifecycle assertions in `changes`. **Load
     draft example** returns a release payload that omits `grossMass` and
     `logisticsRef`. Supply both for each SKU before building the release and
     activation as shown in the [product authoring recipe](../extend/catalogue-extension.md#author-a-product).
   - For withdrawal in the simple form, send
     `{action: "publish", productId, candidateRef, candidateDigest, expectedHead, changes: [{variantId, expectedRevision, state: "withdrawn"}]}`.
     Identify the target SKU as described below.
   - For activation or restoration in the simple form, send
     `{action: "publish", productId, candidateRef, candidateDigest, expectedHead, changes: [{variantId, expectedRevision, state: "active"}], price: {priceListId, policyRevisionId, entryId, unitPriceMinor}}`.
     Use `{action: "exact", head: expectedHead, cursor: null}` to read the
     target SKU's `reference.skuId` and `reference.revision` for `variantId`
     and `expectedRevision`. Read `priceListId` and `policy.revisionId` with
     `{action: "price-target"}`. Use the latter as `policyRevisionId`. Review
     `priceSetup.current` from `{action: "price-preview", variantId, priceListId}`
     for the entry ID and gross amount. Publication checks this price and
     fresh positive stock before committing. A refusal leaves the SKU off sale.
4. If the response is lost, sign in and send
   `{action: "receipt", productId, commandKey}` with the original publication
   key in the body. Use a fresh transport header for the lookup. The authorized
   result is `found` with the full receipt or `absent`. Retry with the same
   issuing administrator, original publish body and original header key. A
   committed command returns the same receipt with `replayed: true`.
   The starter checks `price` when issuing an activation or restoration. It is outside
   the native command fingerprint. Changing only that field on a replay
   returns the original receipt and cannot change the price.
5. Use `{action: "current", productId}` to read the current head. Send
   `{action: "exact", head, cursor: null}` with the receipt's head to get the
   product and SKU facts as issued. The example uses schema version 2.
   A governed version 4 draft issues schema version 3 facts with lifecycle
   states and option digests. Continue with `nextCursor` and the same head
   until the cursor is null. Read newest-first receipt summaries with
   `{action: "history", productId, cursor: null}` and its continuation cursor.

### Correct a price-list refusal

Catalogue apply reports `active_price_list_ambiguous` when more than one price
list is effective for the settlement region and currency. End the overlap so
one list is effective, then rerun the price review.

Prepare reports `price_list_not_found` for a missing list or
`price_list_not_active` for a list that is inactive, outside its validity window,
or for a different settlement region or currency. Each issue names the field
with zero-based SKU and operation indexes, such as
`skus.0.priceOperations.0.priceListId`. Publish also refuses the list, and a
`price_list_not_found` publish response identifies the rejected ID as `subject`.
Find the effective list for the selected configuration in `owned/demo-seed.ts`.
The demonstration's `buildDemoSeed(config).priceLists[0].id` is derived from
the configuration ID and market currency. Revise the affected operation to use
that list and a fresh price operation `commandKey`.
When changing lists, set `expected.entryId` and `expected.unitPriceMinor` from
the SKU's current one-time base price on the destination list, using `null` for
both when there is no current entry, and resolve any pending base price there
before publishing.
After each change, run `npm run typecheck` from the extracted application root.
Send `{action: "revise", draftId, expectedRevision, payload}` to
`operator.catalogDrafts` with the corrected draft as `payload`. Prepare and
approve the new revision, publish with a fresh publication key, then read the
issued facts as described in [Publish a saved catalogue draft](#publish-a-saved-catalogue-draft).

## Replace acquisition location choices

`owned/acquisition-addresses.ts` contains fictional choice IDs, localized labels
and opaque source, reference, revision and provenance tuples. Keep IDs unique
and stable. The browser submits a choice ID, email and explicit consent; the
host selects the tuple and refuses extra fields. Applicant names are not
collected. Submission persists through the native acquisition port.

Load your own registry and onboarding through the database owner connection.
The demonstration installer admits only its install identity and marked
database. An identical tuple can be installed again; changed provenance or an
inactive row refuses with `starter_acquisition_seed_conflict` and rolls back
the transaction. Editing the list grants no runtime registry writer or delivery
qualification.

## Provision operator rosters

For the first administrator of a local starter, run
`./lifecycle operator <e-mail>`: it creates the invitation and both roster
entries below. Request a code on `/admin`, then read it with
`./lifecycle sign-in-code <e-mail>`. The steps below serve every other
administrator and every store that does not run the starter's Compose project.

Activate an invited native human administrator through the operator sign-in
page first. Request a code with the invited email, read it privately
from the demonstration mailbox, then enter it on the page. A host that sends
no six-digit codes shows the token form instead.
The host provides no public operator bootstrap or roster writer.
Before each shift, open **Diagnostics** in each administrator's own session.
Verify the principal and check Commerce access for notes and holds separately
from notification access. Ask the database owner to provision missing entries
below. Reload and verify the same principal before reopening the order.
Live payment actions require their own host integrations; `host/server.ts` wires direct PostgreSQL staff invitations and revocation automatically when a database connection is configured.
See **Check operator access and stock** in the starter’s customization guide.

From the extracted demonstration application, open the database owner connection;
never provision rosters through the runtime login:

```sh
docker compose --project-name "$PROJECT" exec -T database psql -X -U starter_install -d neutral_store
```

Find the activated administrator by the normalized invitation email:

```sql
SELECT p.principal_id, p.email, m.role, m.membership_state
FROM public.platform_human_principals p
JOIN public.platform_human_memberships m USING (principal_id)
WHERE lower(btrim(p.email)) = lower(btrim('operator@example.test'))
  AND m.membership_state = 'active' AND m.role = 'admin'
  AND NOT EXISTS (SELECT 1 FROM public.platform_control_operators o
                  WHERE o.principal_id = p.principal_id);
```

Require an unambiguous matching administrator and substitute its unchanged principal UUID below.
Support reads require the additional communications roster entry:

```sql
INSERT INTO public.platform_communication_operators (principal_id, active)
VALUES ('<activated-principal-id>'::uuid, true)
ON CONFLICT (principal_id) DO UPDATE SET active = true, updated_at = now();
```

Withdraw that support access through the same owner connection:

```sql
UPDATE public.platform_communication_operators
SET active = false, updated_at = now()
WHERE principal_id = '<activated-principal-id>'::uuid;
```

This roster does not grant membership or sign-in authority. The host rechecks
human membership before support access; `customer_support_read_failed` does not
identify every failure as a missing roster entry.

Hold, release and the other Commerce operator commands also require a Commerce
row for that same active human administrator:

```sql
INSERT INTO public.commerce_operators (id, label)
VALUES ('<activated-principal-id>'::uuid, 'Human administrator')
ON CONFLICT (id) DO NOTHING;
```

Never delete this row. Withdraw command authority by revoking the human
membership through the identity owner. Existing holds retain attribution to the
Commerce row; deleting it clears that attribution and can make a human
`fulfillment_exception` hold eligible for automatic release. Each command and
replay rechecks authority. A distributor or a roster row alone cannot authorize
these administrator commands.

For **Exceptions**, leave the store without an assignment roster if an
external ticket system owns support cases. To use native assignments instead,
have the database owner verify two distinct active administrators with the
query above. Check the store configuration ID and substitute both principal
UUIDs. This write enables native assignment for the selected store.

```sql
INSERT INTO public.support_assignment_roster (store_id, lead_id, supervisor_id)
VALUES ('<configuration-id>', '<duty-lead-id>'::uuid, '<escalation-admin-id>'::uuid);
```

The native roster supports up to 200 active administrators. To change
shifts, update the existing row's lead and escalation administrator IDs. Deleting and
reinserting the row starts a new enrollment with separate assignment history.
The background worker runs the **care** pass below. Verify the lead and UTC deadline before
the first claim. For a lost reply, reopen the case and check the owner and
history before acting again. See the support exceptions guide in the
extracted application for transfer, acceptance and recovery steps.

## Run a bounded background pass

While the store runs, its background worker repeats these passes for the served
configuration. It stands by when another worker holds the lock, and it restarts
after a crash. The output of the host shows one line when the result of a job changes, when the worker stops and when a pass does not end. Give the host
a direct database connection or a pooler in session mode, because these jobs hold
session locks. Use a command below for one pass at once, for another configuration, or when the host
runs without `--worker`.

From the application directory, load the recorded project name and set
`CONFIGURATION` to the selected owned configuration ID. Choose the pass you need.

| Command | Work selected |
| --- | --- |
| `docker compose --project-name "$PROJECT" exec -T application ./lifecycle renewal --configuration "$CONFIGURATION"` | Drain receipts and post-purchase notices, then attempt a bounded sandbox renewal pass when enabled. |
| `docker compose --project-name "$PROJECT" exec -T application ./lifecycle care --configuration "$CONFIGURATION"` | Check staffed exceptions. Run auto-resume, subscription notices and winback when care is enabled. |
| `docker compose --project-name "$PROJECT" exec -T application ./lifecycle checkout-recovery --configuration "$CONFIGURATION"` | Reconcile reminders, enqueue eligible waves, expire checkouts and process reminders, initial declines, expiry and cancellation mail. |

For a nondefault local port, add `--port "$OPENLUP_STARTER_PORT"` to `renewal`,
`care` and `checkout-recovery` so locally generated links use that port. A
configured `publicOrigin` takes precedence.

These commands change the demonstration database and private message captures.
If the host runs without `--worker`, a standalone scheduler can invoke `./lifecycle renewal|care|checkout-recovery`
with the same `--configuration "$CONFIGURATION"` and its existing restricted
`--database-url "$RUNTIME_URL"` binding. Select one command per invocation.
By default, messages are captured locally. This does not establish delivery.
With the [opt-in email test adapter](../../concepts/starter-ownership.md#paid-order-messages-and-shipping),
both `renewal` and `checkout-recovery` can send real order mail to one approved
address. The host can also send sign-in messages to that address.
Invoking `renewal` with `--diagnostics` still runs the pass and reports
`paidMail.emailMode` and any configuration error in `paidMail.emailIssue`.
The same test route applies to subscription changes, upcoming reminders,
payment method warnings, stock delays and operator escalation in `care`.
Check `emailMode` and `emailIssue` in its result. Disabled or unavailable
delivery defers the notice batch. Auto-resume and the private winback pass
still run. Find timing and warning caps with
`npm run settings -- show renewal.subscriptionCare.notices --json`.

`owned/renewal.config.ts` controls renewal enablement, population, retry timing,
batch limits and leases. Startup requires exactly three `retryBackoffHours`
entries or refuses with `starter_database_retry_budget`: database guards exhaust
on attempt four. This does not install a provider ladder; provider-recorded
failures retain the SQL default `[24,72,168]` hours described under
[durable retry timing](../../concepts/subscriptions.md#durable-retry-timing).
Renewal is disabled by default. Receipts and post-purchase mail run in either configuration.
From the application directory, find the owned switch with
`npm run settings -- list --goal 'enable scheduled sandbox subscription renewal' --json`.
Use `npm run settings -- show renewal.enabled --json` to check the selected
configuration. Set `enabled: true` in the selected configuration's
`owned/renewal.config.ts`, or in `owned/store.config.ts` in the skeleton layout, and
start the store again.

After that start, the background worker charges due subscriptions without a further
command, in the sandbox or with the connected payment provider. If you start the
host without `--worker`, only the renewal command above does this. If the process
ends before the store saved the result of a payment, the next runs ask the provider
and [finish the renewal](../../reference/limits.md#renewal-payments-without-a-final-result).
A purchase must
complete payment and reach its scheduled cycle before it is eligible.
Use an isolated demonstration and a successful sandbox outcome to read back
one paid renewal and its later cycle date. Running the pass again before that
date must leave the count of renewal orders unchanged.

Keep renewal and care lease durations within the validator's
bounds. The native job ledger and session exclusion prevent overlapping renewal
or care invocations for the same selection.

Append `--diagnostics` to the renewal command to see `disabled`, `busy`, `idle`,
`completed`, `refused` or `row_failure` and the existing run counts. A retry
result can also include a `reason` and `nextStep`.

| Retry reason | Next step |
| --- | --- |
| `provider_pending` | Wait for the provider result or the next eligible readback. |
| `provider_evidence_unavailable`, `provider_attempt_missing` | None. The store asks the provider again. |
| `provider_capture_manual_review` | Review the recorded capture and local settlement before retrying. |
| `provider_money_mismatch` | Compare the pinned payment identity, amount and currency against the provider record. |
| `prepared_receipt_missing` | Check the stored preparation receipt on the renewal operation. |
| `prepared_attempt_mismatch` | Review the prepared and active attempt identities before applying any provider result. |
| `recovery_requires_review` | Review the existing recovery before authorizing a new attempt. |
| `retry_row_failed` | Inspect the local renewal-job failure and rerun after resolving its cause. |

With a connected payment provider, a due retry with the status `deferred` was not
sent. Each run checks it again:

| Reason of a deferred retry | Next step |
| --- | --- |
| `earlier_payment_unresolved` | None. The store asks the provider again. |
| `earlier_payment_account_unknown` | The earlier payment has no saved account, or it belongs to another account or mode. Nothing cancels it. Agree another way to pay with the customer. |
| `provider_close_unsupported` | The payment adapter cannot cancel a payment. Agree another way to pay with the customer. |
| `retry_overdue` | The retry is older than `renewal.retryMaxAgeHours`, and the link in the customer's message has ended. Send a new payment link. If the page refuses the customer's confirmation, see [failed renewals](../../reference/limits.md#failed-renewals-with-a-payment-provider). |
| `renewal_consent_withdrawn` | The terms no longer hold the permission that the renewal started with. Ask the customer to allow renewal charges. |
| `payment_method_unavailable` | Check the saved payment method of this subscription. |
| `customer_confirmation_ended` | The confirmation of the customer can no longer be used. Send a new payment link. |

For recovery links, pass `--port` when the host uses a nondefault port;
a configured `publicOrigin` takes precedence. Care links also use that configured
origin when present. Keep the [retention and consent limits](../../reference/limits.md#subscription-care)
in view when selecting care behavior.

In the 1.2.0 starter, own `inventory.renewalProtection` in
`owned/store.config.ts` (`{ revision: 'starter-1', renewalProtectionDays: 14 }`
in each demo configuration). Its explicit installation step installs that policy;
application startup only reads it and refuses with `starter_installed_policy_drift`
when either the revision or days differ. Change the owned value, deliberately run
the installation step with installation authority, then restart. An absent database
key has revision `default`, so it does not match `starter-1` until installed.
See [native stock priority](../../concepts/checkout.md#native-stock-priority) for
validation, privileges and the request horizon contract. This 1.2.0 addition
does not alter the historical 0.43.0 recipe above.
