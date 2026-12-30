# Versioning and end of life

## Two release channels

OpenLup 1.0.0 begins the stable npm package line. The
[stability reference](../packages/core/docs/guide/reference/stability.md#public-api)
owns the compatibility commitment and its experimental and testing exclusions.
The separate, optional source-preview channel supplies source snapshots, not a
supported npm installation. "Preview" in its name describes that snapshot
channel; it is not a maturity label for the stable 1.x packages.

## Stable semantic versioning

Moved to [Versioning and stability](../packages/core/docs/guide/reference/stability.md#version-numbers).

## Support window

Moved to [Versioning and stability](../packages/core/docs/guide/reference/stability.md#support-window).

The latest 1.x minor receives fixes, including security fixes, and new features.
Earlier minors receive no fixes; upgrade to the latest minor before reporting a
defect. There are no LTS or maintenance branches and no previous-major backport
commitment. The project maintainer remains accountable through [SECURITY.md](../SECURITY.md).
Release-evidence retention is owned by [distribution evidence](../docs/platform/DISTRIBUTION_EVIDENCE.md#exact-published-set-qualification).

## Release cadence

- Major releases are planned and ship at most once a year.
  No further major release ships in 2026. A major release removes only previously
  deprecated contracts, after a compatibility bridge through at least one
  supported minor release.
- Minor releases ship when the main branch is ready, not on a fixed date.
  Small, frequent minors are preferred to large, infrequent ones, so that each
  upgrade stays small for adopters. Main is ready when all of these hold:
  - it contains at least one complete capability or fix;
  - work in progress is inactive by default and its migrations are complete
    and additive;
  - hosted CI on that commit is green and the released-API check passes;
  - an adoption rehearsal with that commit's packed packages has passed.
- Minor numbers have no upper limit: 1.9.0 is followed by 1.10.0. Only a
  planned major release changes the major number.
- Patch releases contain fixes only, subject to the
  [security-hardening exception](../packages/core/docs/guide/reference/stability.md#security-hardening).

## Exceptional cessation

Moved to [Versioning and stability](../packages/core/docs/guide/reference/stability.md#exceptional-cessation).

This file solely owns the cessation trigger and mechanics: six consecutive
months of unanswered issues; governance defines no second trigger. The maintainer
must record the decision here and at the top of the root README, with the
decision date, exact end-of-maintenance date and last supported releases.
Archive the repository on or after that date; if no stable channel existed,
archival may follow as soon as the condition is recorded.

If maintenance ends before an advertised stable support window is complete,
correct the support claim in that record. This is the fail-honest path for the
bus-factor-one project described in [governance](GOVERNANCE.md); it does not
permit casually shortening a support window.

## Package set

[Package releases](#package-releases) owns the coherent set, exact peer pins and
tag conventions. Upgrade the set together.

For the contributor-to-release sequence and diagnostic execution map, start with
[Development, diagnostics and releases](../docs/platform/DEVELOPMENT_AND_RELEASE.md).
This policy owns release permissions, channel rules and recovery.

## Upgrades

Moved to [Versioning and stability](../packages/core/docs/guide/reference/stability.md#upgrades).

Stable upgrades are supported one major at a time, in order; skipping a major
is unsupported even if it appears to work.

Database compatibility and code-rollback limits are owned by the
[database upgrade guide](../packages/core/docs/guide/upgrade/database-migrations.md#check-application-compatibility).

## Source preview upgrade notes before 1.0.0

These notes apply only to the numbered source previews that preceded the stable
1.0.0 package line. Stable package upgrades follow the
[upgrade guide](../packages/core/docs/guide/upgrade/README.md).

### Source preview 7 upgrade notes: public coordinates

Status: released in `openlup-source-preview/7`; these notes describe the transition
from `openlup-source-preview/6`.

Rename every lowercase-prefixed `openlup_` environment key to `OPENLUP_` in an
adopting deployment's configuration. In particular, use `OPENLUP_ENVIRONMENT`,
`OPENLUP_BASE_URL` and `OPENLUP_BFF_BASE_URL`; the previous spellings are no
longer read. Existing `APP_ENVIRONMENT` and `APP_BASE_URL` precedence is unchanged.
The internal provider-attempt namespace constant and test override globals use
`OPENLUP_` too; provider-attempt identifiers retain the same namespace value.

Configure the canonical production hostnames in
`config/site-routes.json.productionHosts`. Live Tpay callbacks and the watchdog's
preview-email production-domain check both use this list. There is no implicit
production domain: an empty list refuses live Tpay callbacks and supplies no
production domains to the email check. Confirm that registered Tpay callback URLs
use HTTPS and resolve directly without redirects. The reference hostname is an
evaluation placeholder, not production configuration.

The unused appRouteMocks fixture is removed; it has no imports in
the public tree. The publication catalogue and source release contract reflect
that deletion. No database schema changes accompany these upgrade actions.

### Source preview 7 upgrade notes: shared core schemas

Status: released in `openlup-source-preview/7`. Stock and ATP contracts now use `@openlup/core/inventory`.
ATP no longer inserts an implicit country region. Set server-only
`INVENTORY_REGION` for the admin ATP route or provide an explicit request region;
without either, the optional region stays absent. An explicit request region
wins, and malformed configured regions refuse the route.

Company identity extensions reuse the neutral core input schema and the public
`normalizeCompanyIdentityLookupRequest` export. National tax-id checks and
optional registry fields remain in the extension layer. The core helper is an
experimental API outside the SemVer promise.

### Source preview 9 upgrade note: moved payment and communications modules

The old payment paths no longer resolve in `openlup-source-preview/9`. Import
from their new owners instead:

| Old path | New path |
| --- | --- |
| `src/domains/payment/components/PaymentForm` | `src/checkout/adapters/stripe/PaymentForm` |
| `src/domains/payment/components/RecoveryPaymentSetupForm` | `src/checkout/adapters/stripe/RecoveryPaymentSetupForm` |
| `src/domains/payment/components/StripePaymentStep` | `src/checkout/adapters/stripe/StripePaymentStep` |
| `src/domains/payment/components/useStripePromise` | `src/checkout/adapters/stripe/useStripePromise` |
| `server/domains/payment/paymentAdapterRegistry` | `server/runtime/payment/paymentAdapterRegistry` |
| `server/domains/communications/newsletterProviderRegistry` | `server/runtime/communications/newsletterProviderRegistry` |

The neutral `PaymentFormCopy`, `PaymentFormSettlement` and
`RecoveryPaymentSetupFormCopy` types live in
`src/domains/payment/paymentFormContracts.ts`.

Forks with local edits to an old path must port those edits to the new owner.
Keeping a fork's old file does not change callers that import the new path. In
particular, keeping the old Stripe loader creates a second cache. Move any
registry tests appended to the old payment registry test to
`server/runtime/payment/paymentAdapterRegistry.test.ts`. A module mock of an old
path intercepts only imports through that path; mock the new path to intercept
current callers. The newsletter provider registry had no compatibility re-export.

### Source preview 10 upgrade notes: catalog draft validation

Status: released in `openlup-source-preview/10`. The dark catalog draft command now refuses trade identifiers
that the previous preview accepted. Correct a refused draft and send it again
under a new command key:

- A `gs1:` scheme other than `gs1:gtin` refuses with
  `trade_identifier_scheme_unsupported`. Record GTIN-8, GTIN-12, GTIN-13 and
  GTIN-14 values under `gs1:gtin`, with their digits unchanged.
- One GTIN in two spellings, such as its 13- and 14-digit forms, or with
  different issuer text, is one identity and refuses with
  `duplicate_trade_identifier`. Keep one identifier per GTIN in a draft.
- A `case` identifier without a `quantity` of at least 2, or a `unit`
  identifier with a `quantity` other than 1, refuses with
  `trade_identifier_quantity_invalid`. State how many units each case holds;
  a unit identifier may omit its quantity.

Identifiers gain the optional integer `quantity` for that purpose. Stored draft
revisions are not rewritten: a revision recorded without a quantity still reads
back, and a committed command key still replays its original receipt. The rules
apply to new create and revise commands only. Each SKU without a unit-level
`gs1:gtin` identifier now reports `unit_trade_identifier_missing` in commercial
readiness; it is advisory, and validity and readiness statuses do not change.

A product type may declare one quantity dimension with `role: "net_content"`,
whose units must all be net-content units; otherwise installing the type throws
`invalid_catalog_type_definition`. A SKU option on that dimension must state
the same quantity as the SKU's `netContent`, or the draft refuses with
`net_content_option_mismatch`; units are never converted. Types without the
role validate as before. No database schema change accompanies these notes.

### Source preview 10 upgrade notes: declared primary SKU and stored sellability

Status: released in `openlup-source-preview/10`. It changes the row-assembled catalog read ports
(`createSupabaseCatalogReadPort` and `createPostgresCatalogReadPort`, through the
`assembleProduct` they share), the catalog pricing joins
(`joinCatalogPricing`, `joinCatalogListPricing`), and the readers built on the
catalog read port: `createLegacyCommerceQuoteCatalogReadPort` and
`createCatalogRecommendationVariantReadPort`, which
`createCatalogBackedRecommendationPort` uses. No database schema change
accompanies it.

A product's primary SKU now comes only from `catalog_products.primary_sku_id`,
never from the order in which SKU rows arrive, and each product's variants are
listed in SKU id order by both adapters; the direct Postgres adapter already
read them in that order. On the default active-only read, an active product
that has active SKU rows but whose `primary_sku_id` is null, or names none of
those rows, refuses the read with `CatalogPrimarySkuUnresolvedError` (code
`catalog_primary_sku_unresolved`, exported from `src/domains/catalog/ports.ts`).
A product with a single SKU is no exception: an empty pointer is refused, not
completed. A list read (`listProducts`, `listAllergens`) refuses as a whole and
a slug read refuses for that product; the quote, recommendation and product
compatibility routes built on the port answer the generic
`503 UPSTREAM_UNAVAILABLE`, without the product slug. A product without SKU rows
keeps the neutral placeholder, and the historical `includeArchived: true` read
keeps the declared primary or the placeholder and never refuses. The pricing
joins no longer replace a primary SKU that matches no variant, such as that
placeholder, with the first variant.

Before upgrading, list the active products the default read would refuse: every
active product that has at least one active SKU and whose `primary_sku_id` does
not name an active SKU of that product. Where such a product has exactly one
active SKU, set `primary_sku_id` to it; choose the primary of a product with
several yourself. Neither the managed chain (`supabase/migrations`) nor the
portable PostgreSQL chain (`db/platform/migrations`) backfills the pointer. Its
foreign key `(id, primary_sku_id)` references `catalog_skus (product_id, id)` and
is not deferrable, so insert a new product's SKUs first and set the pointer in
the same transaction, so that no read sees the active product without it.

The quote and recommendation readers named above now honour each SKU's stored
`sellable_standalone` and `sellable_in_subscription` flags: a quote refuses a
line in a mode its SKU is not sellable in, and a recommendation leaves such a
SKU out of that mode. The managed chain defaults both flags to `true`. The
portable chain defaults `sellable_standalone` to `true` but
`sellable_in_subscription` to `false`, so a SKU inserted there without both flags
is now sellable one-time only; set both flags explicitly. A catalog read port of
an adopter's own that returns no `sellability` on its SKUs keeps today's
behaviour, both modes. The row-assembled read ports and the static reference
adapter now set `sellability` on every variant they return, so a test that
compares such a variant with a literal by deep equality needs the field. Public
catalog responses do not change: the response schema strips `sellability`.

## Maintaining source previews

Contributors propose generic changes through public PRs and the DCO/checks in
`CONTRIBUTING.md`. Maintainers release independently of adopter deployments.
Adopters deliberately select updates and retain their private policies, branding
and supported extensions; contributing does not require publishing private history.
The release workflow publishes the immediately next preview number, from a
commit that descends from the previous preview's. An adopter may instead select
a strictly newer immutable preview from an earlier pinned release.
`gh release verify <tag>` checks GitHub's release attestation of a preview's
annotated tag. This selection rule does not turn skipped preview notes into a
general upgrade guarantee: review intervening changes and validate the selected
update's compatibility before adoption.
DCO checks every main-push commit; the all-zero first push is restricted to one
root. Empty, malformed and unsigned ranges refuse.

Since `openlup-source-preview/2`, `createPlatformBundleIdGuard`
(`packages/core/src/platform-runtime/contracts.ts`) rejects blank or
whitespace-padded configured bundle IDs; that release note carries the upgrade
action. Use the same nonempty, trimmed ID in configuration and the allowed set;
valid adopter-defined IDs remain exact and case-sensitive. A source rule does
not make this a stable API.

### One-click source preview workflow

Maintainers can cut an adjacent source preview with
[`publish-source-preview.yml`](workflows/publish-source-preview.yml). This
workflow is inert until the repository variable `OPENLUP_SOURCE_RELEASE` is
`enabled`. It runs only when dispatched from `main`. Its unprivileged preflight
checks the target's main ancestry and required contexts before the maintainer
approves the `release` environment. That approval authorizes the source preview;
dispatching a run alone is not publication authorization. A source preview is an
optional source snapshot: it carries no npm package, and packages are released
on their own (see [Package releases](#package-releases)).

Before enabling it, the maintainer configures every item below:

1. Create the **`release` environment**, with the maintainer as its **only
   required reviewer**, no administrator bypass, and deployments restricted to
   the `main` branch. Leave prevention of self-review disabled if the sole
   maintainer also dispatches the run. Create these protections before enabling
   the variable; an absent environment could otherwise be created unprotected.
2. Register a dedicated **GitHub App release identity**, install it only on
   `openlup/openlup`, and grant repository **Contents: write** and
   **Administration: read**. The read permission checks release immutability;
   the workflow never changes that setting. No agent-linked PAT is used.
3. In the protected `release` environment, set variable
   **`OPENLUP_RELEASE_APP_CLIENT_ID`** to the App's client ID and secret
   **`OPENLUP_RELEASE_APP_PRIVATE_KEY`** to its private key. Only the maintainer
   provisions or rotates these values. Do not place the key in repository-level
   secrets, notes or logs. The workflow requests a repository-scoped,
   short-lived installation token and the action revokes it when the job ends.
4. Allow the App to create `openlup-source-preview/*` tags in the **tag-creation
   ruleset**. Preserve restrictions on tag updates and deletions in a separate
   ruleset without an App bypass. The workflow refuses an existing tag and
   never retags or deletes one. The release preflight checks six mechanical contexts:
   `dco`, `typecheck`, `install-proof`, `test`, `self-check` and `gitleaks`.
   Activated PR/queue native admission adds a separate required `native-review`
   status; it is not a seventh release-preflight check or a main-push job.
5. Enable **release immutability** for the repository (or enforce it from the
   organization). The workflow refuses before tag creation and again before
   publication if the setting is not enabled or cannot be read.
6. Permit the workflow's pinned actions and GitHub-hosted runner under the
   repository/organization Actions policies. The job needs `contents: read`,
   `checks: read` and `attestations: read` on its default token. That token reads
   GitHub's release attestations; it cannot create a release or an attestation.
7. Finally set the **repository variable** `OPENLUP_SOURCE_RELEASE` to
   **`enabled`**. Removing it or using another value disables future runs.
   Package releases have their own workflow, variable and setup; see
   [Package releases](#package-releases).

In Actions, choose **Publish Source Preview → Run workflow**, select **main**,
and enter the reviewed full lowercase **target commit SHA**, immediately next
**preview number N**, and **exact release note body**. Read that body and the
target diff before approving the `release` environment. Include the adjacent
preview's upgrade actions and any applicable pending notes from this document.
If a future release policy defines a release-semantics block, include that block
in these same note bytes; this document currently defines no such block.

The job repeats the package workflow's main-ancestry and six required-context
check at the target, and verifies GitHub's release attestation of preview N-1
with `gh release verify`. Its prepare step refuses preview N, before any tag
exists, while a code file (`.ts`, `.tsx`, `.js`, `.mjs`, `.cjs`, `.mts` or `.cts`)
anywhere in the target's tree has a removal marker naming preview N or an
earlier one, or a marker line that does not parse, and names each such file. A
removal marker is a whole `//` comment line of the form
`openlup-remove-before: openlup-source-preview/<m>`, and any comment line
starting `// openlup-remove-before:` must parse as one. Only a NUL byte in a
file's first 8000 bytes makes it binary and skips it; attributes do not.
Prepare then reads preview N-1 as an immutable published prerelease and the
commit its annotated tag names, requires the target to advance and descend from
that commit, and runs the descendant check described under
[Publish, refuse and recover](#publish-refuse-and-recover). Only then does the
job create the annotated tag with exactly `OpenLup source preview N.`

The App creates a **draft prerelease** with the exact saved note bytes and no
asset. The job records the ID returned by creation, reads only that release ID,
and checks its tag, draft identity, exact body and empty assets before publishing.
A newly created ID may briefly return 404, so this read has three bounded
attempts; any other refusal or changed draft stops the run. Publication changes
only the draft flag on that same ID. Publication makes the prerelease
immutable, and GitHub attests the release; the attestation binds the annotated
tag object. The final steps check that the completed immutable release
has the created ID, exact body and no asset and that its annotated tag names the target
with the exact message, then verify GitHub's release attestation with
`gh release verify`. The package workflow `publish-packages.yml` skips a
prerelease, so a source preview publishes no package. A source release changes
no deployment.

A failed run never automatically deletes a tag or draft or edits a published
release. An abandoned tag/draft blocks the next attempt.
The maintainer inspects the logs and authorizes recovery of unpublished state
before retrying. A published release is corrected forward; a failed final
verification does not undo publication. Runs share one concurrency group so
different preview numbers cannot publish simultaneously. The manual procedure
below remains available for exceptional recovery; it carries the same authority
and refusal rules.

### Prepare from public inputs

Use Node 24, dependencies from `CONTRIBUTING.md` and a checkout of the reviewed
public commit, fetched with `main`. The preceding release must be immutable with
green required checks. The checks read public GitHub metadata and Git objects. Set
`GITHUB_TOKEN` if anonymous access/rate limits are insufficient; no private repo
permission is needed. Keep credentials out of notes and logs. Unavailable API
evidence refuses the operation.

First verify GitHub's release attestation of the preceding preview, for example
`gh release verify openlup-source-preview/4 --repo openlup/openlup` before cutting
preview/5.

Then set `OPENLUP_PREVIEW` to the new preview number and run the removal-marker
check at the reviewed commit. It refuses, and names each file, exactly as the
workflow's prepare step does: a marker naming that preview or an earlier one, or a
marker line that does not parse. It also refuses when `OPENLUP_PREVIEW` is unset
or not a positive integer.

```sh
node --experimental-strip-types --input-type=module - <<'NODE'
import { assertNoOverdueRemovals } from './scripts/oss-source-release-contract.ts';
const preview = process.env.OPENLUP_PREVIEW ?? '';
if (!/^[1-9][0-9]*$/u.test(preview)) throw new Error('set OPENLUP_PREVIEW to the new preview number, not "' + preview + '"');
assertNoOverdueRemovals(Number(preview), 'HEAD');
console.log('No tracked code file is marked for removal by openlup-source-preview/' + preview + '.');
NODE
```

With the same `OPENLUP_PREVIEW`, run the descendant check against the preceding
preview. It reads the preceding release from GitHub and both commits as Git
objects, and refuses exactly as the workflow's prepare step does:

```sh
node --experimental-strip-types --input-type=module - <<'NODE'
import { execFileSync } from 'node:child_process';
import { assertDescendantSourceRelease } from './scripts/oss-source-release-contract.ts';
import { previousPreview } from './scripts/source-preview-release.ts';
const { OPENLUP_PREVIEW: preview = '', GITHUB_TOKEN: token } = process.env;
if (!/^[1-9][0-9]*$/u.test(preview) || Number(preview) < 2) throw new Error('set OPENLUP_PREVIEW to the new descendant preview number, not "' + preview + '"');
const previous = await previousPreview(Number(preview), token);
const target = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
execFileSync('git', ['merge-base', '--is-ancestor', previous.commit, target]);
assertDescendantSourceRelease(process.cwd(), previous.commit, target);
console.log(target + ' describes itself as a descendant of ' + previous.tag + '.');
NODE
```

Neither check writes a file or reads tracked files from the working tree, and
neither needs a tag for the new preview.

### Publish, refuse and recover

A descendant preview may add, delete or change paths, modes, package manifests,
lockfiles and other content when its release commit describes itself. The
descendant check (`assertDescendantSourceRelease` in
`scripts/oss-source-release-contract.ts`) checks that the publication catalogue
lists exactly the commit's Git inventory, that every changed direct execution
entrypoint is registered, that the policy registry's active paths exist and that
the tree's `package.json` files and their execution surfaces match the catalogue.
`config/openlup-source-release-contract.json` must equal
`deriveSourceReleaseContract` of the commit's own bytes (including pattern-admitted
fragments), so every digest field
describes the tree. The contract keeps
the previous release's `schemaVersion`, `platformMigrationManifest.path`,
`databaseSchema`, `policy.registryDigest`, `repository` and `release`; the
validator fixes `runtime`, and `compatibility` may change when it validates.

The prepare step and its descendant check refuse:

- an edit, deletion or mode change of an existing migration, including the
  frozen managed schema-only baseline; a change to bootstrap SQL, database
  types (`src/integrations/supabase/types.ts`) or the policy registry;
- a new migration outside the two direct migration directories, with a mode
  other than `100644`, or without a strictly increasing 14-digit version;
- a portable manifest that does not preserve its baseline and previous forward
  entries as an exact prefix, or does not bind exactly the portable files by
  SHA-256;
- unapproved non-expand-only SQL: destructive DDL (`DROP TABLE`, `SCHEMA`, `VIEW`, `TYPE`
  or `COLUMN`, and `TRUNCATE`), `RENAME`, `SET SCHEMA`, or `OWNER TO`;
- a tracked code file with a removal marker naming the new preview or an
  earlier one, or with a comment line starting `// openlup-remove-before:` that
  does not parse.

The approved forward path appends additive platform migrations to
`db/platform/migrations/` with the append-only portable manifest, or to
`supabase/migrations/` after `00000000000000_platform_schema_baseline.sql`.
Versions increase within each chain; the existing bytes remain immutable.
The contract's `platformMigrationManifest.digest` now describes the extended
manifest rather than equalling the preceding release's digest. The annotated tag
binds every forward's bytes and mode through its commit.

The admission predicate accepts a bounded SQL subset: additive `CREATE TABLE`,
`INDEX`, `TYPE`, `SEQUENCE` or `SCHEMA`, `ALTER TABLE ... ADD`, transaction
boundaries, and literal `INSERT ... VALUES ... ON CONFLICT ... DO NOTHING` seeds.
Seed INSERTs take a single literal VALUES list immediately after the target name
and optional plain column list. `CREATE SCHEMA [IF NOT EXISTS] name` takes no
schema elements; expand-only statements take no `OWNED BY` clause.
It refuses other statements, procedural/dynamic SQL, ambiguous escapes and
unterminated comments or quotations. A new form needs its own reviewed predicate
and regression coverage. A separate
[exact reviewed function class](../docs/platform/DATA_AND_MIGRATIONS.md#exact-reviewed-function-forwards)
pins three managed function forwards, exactly three existing-function replacements
and two new price-setup functions, plus an optional runtime list with the
five-function capability forward and a second service-only identity capabilities
forward. The optional portable replacement list binds code-fixed signatures for
the dunning invariant repair, payment-terminal decoupling and stock-evidence
replay reopening, and account newsletter withdrawal. The fourth slot fixes only
the portable file `20261030110000_customer_newsletter_withdrawal.sql` and
`public.customer_communication_preferences_set_as_actor(boolean,timestamptz)`.
Historical one-, two- and three-slot registries remain readable. Boolean identity
and this setter's `timestamptz DEFAULT now()` are admitted only for that signature;
raw definition hashes remain unchanged by identity parsing. Each file admits only comments and its single function
replacement, with unchanged header attributes and no privilege statements.
Priors come only from the portable baseline and earlier portable forwards.
The managed counts remain two replacement files, one creation file and one or
two runtime files when the runtime list is present.
A separate exact `batchedForwards` list binds the M10/F17 packet (seven native,
nine managed paths), ordered statements, exact grants/seeds and every function
preimage/postimage. Timestamp aliases normalize only identity; repeated managed
signatures must form an ordered hash chain. The native allocator, late-positive
stock accounting and retry candidate payment filtering are three body-only
replacements with unchanged headers and existing ACLs preserved. Legacy class counts and
predicates above remain unchanged. Batch admission requires the committed
[real-PG/pgTAP catalog gate](../tests/postgres/reviewedBatchForwards.test.ts) in
the required test aggregate; unavailable PostgreSQL fails, and the lexer only
pre-filters. This approval adds inert fixtures, never executable forward files.
Both required self-check and release prepare call the same checker; replacement
remains outside the expand-only predicate.
Required self-check permits only approval changes for SQL introduced by the same
PR under an existing trusted policy class. Other entries, list positions and
shared fields stay unchanged. Native admission from main validates this narrow
route and refuses co-changing admission machinery. Release binds each forward to
its unique mainline introduction and preserves that binding through later controls;
a later pin cannot authorize an earlier installation. Existing separate control
histories remain valid. See the canonical
[co-located SQL/pin rule](../docs/platform/DATA_AND_MIGRATIONS.md#co-located-sql-and-approval-pins),
including its control-change and workflow-invocation boundaries. Exact path,
whole-file bytes, old/new definition hashes and signature cardinality must match. Admission checks syntax and pinned evidence,
not live database compatibility;
review constraints, defaults and replay behaviour on the selected installation.
Rows required by platform behaviour belong in idempotent forward statements.
The adopter owns extension objects and migrations in `app`; platform forwards
never write to that schema. See [Data and migrations](../docs/platform/DATA_AND_MIGRATIONS.md).

Earlier previews keep the rules they were produced under. Previews up to
`openlup-source-preview/7` also carry the receipt asset their workflow produced
then; later previews carry none. Do not work around a refusal; correct the tree.
Dependency and lockfile PRs keep the committed contract snapshot unchanged.
Release preparation refreshes it with
`node --experimental-strip-types scripts/source-release-preparation.ts --write`
as `CONTRIBUTING.md` describes.

Review the exact note and tag before obtaining publication authorization. Local
preparation does not publish or update an adopter. Publish the tag as an immutable
prerelease with the exact note body and no asset, then verify the completed release
with `gh release verify <tag>` before offering it for adoption. Publish the body
from the reviewed note file (for example `--notes-file`), never through the web
editor. To check the published bytes, compare
`gh api repos/openlup/openlup/releases/tags/<tag> | jq -j .body | shasum -a 256`
with `shasum -a 256` of that note file;
`gh release view --json body --jq .body` appends a newline and will not match.

On refusal, keep the selected version, fix the named mismatch and rerun the
checks. Discard invalid unpublished candidates. Correct published releases
forward: never add assets, retag or edit the body. Adopters retain
their reviewed update/recovery procedure; no stable or package channel is implied.
The already-published preview/2 cannot be repaired in place. Its source-preview
reader defect was corrected in immutable
[preview/3](https://github.com/openlup/openlup/releases/tag/openlup-source-preview/3),
which permits a consumer pinned to preview/1 to authenticate and deliberately
select that strictly newer preview without first adopting preview/2. Review
both intervening release notes and validate the selected update against the
consumer before adoption. The later
[preview/4](https://github.com/openlup/openlup/releases/tag/openlup-source-preview/4)
has a separate catalog-slug compatibility action. Publication alone updates no
adopter; no preview is a supported upgrade channel.

## Package releases

The `@openlup/*` packages are released as one coherent set:

- Every package carries the same `MAJOR.MINOR.PATCH` set version, released from
  one commit, with exact internal peer pins.
- Each package has its own tag `openlup-<package>-v<set version>`, and every tag
  of a set points at that commit.
- Every package is republished in each set, changed or not.
- A patch set only restores documented behaviour, with no API or schema change,
  or makes a narrowing that the
  [security-hardening exception](../packages/core/docs/guide/reference/stability.md#security-hardening)
  allows in a patch.
  Compatible API, behaviour or additive schema changes require at least a minor
  set, as does a new package or any shipped SQL. Breaking changes follow the
  [stable API policy](../packages/core/docs/guide/reference/stability.md#public-api)
  and [schema policy](../packages/core/docs/guide/upgrade/database-migrations.md#check-application-compatibility).
  Changes to subscription, renewal or payment objects carry a `Migration:` block
  in the package’s changelog.
- For a pull request or merge group, the `--policy` self-check refuses a change
  since its base that removes or changes a line of a publishable package's API
  snapshot unless the package's single `## [Unreleased]` changelog section
  or a validated package fragment at the head Git tree carries a `Migration:` block, or a real coherent set bump above the base moves
  it into the unique section for the manifest's candidate version, with a unique
  empty Unreleased section. The versioned alternative requires one new version
  across the publishable set, matching lockfile carriers and exact internal
  pins. An unchanged version with historical notes, another version, duplicate
  sections or a mixed set refuses. The base decides which packages and snapshots
  are checked, and removing or renaming a subpath counts as a removal. A pure
  addition, such as a name added to an export list, has no "before", so it
  needs none; a comment that opens a line is ignored, the code on its lines is
  not, and the head must keep each publishable package's gates file and
  snapshots readable.

This snapshot comparison is syntactic. It does not certify marker meaning,
behaviour/schema compatibility, or package withdrawal and later re-admission.
A fenced or reused `Migration:` line may pass, and text reappearing in order can
look additive. Reviewers still inspect the semantic change, classification and
before/after upgrade steps; declaration checks and tests retain their role.
Keep useful before/after upgrade notes in Unreleased until release preparation.
A new explicitly approved bounded module programme may combine implementation
and set-version preparation in one PR; separate PRs remain available within their
actual authority. The bump moves the notes under the candidate version and
creates a fresh empty Unreleased section. Do not copy historical notes or
duplicate Migration blocks into that empty section to pass the gate. Existing
programmes retain their approved scope and delivery boundary.

[`config/openlup-packages.json`](../config/openlup-packages.json) lists the
packages, and `publish: true` marks one that may be published. A new package
stays under `unreleased`, always private, through its module's pull requests,
and moves to `packages` with `publish: true` only in the module's final pull
request, the one where the reference application composes it, so a set never
republishes a half-built package. The inventory, rather than a hardcoded package
list, determines the publishable set. Each publishable
package's own `package.json` carries the set version: `packages:check` refuses
publishable packages at different versions, or at a version outside the coherent
`MAJOR.MINOR.PATCH` model. A set release needs no source preview. `publish-package.yml` releases
the whole set when its package is `all`, and one package when it names one;
`all` is reserved and is never a package directory. `openlup-source-preview/11` was
the last lockstep cut that also published a package: `@openlup/core` `0.11.0`,
on the `preview` dist-tag. Later source previews are optional snapshots with no
package. The first set was `0.12.0`. From 1.0.0, compatibility follows the
[stable API policy](../packages/core/docs/guide/reference/stability.md#public-api),
with installation support bounded by the [install policy](INSTALL_SUPPORT_POLICY.md).

### Keep main open for stable sets

Preparation, approval, publication, recovery and qualification leave the merge
queue open. Never reserve a quiet window or ask unrelated contributors to wait.
Only competing publications need serialization. The release owner reconciles
changes before the cut and freezes the reviewed integration commit carrying
the prepared set. Later changes belong to the next set. A fresh-main audit
mismatch or a defect in that commit stops the release. Preserve the existing
[recovery rules](#resuming-a-set) and follow the
[candidate procedure](../docs/platform/DEVELOPMENT_AND_RELEASE.md#releasing-a-package).

### Task authority, verification and adopter continuation

The finite task record names actual implementation/submission/merge and
release-dispatch grants; generated plans and reviews grant none. An implementation/set-preparation
combined PR requires the explicitly accepted route above; it is not selected by
a general instruction to work autonomously. Merging still publishes nothing.

Check the existing artifact limits after the first useful slice, before expensive
final proof. Freeze tracked source/generated/task inputs and serialize rebuilds
sharing package outputs. Preserve actual review/repair history and failed attempts;
local preliminary snapshots are not committed native admission. No cap increase,
new retry or weaker control is implied by better ordering.

After publication, verify every publishable package from the exact release
commit's inventory: immutable release/tag, actual fetched-byte integrity, signed
source/workflow provenance and registry consumption. A successful job or matching
latest metadata alone is insufficient. Use existing per-package verification until
an aggregate verifier has actually been demonstrated; no new verifier is claimed
here. Through an actual coordination grant, send that complete receipt to an
already authorized adopter task. It independently revalidates receipt/scope and
continues without another continuation prompt or dependency-bot timing. Unknown
or partial publication holds the dependent transition; missing adopter authority
is not created by the message. No production action is granted.

### Package artifact limits

Size growth follows the cap-change route, a reviewed change that records the
measured size and the new cap, not a new package: see the canonical [package placement decision](../docs/platform/ARCHITECTURE_AND_EXTENSIONS.md#package-placement-decision-canonical).

`npm run packages:check` builds and packs by default. Caps, the content allowlist
and browser-entry limits also run in `--release-set`, the preflight's
`--cold --out` producer and the tag publisher. The growth tripwire runs only
with `--release-set <version>`, including the `publish-package.yml` `all`
preflight route; default/PR and `--release-tag` checks do not run it.
`--manifest-only` is reserved for early manifest validation without installation
or builds, including the privileged release job; it supplies no artifact proof.
The existing clean-package requirement still applies to artifact checks.

Each package's `release-gates.json` `pack` object is the single committed source
of its caps. Exceeding a class or aggregate byte/file cap refuses with the
package, measured value, cap and “raise the cap in a reviewed PR”. Raising a
limit means editing that one value in a reviewed change. Core's standalone
`release:pack` also retains its existing class and aggregate checks.
For each class or aggregate cap met with less than 5% headroom,
`packages:check` warns and keeps the exit status determined by its findings.

The npm developer-experience change enables declaration maps without JavaScript
source maps. Core and Outbox remain inside their existing caps. On the merged
main `9922c413` tree, Platform with a declaration map for every shipped
declaration measures 2,290,602 compressed code bytes and 3,948 code files,
2,777,108 tarball bytes, 13,259,399 unpacked bytes and 4,069 files. Its caps are
those measurements times 1.02, rounded up: code bytes 2,055,017 -> 2,336,415;
code files 3,039 -> 4,027; tarball bytes 2,595,000 -> 2,832,651; unpacked bytes
12,204,310 -> 13,524,587; total files 3,173 -> 4,151. Every map resolves to a
shipped source file. `release-gates.json` remains authoritative for the limits.

Measurements below are from base `cf36b01`, set `0.16.0`, on 2026-10-19.
One KiB is 1,024 bytes. The existing **compressed code** measure concatenates
`dist` JavaScript/declarations, declaration maps and shipped `src` TypeScript in path order, then
gzips them; it is packed content, not unpacked source bytes or the whole tarball.
Root documentation/metadata forms the separately compressed docs class. Tarball
bytes are npm's compressed `.tgz` size; aggregate files include SQL and metadata.
Caps give approximately twice the measured headroom, rounded to clean values;
the platform row's raised caps use the projection in the note below the table.

| Package | Compressed code bytes / files | Code cap KiB / files | Tarball bytes / total files | Tarball cap KiB / files | Docs cap KiB / files | Unpacked cap KiB |
| --- | --- | --- | --- | --- | --- | --- |
| `@openlup/core` | 132,250 / 198 | 270 / 400 | 161,371 / 209 | 320 / 420 | 48 / 20 | 1,360 |
| `@openlup/outbox` | 20,930 / 33 | 42 / 70 | 38,718 / 41 | 80 / 90 | 26 / 12 | 260 |
| `@openlup/platform` | 215,464 / 381 | 1,100 / 2,000 | 256,973 / 395 | 1,320 / 2,100 | 48 / 10 | 6,400 |

The `@openlup/platform` code, tarball, file and unpacked caps were raised on
2026-10-20 with the maintainer's read of the M05 budget packet. Each is about
twice the projected size of the whole package at the end of M05: about 1,007
files, 981 code files, 669 KB tarball, 2.85 MB unpacked and 557 KB compressed
code. That projection is the package measured after the catalog and first
pricing parts (789 files, 771 code files, 480,886 tarball bytes, 2,038,883
unpacked bytes, 406,639 compressed code bytes) plus the estimated growth of the
remaining M05 parts. The docs, browser-entry and baseline values and the growth
tripwire are unchanged.

The `@openlup/platform` unpacked cap was raised to 6,400 KiB (6,553,600 B) on
2026-10-22 with the maintainer's read of the M09 and M10 wave budget. Its
packed, code-gzip, docs-gzip and file caps stay unchanged.

The `@openlup/platform` docs-gzip cap was raised to 72 KiB (73,728 B) on
2026-10-26 with the owner's decision on the `0.29.0` preparation measurement
(63,226 B against 57,344 B). Its code-gzip, tarball, unpacked, file and
browser-entry caps stay unchanged.

The `@openlup/platform` code-gzip cap was raised from 1,648,000 B to the measured
minimum of 1,650,631 B (+2,631 B) on 2026-10-27 with bounded M14 B budget reads.
The initial read approved 1,650,493 B; the necessary Unicode descriptor
publication/readback repair adds exactly 128 B, and preserving distinct admitted
string keys through JSON-encoded filesystem locators adds exactly 10 B. The four-file portability
implementation still produces twelve packed source, JavaScript and declaration
files. This exact minimum allocates no additional forecast growth. Its tarball,
unpacked, file, docs, browser-entry and released-baseline limits are unchanged by
this decision; every later candidate still requires an actual package measurement.

The bounded M14 C technical budget read on 2026-10-27 approves only the measured
application-file lifecycle minima: code-gzip 1,650,631 → 1,656,258 B (+5,627 B),
tarball 1,925,000 → 1,928,766 B (+3,766 B), and unpacked 8,970,000 →
8,981,253 B (+11,253 B). The two production files produce six packed source,
JavaScript and declaration files, including the exact directory-entry ownership
repair. File, docs, browser-entry and released-baseline limits, package versions
and locks are unchanged. This allocates no later runtime or qualification growth.
These are working-tree observations; the approved gate bytes and final candidate
still require actual remeasurement, since metadata edits can affect tarball size.
That read covered the C-only artifact and is historical for the combined delivery.
The bounded combined C+D technical read on 2026-10-27 approves actual measured
minima of code-gzip 1,659,891 B (+3,633 B from the C-only cap), tarball 1,932,480 B
(+3,714 B) and unpacked 8,995,279 B (+14,026 B). Cumulative increases from B's
1,650,631 / 1,925,000 / 8,970,000 B limits are 9,260 / 7,480 / 25,279 B.
D's unchanged finite read-only legacy role observer adds three packed source,
JavaScript and declaration files through the same lifecycle entry. Actual code
files 2574 and total files 2628 meet their unchanged caps exactly; docs gzip
64,992 B and five files fit 73,728 B and ten files. No file/docs/browser cap,
released 0.28.0 baseline, version or lock changes, future runtime/installation
allowance, SDK, DDL or new runner follow. Exact metadata edits require actual
approved-input remeasurement; this technical read is not final review or proof.

After the C+D directory-prefix and catalog-binding repair, the actual working
artifact measured code gzip 1,660,249 B, tarball 1,932,801 B and unpacked
8,996,893 B. On 2026-10-27 the owner explicitly requested an appropriate reserve
for future sessions. The active supervisor chose 5% above those three measured
values, rounded up to KiB with `ceil(measured * 1.05 / 1024) * 1024`, producing
fixed caps of 1,743,872 B, 2,029,568 B and 9,447,424 B respectively. These are
computed values under that grant, not a quote of numbers supplied by the owner.
The earlier exact-minimum C+D allocation remains historical. This decision
changes only those three byte limits: code/total file caps 2574/2628, docs
73,728 B/ten files, all browser limits, the released 0.28.0 baseline, versions
and locks remain unchanged. The reserve is bounded by these fixed values;
future sessions receive no automatic percentage increase, limit adjustment,
programme scope, compatibility claim or release authority. Every subsequent
candidate still needs its actual native artifact and size checks, including
remeasurement after these metadata edits.

**Release growth tripwire.** Each `pack.baseline` records the last released
version and its total compressed tarball bytes, initially `0.16.0` and the
measurements above. On the release-set path only, a candidate more than 30%
larger must contain a nonempty line in its unique NEW set
`CHANGELOG.md` section `## [<set version>]`, prepared in S1:

```text
- @openlup/platform size growth: added the reviewed identity contract surface.
```

Name the actual package and explain the growth after `size growth:`. A line in
Unreleased, another version or another package's notes does not count. Exactly
30% needs no explanation. This is a review tripwire, not permission to exceed
any cap. Set preparation already moves Unreleased notes into each candidate's
version section; add the line there before running the release-set artifact check.
Never edit an already-released section to satisfy this rule. The
workflow's shared dispatch note body is separate. For growth above 30%,
`--release-set` also requires `RELEASE_NOTES` (already supplied by preflight)
with the same package-specific explanation format in that actual body; missing
notes or a compliant changelog alone cannot excuse a missing dispatch line.
Neither default/PR nor `--release-tag` checks require growth explanations in
the changelog or release body. `--manifest-only` never runs the tripwire, even
when combined with `--release-set`. A release-set pack refuses a baseline
version equal to or newer than its candidate: use the previously released
version and its tarball bytes as the baseline; a note in a released section
cannot excuse that mismatch.

Each `pack.baseline` names the **previously released** artifact and is retained
through the candidate's publication. `release:bump` sets it in every S1
set-preparation PR, so the baseline is no longer edited by hand: for each bumped
publishable package it reads the version being replaced from the npm registry
(`npm view <name>@<version> dist.integrity`, then
`npm pack <name>@<version> --dry-run --json --ignore-scripts`), requires the
tarball's integrity to equal the registry's, and records that version and the
tarball's byte count. Release preparation therefore needs registry access; any
other registry failure refuses the bump before it writes. When the registry
answers E404 because that version was never published (an abandoned prepared set
or a newly publishable package), the existing baseline stays and the command
says so. Never baseline the unreleased candidate itself: that would erase the
comparison. Otherwise `release:bump` changes only versions, internal pins and
changelog sections, and removes consumed fragments, staging exactly those
deletions; a set bump also writes and stages the guide's upgrade page and its
refreshed guide pages, plus the re-pinned `AGENTS.md` and `README.md` of each
publishable package.

**Packed content allowlist.** Legitimate current artifacts include root Markdown,
`LICENSE`, `package.json`, `release-gates.json`, Markdown under `docs/` and `api/`,
JavaScript/declarations and declaration maps under `dist/`, shipped TypeScript under `src/` (including
core-source exports), and `sql/*.sql` plus `sql/manifest.json`. The gate permits
JS/MJS/CJS and declaration TS/MTS/CTS forms in the code directories.
Declaration `.d.ts.map` files must resolve only to their shipped, tracked source
and declaration; nonempty map source roots and embedded source contents are refused.
Declaration references must name the adjacent packed map. Other kinds
refuse even when tracked. Tests (`*.test.*`, `*.spec.*`, `__tests__`), fixtures,
JavaScript source maps, `.env*`, editor directories/files, swap files, `.DS_Store`,
`*.tsbuildinfo`, `*.tgz` and coverage refuse with package, file and rule.
Existing source provenance, export completeness and source-map-reference checks
remain in force.

**Browser entries.** `eslint.config.js` `PLATFORM_MODULE_GRAPH` declares
browser-safe sub-entries using `contracts: true`; currently only
`@openlup/platform/identity/contracts`. Its `pack.browserEntries` cap is **4,800
bytes**, versus **2,390 bytes** measured at `cf36b01`. Artifact checks bundle the
runtime import export with the existing Vite/Rolldown toolchain, browser platform,
ES modules, minification, dependencies included and gzip. All exported runtime
values are retained; the measure is not a selected consumer's tree-shaken subset.
The policy test requires caps for every declared browser-safe entry. Growth above
a cap refuses with the package, entry, measured bytes, cap and reviewed-PR remedy.

### Release steps

PR/queue dependency admission blocks newly selected vulnerable production
dependencies, while unchanged inherited advisories remain alerts. It does not
establish publication readiness. Release-tag/set packing in both the dispatch
preflight and publication workflow runs a fresh absolute audit of the selected
committed workspace graph, internal prerequisites and their standalone locks,
with the existing zero-vulnerability budget. Before target code runs, the
existing fresh-main gate requires the target's pack checker, audit helper and
publisher workflow to match those on fetched main. Older source targets remain
eligible when these controls are unchanged; otherwise prepare a reviewed forward
candidate with the current publication controls. This does not rewrite already
created historical releases or their pinned workflow definitions. No new pins
are resolved. Failed audits retain no publishable artifacts. The publish job accepts an audit only
from the same workflow attempt: use **Re-run all jobs** for a failed publication,
including partial-set recovery. It receives only the checked tarball and digest;
no checkout, install or package code enters the OIDC job. This binds freshness to
the attempt, not a guarantee against advisories published later in that attempt.

A release takes three steps:

1. **Release preparation.** An ordinary reviewed pull request, either a separate
   preparation PR or an explicitly approved bounded implementation-and-set-bump
   PR, runs
   `npm run release:bump -- --set <version>`. It sets every publishable
   package's version in its `package.json` and lockfile entries, every exact
   internal pin on one, and in each changelog assembles legacy Unreleased first,
   then `packages/{core,outbox,platform}/changes/*.md` fragments in byte order of
   path under a new `## [<version>]` heading and its "Publishable" line. It leaves
   an empty Unreleased, preserves history byte-for-byte, validates and plans all
   packages before writes. Alongside the guide's assembled upgrade page and
   refreshed guide pages, it writes each publishable package's re-pinned
   `AGENTS.md` and `README.md`. After successful writes, it deletes only consumed
   fragments and stages exactly those deletions and documentation writes before
   source preparation reads the Git inventory. It stages no other changes. Nonempty ordinary
   Markdown, optional `###` headings, `Migration:` and
   size-growth lines are accepted; `#`/`##` headings, conflict markers, nested
   directories, links and executable modes refuse. Fragments are excluded from
   npm; the assembled changelog ships. Contributors add fragments for notable
   changes; there is no new universal per-PR fragment gate.
   The PR refreshes digests **at release prep only**, with
   `node --experimental-strip-types scripts/source-release-preparation.ts --write`,
   then its read-only `--check`. The catalogue stays authored; only validated
   non-executable fragments use the exact pattern admission without per-file
   rows. Ordinary PR/main/group checks derive live bindings and validate the
   contract without requiring current committed digests. Source prepare,
   package/set preflight, protected prepare/plan and publication/resume refuse
   a stale snapshot byte-for-byte against the exact target Git objects.
   A post-snapshot change to a bound input requires another reviewed refresh. The version is the next set version `MAJOR.MINOR.PATCH` and must be above
   every version npm holds for each package. Choose it from actual registry
   observations and the API, behaviour, schema and shipped-SQL classification,
   then recheck before dispatch. A conflict after review needs a repair and
   applicable review of the new candidate; do not silently change pins. Commit
   with DCO sign-off, then native review and hosted verification, as
   [CONTRIBUTING](../CONTRIBUTING.md#deliver-a-change) describes. Merging it does
   not authorize a release. Read the candidate version from the manifests, and
   publication only from the immutable releases and the npm registry: a version bump by itself
   publishes nothing.
2. **Dispatch.** In Actions, choose **Publish Package → Run workflow** on
   **main** and enter `all` (or one package directory name, such as `core`), the
   version, the reviewed full target commit SHA on `main` and the exact release
   note body, which every package's release carries. The unprivileged
   `preflight` job of [`publish-package.yml`](workflows/publish-package.yml)
   checks out the dispatched `main` commit, sets up the workflow-pinned Node
   24.24.0 (bundling npm 11.21.3) with no package-manager cache, asserts its Node
   and npm contract and runs its release gate;
   only after the gate passes does it check out the target, into `target/`, and
   run anything of it there. It refuses while a run of
   `publish-package.yml` or `publish-packages.yml` for any package has not
   completed, and names that run. It then checks that the target
   is on `main`, as fetched from origin, and that the six required contexts passed
   there, and that every publishable package carries the set version
   (`packages:check --release-set`). A patch set (`MAJOR.MINOR.PATCH`, patch above 0) only fixes,
   so it is refused when a package's API snapshot (`packages/<package>/api/`)
   differs from the one at an earlier patch tag `openlup-<package>-v<major>.<minor>.<patch>` in the same major/minor, or
   when the package has no such tag. What protects that baseline is the
   tag-creation ruleset, which lets only the release App and administrators
   create these tags. The check itself only adds consistency: it counts an
   annotated tag with the release App's tagger line and the release message, so a
   lightweight or hand-made tag is ignored, but a tagger line proves nothing on
   its own. It then packs every publishable package with
   `npm run packages:check -- --cold --out <dir> --release-set <version>`.
   It scans the unpacked tarballs with checksum-verified gitleaks 8.30.1
   and logs their SHA-256 values for comparison with the independent tag builds.
   It then runs the [adjacent starter upgrade proof](../docs/platform/DISTRIBUTION_EVIDENCE.md#interrupted-adjacent-set-starter-upgrade)
   from the previous published set to the retained digest-verified candidate
   packs. Before planning, the scanned manifest and tarballs must still match.
   A failed check stops the dispatch before tags or npm publication. Cold preparation
   removes only untracked generated `dist` output in inventory packages before
   each selected pack; tracked output, symlinks and unsupported output layouts
   refuse rather than reuse warm output. The checker builds exact internal
   dependency, optional-dependency and peer-dependency prerequisites from the
   inventory before the selected package, using the same preparation and
   single-package pack route as the publisher, then retains the required
   whole-set manifest and tarball checks. Unknown, cyclic or unsupported
   internal dependencies and failed prerequisite builds refuse before tagging.
   Ordinary `--pack` also prepares those prerequisites without cold cleanup.
   Last, it decides
   each package by [its state](#resuming-a-set) and passes the packages to
   release in full to the `release` job. Main ancestry, the required contexts
   and the tag's commit are decided by
   [`release-gate.ts`](../scripts/packages/release-gate.ts) as it is at the
   dispatched `main` commit, never by the target's own copy: `in-flight` and
   `commit` run in place in each job's checkout of that commit, before the target
   is checked out, and only the tag step runs a fresh copy of it. After admission,
   preflight can seed the independent target repository from the full local
   checkout. The pinned checkout still fetches branches and tags from GitHub
   and checks out the exact target. A dispatch naming one package checks that package the same
   way and releases it only when its tag and release are absent and npm never
   held its version.
3. **Approval.** The `release` job runs once per package to release in full.
   Those runs wait for the protected `release` environment together, so one
   maintainer approval covers the set. A failed run leaves the others to finish.
   Each run starts the same way: main's commit, its Node and its gate, then the
   target in `target/`. A re-run of a failed run skips the preflight's in-flight
   refusal, so re-run one only after any pending publication of its package has
   completed; this window is a known limitation. Before the release App token exists, each run
   re-verifies the target's main ancestry and required contexts, the manifest
   policy and version with `packages:check --release-tag` (no install, build or
   pack), the patch-set check, the absent tag and npm. It installs nothing and runs no package code:
   the pack and the gitleaks scan run only in the unprivileged `preflight`, and
   `publish-packages.yml` packs and scans the published tag again. A fresh copy
   of main's release gate, taken from the dispatched commit in the tag step
   itself as defence in depth, then re-checks the target's main ancestry, has the
   App create the
   annotated tag on the target commit itself with exactly
   `OpenLup package @openlup/<package> <version>.`, and refuses unless GitHub
   answers with that tag object, that message byte for byte, and its reference.
   The App then creates a draft release with the exact note bytes and no asset.
   The job reads that
   draft by the ID its creation returned, publishes it by that ID as an
   immutable release, checks the published release, its App author, its note and
   its tag at the target, and verifies GitHub's release attestation with
   `gh release verify`. Dispatching a run grants no publication; the approval
   does.

The App-published release starts
[`publish-packages.yml`](workflows/publish-packages.yml), which works in two
jobs:

1. **pack** accepts only a `published` event from `openlup-release[bot]`
   (GitHub user ID `334697227`) for a release that is not a prerelease, whose
   tag matches the anchored pattern
   `^openlup-<package>-v<MAJOR>.<MINOR>.<PATCH>$`. It reads the live release and
   refuses anything other than the same immutable, App-authored release with no
   asset. It checks the annotated tag and its message, verifies GitHub's release
   attestation, and checks with the same release gate that the release commit is
   on `main` and that the six required contexts passed there. It refuses a version npm holds or has passed,
   packs exactly the tag's package at the tag's version with
   `packages:check --cold --out <dir> --release-tag <tag>`, and scans the unpacked
   tarball with gitleaks. Shared inventory-based preparation builds its exact
   internal prerequisites on a fresh runner; they are not extra tarballs in the
   selected-package manifest.
2. **publish** runs in the `npm-stage` environment with no checkout and no
   install, in the package's concurrency group. It checks the commit, package,
   version and digest of the one tarball. Immediately before publishing it
   reads npm again, past the CDN cache, and refuses a version npm holds or has
   passed. Then it runs
   `npm publish ./packs/<file> --provenance --access public --tag latest`.
   GitHub's OIDC token is the npm trusted-publisher credential; there is no
   stored npm token, and only this job has `id-token: write`.

The separate [Guide tutorial against the npm registry](workflows/registry-tutorial.yml)
workflow runs trusted default-branch code after a successful core publication,
checking the release tag's commit against the completed publication run. A
maintainer may also dispatch it from the default branch for an existing core
release tag. The tutorial reads the tagged page and waits up to thirty minutes for
the matching npm set; automatic runs also require core's `latest` to match.
The tutorial is blocking after two green release runs: a failure fails its own
workflow run and reports to the maintainer; a propagation timeout warns and
defers the tutorial. It runs after publication and cannot affect it. The
separate `exact-set-qualification` job reads the tagged starter as data,
verifies and tests the exact locked npm set, and retains a blocking
qualification result and a 90-day Actions receipt. Published qualified sets also
retain the BOM, both SBOMs and qualification receipt in the same GHCR package as
the image, under `<set-version>-evidence`, for at least one year after release.
Maintainers must not delete those tags, their digest-addressed contents or their
associated provenance attestations within that year. Retrieve by digest and
verify with `gh attestation verify oci://ghcr.io/openlup/neutral-store-starter@<digest> --owner openlup --bundle-from-oci`;
the [evidence retrieval procedure](../docs/platform/DISTRIBUTION_EVIDENCE.md#qualified-application-image)
includes registry-bundle verification and extraction. Keep the 90-day Actions
copies. A dispatch with `publish_image: false`
skips the publisher job, so no write token is minted; its retained qualification
receipt is the run's receipt, with no separate publication receipt. Both jobs have
`contents: read`;
qualification also has `packages: read` for the pinned PostgreSQL mirror. The
[qualification owner](../docs/platform/DISTRIBUTION_EVIDENCE.md#exact-published-set-qualification)
defines trust, evidence and support limits. This workflow adds no required PR
check, does not hold publication open and does not delay the next dispatch.

The packed-candidate tutorial in `install-packages` is blocking because its
condition of two green merge-group runs on main has been met.

Every package release moves the npm `latest` dist-tag, which is why its version
must be above every version npm holds. A package's `publishConfig.tag` stays
`preview`, so a publish that names no tag never moves `latest`. A package's
`prepublishOnly` refuses `npm publish` from its directory: only a checked
tarball is published. Versions published before per-package releases, up to
`@openlup/core` `0.11.0`, carry the `preview` dist-tag, and no later release
moves it. `latest` keeps naming the inert placeholder `0.0.0` until a package's
first per-package release. For `@openlup/core` that is the first set, `0.12.0`,
above the `0.11.0` npm holds. A compromised version is deprecated and fixed
forward, never unpublished.

A release runs the workflow file of its tagged commit, so whoever can create a
package release tag on a commit can also change every check in that workflow.
The tag rulesets therefore restrict who may create, update and delete
`openlup-*-v*` tags. The `release` environment protects the App credential that
makes those tags and events. The `npm-stage` tag rule limits which refs may
deploy to its OIDC identity; it does not replace the release approval.

The maintainer sets package releases up in this order, before enabling
`OPENLUP_PACKAGE_RELEASE`:

1. The `@openlup` scope belongs to the npm organization `openlup`, whose members
   are maintainers with 2FA.
2. The maintainer's npm account requires 2FA for authorization and writes
   (`npm profile enable-2fa auth-and-writes`), and holds no token that bypasses
   2FA.
3. The tag-creation ruleset permits only repository administrators and the
   release App to create `openlup-*-v*` tags, and a separate ruleset restricts
   their update and deletion without an App bypass, as for
   `openlup-source-preview/*` tags.
4. The GitHub environment `npm-stage` exists with **no required reviewer**, no
   administrator bypass, deployments limited to `openlup-*-v*` tags, and no
   secrets or variables. Keep its environment name: npm binds OIDC to it. The
   sole human approval remains the protected `release` environment.
   Previews no longer publish, so its `openlup-source-preview/*` tag rule may be
   removed.
5. A trusted publisher can be bound only to an existing package name. For each
   new name the maintainer publishes a placeholder version `0.0.0` by hand with
   2FA and `--tag preview`, outside this workflow, then deprecates it
   (`npm deprecate`).
6. Package access requires 2FA and disallows tokens
   (`npm access set mfa=publish @openlup/<package>`).
7. Each publishable package has a trusted publisher bound to `openlup/openlup`,
   the exact `publish-packages.yml` file and the `npm-stage` environment,
   permitting direct `npm publish`:
   `npm trust github @openlup/<package> --file publish-packages.yml --repository openlup/openlup --environment npm-stage --allow-publish`.
   Verify it with `npm trust list @openlup/<package>`. npm trust changes require
   the maintainer's interactive 2FA.
8. Confirm the installed release App emits events as `openlup-release[bot]`
   (GitHub user ID `334697227`); both package workflows pin that identity. The
   App client ID and bot user ID are different. Package releases use the same
   protected `release` environment and App credential as source previews.
9. The repository variables, not environment variables, `OPENLUP_NPM_STAGE` and
   `OPENLUP_PACKAGE_RELEASE` are `enabled`. Both jobs read them before any
   environment applies; removing either disables future package releases.

Before dispatching, run
`npm run packages:check -- --out "$(mktemp -d)" --release-set <version>` (or
`--release-tag openlup-<package>-v<version>` for one package) on the exact
target commit.

If GitHub publishes the release but npm fails, the release remains published.
Inspect the package job and the npm registry before recovery. The publish job
reads npm again immediately before `npm publish`, past the registry's CDN cache,
and refuses when npm holds that version or any later one; a re-run repeats that
check. So after repairing a missing prerequisite, the failed package workflow
may be rerun: it publishes only while the version is still the newest, and never
moves `latest` backwards. Do not recreate or move the tag. Once npm holds the
version, or a later version overtook it, correct forward with a new version.
Never overwrite or unpublish a published version automatically.

A package's release job and its publication share a concurrency group, so they
run one at a time. GitHub keeps at most one pending run per group and cancels an
older pending one when another is queued, so a dispatch that waited in that group
could cancel a queued publication, leaving an immutable release that npm never
receives. The dispatch therefore joins the group only in its release job, and its
preflight refuses while a release or publication run of any package is
requested, queued, pending, waiting for approval or in progress, naming that run.
Dispatch the next release after the previous one is published or recovered.

### Resuming a set

A set that stopped part way is resumed by dispatching it again with package
`all`, the same version and the same target commit. Its preflight handles each
package by its state:

| Tag and release at the target | npm holds the version | The set |
|---|---|---|
| exist | yes, with the same tarball | skips the package |
| exist | no, and never did | leaves it to the rerun of its failed Publish Packages run; no new tag |
| absent | no, and never did | releases it in full |

"Exist" means the annotated tag names the target with the exact message and the
release is immutable, published, App-authored and without assets, with the exact
reviewed release-note body. Both skip and resume refuse changed note bytes.
"The same tarball" means npm's bytes match npm's integrity and unpack to the same tar as
the preflight's pack of the target; the gzip bytes themselves depend on the
packing machine. Any other state stops the set: a tag at another commit, a tag
without its release, npm holding the version with another tarball or without a
tag, a version npm once held, or any version above the set's. Until every
package is published, `latest` may differ across packages; a set with nothing
left to release in full is refused.
